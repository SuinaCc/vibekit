import * as fs from 'fs';
import * as path from 'path';
import type {
  OrganizerActivity,
  OrganizerCategorySummary,
  OrganizerGroup,
  OrganizerGroupState,
  OrganizerPreview,
  OrganizerPreviewAction,
  OrganizerRunResult,
  OrganizerSettings,
  OrganizerSourceState,
  OrganizerState,
} from '@shared/types/fileTools';
import {
  buildOrganizerFileName,
  findOrganizerRule,
  localDateParts,
  normalizeOrganizerSettings,
} from '@shared/utils/organizerRules';
import { getPluginDataDir } from '../utils/paths';
import { isPathInside, movePath, splitExtension } from './file/fileOps';

const CONFIG_FILE = 'local.file-organizer.json';
const CONFIG_VERSION = 2;
const MAX_SCAN_FILES = 5000;
const MAX_STATE_FILES = 10_000;
const MAX_RECENT = 80;
const IGNORED_EXTENSIONS = new Set([
  'tmp', 'temp', 'part', 'partial', 'crdownload', 'download', 'lock', 'log',
]);

interface StoredOrganizerConfig {
  version: number;
  settings: OrganizerSettings;
  recent: OrganizerActivity[];
}

interface PlannedAction extends OrganizerPreviewAction {
  sourcePath: string;
  targetPath: string;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

export class FileOrganizerService {
  private settings: OrganizerSettings;
  private recent: OrganizerActivity[] = [];
  private watchers = new Map<string, fs.FSWatcher>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private processingGroups = new Set<string>();
  private groupStates = new Map<string, OrganizerGroupState>();
  private pending = false;
  private lastRunAt: number | null = null;
  private stopped = false;
  private readonly configPath: string;

  constructor() {
    this.configPath = path.join(getPluginDataDir(), CONFIG_FILE);
    const stored = this.loadConfig();
    this.settings = stored.settings;
    this.recent = stored.recent;
  }

  start(): void {
    this.stopped = false;
    if (this.settings.watching) {
      this.restartWatchers();
      this.scheduleAll(1200);
    }
  }

  stop(): void {
    this.stopped = true;
    this.stopWatchers();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
  }

  getState(): OrganizerState {
    this.ensureGroupStates();
    return {
      settings: this.cloneSettings(),
      groups: this.settings.groups.map((group) => this.groupStates.get(group.id) ?? this.placeholderGroupState(group)),
      recent: this.recent.slice(0, MAX_RECENT),
      watching: this.settings.watching && this.watchers.size > 0,
      pending: this.pending,
      lastRunAt: this.lastRunAt,
    };
  }

  setSettings(raw: unknown): OrganizerState {
    const previousWatching = this.settings.watching;
    const previousGroups = new Map(this.settings.groups.map((group) => [group.id, group]));
    this.settings = normalizeOrganizerSettings(raw);
    this.saveConfig();
    if (!this.stopped) {
      if (this.settings.watching) {
        this.restartWatchers();
        if (!previousWatching) this.scheduleAll(1200);
      } else {
        this.stopWatchers();
      }
    }
    this.reconcileGroupStates(previousGroups);
    return this.getState();
  }

  /** Re-scan folder statistics without changing settings. */
  refresh(groupId?: string): OrganizerState {
    const groups = groupId
      ? this.settings.groups.filter((group) => group.id === groupId)
      : this.settings.groups;
    for (const group of groups) this.refreshGroupState(group);
    return this.getState();
  }

  preview(groupId?: string): OrganizerPreview {
    const preview: OrganizerPreview = { actions: [], scanned: 0, skipped: 0, errors: [] };
    const reserved = new Set<string>();
    for (const group of this.targetGroups(groupId)) {
      const plan = this.planGroup(group, reserved);
      preview.actions.push(...plan.actions);
      preview.scanned += plan.scanned;
      preview.skipped += plan.skipped;
      preview.errors.push(...plan.errors);
    }
    return preview;
  }

  run(groupId?: string): OrganizerRunResult {
    const result: OrganizerRunResult = {
      actions: [],
      scanned: 0,
      skipped: 0,
      errors: [],
      moved: 0,
      archived: 0,
    };
    const groups = this.targetGroups(groupId);
    if (!groups.length) return result;
    this.pending = true;
    try {
      const reserved = new Set<string>();
      for (const group of groups) {
        if (this.processingGroups.has(group.id)) continue;
        this.processingGroups.add(group.id);
        try {
          try {
            fs.mkdirSync(group.targetRoot, { recursive: true });
          } catch (err) {
            result.errors.push(`${group.name}: 无法创建目标文件夹 ${group.targetRoot} (${err instanceof Error ? err.message : err})`);
            continue;
          }
          const plan = this.planGroup(group, reserved);
          result.scanned += plan.scanned;
          result.skipped += plan.skipped;
          result.errors.push(...plan.errors);
          for (const action of plan.actions) {
            const moved = movePath(action.sourcePath, action.targetPath);
            if (moved.success) {
              result.actions.push({ ...action, target: moved.destination });
              if (action.reason === 'archive') result.archived += 1;
              else result.moved += 1;
              this.addActivity({
                id: makeId('act'),
                at: Date.now(),
                type: action.reason === 'archive' ? 'archived' : 'moved',
                file: action.file,
                target: moved.destination,
                rule: action.rule,
                size: action.size,
                groupId: group.id,
                groupName: group.name,
              });
            } else {
              result.errors.push(`${action.file}: ${moved.error || '移动失败'}`);
              this.addActivity({
                id: makeId('act'),
                at: Date.now(),
                type: 'error',
                file: action.file,
                target: action.target,
                rule: action.rule,
                size: action.size,
                message: moved.error,
                groupId: group.id,
                groupName: group.name,
              });
            }
          }
          this.refreshGroupState(group);
        } finally {
          this.processingGroups.delete(group.id);
        }
      }
    } finally {
      this.pending = false;
    }
    this.lastRunAt = Date.now();
    this.saveConfig();
    return result;
  }

  private cloneSettings(): OrganizerSettings {
    return {
      ...this.settings,
      groups: this.settings.groups.map((group) => ({
        ...group,
        sources: [...group.sources],
        rules: group.rules.map((rule) => ({ ...rule, extensions: [...rule.extensions] })),
        archive: { ...group.archive },
      })),
    };
  }

  private loadConfig(): { settings: OrganizerSettings; recent: OrganizerActivity[] } {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as Partial<StoredOrganizerConfig>;
        const settings = normalizeOrganizerSettings(parsed.settings);
        const recent = Array.isArray(parsed.recent)
          ? parsed.recent.filter((item) => item && typeof item === 'object').slice(0, MAX_RECENT) as OrganizerActivity[]
          : [];
        return { settings, recent };
      }
    } catch (err) {
      console.warn('File organizer: failed to load config:', err);
    }
    return { settings: normalizeOrganizerSettings(null), recent: [] };
  }

  private saveConfig(): void {
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      const payload: StoredOrganizerConfig = {
        version: CONFIG_VERSION,
        settings: this.settings,
        recent: this.recent.slice(0, MAX_RECENT),
      };
      fs.writeFileSync(this.configPath, JSON.stringify(payload, null, 2), 'utf-8');
    } catch (err) {
      console.warn('File organizer: failed to save config:', err);
    }
  }

  private addActivity(activity: OrganizerActivity): void {
    this.recent.unshift(activity);
    if (this.recent.length > MAX_RECENT) this.recent.length = MAX_RECENT;
  }

  private targetGroups(groupId?: string): OrganizerGroup[] {
    return this.settings.groups.filter((group) =>
      group.enabled && (!groupId || group.id === groupId),
    );
  }

  private watchKey(groupId: string, source: string): string {
    return `${groupId}::${source.toLowerCase()}`;
  }

  private stopWatchers(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const watcher of this.watchers.values()) {
      try { watcher.close(); } catch { /* best effort */ }
    }
    this.watchers.clear();
  }

  private restartWatchers(): void {
    this.stopWatchers();
    if (this.stopped || !this.settings.watching) return;
    for (const group of this.settings.groups) {
      if (!group.enabled) continue;
      for (const source of group.sources) {
        if (!fs.existsSync(source)) continue;
        try {
          const watcher = fs.watch(source, { persistent: false }, (_event, fileName) => {
            if (fileName && String(fileName).startsWith('.')) return;
            this.scheduleGroup(group.id, 900);
          });
          watcher.on('error', (err) => {
            console.warn(`File organizer: watcher error for ${source}:`, err);
            try { watcher.close(); } catch { /* best effort */ }
            this.watchers.delete(this.watchKey(group.id, source));
            this.scheduleGroup(group.id, 3000);
          });
          this.watchers.set(this.watchKey(group.id, source), watcher);
        } catch (err) {
          console.warn(`File organizer: failed to watch ${source}:`, err);
        }
      }
    }
  }

  private scheduleAll(delayMs: number): void {
    for (const group of this.settings.groups) {
      if (group.enabled) this.scheduleGroup(group.id, delayMs);
    }
  }

  private scheduleGroup(groupId: string, delayMs: number): void {
    if (this.stopped) return;
    const existing = this.debounceTimers.get(groupId);
    if (existing) clearTimeout(existing);
    this.debounceTimers.set(groupId, setTimeout(() => {
      this.debounceTimers.delete(groupId);
      if (this.stopped || !this.settings.watching) return;
      const group = this.settings.groups.find((item) => item.id === groupId);
      if (!group || !group.enabled) return;
      try {
        const result = this.run(groupId);
        if (result.moved + result.archived > 0) {
          console.log(`File organizer: ${group.name}: ${result.moved} moved, ${result.archived} archived`);
        }
      } catch (err) {
        console.warn(`File organizer: scan failed for ${group.name}:`, err);
      }
    }, Math.max(250, delayMs)));
  }

  private ensureGroupStates(): void {
    for (const group of this.settings.groups) {
      if (!this.groupStates.has(group.id)) this.refreshGroupState(group);
    }
  }

  private reconcileGroupStates(previous: Map<string, OrganizerGroup>): void {
    const ids = new Set(this.settings.groups.map((group) => group.id));
    for (const id of this.groupStates.keys()) {
      if (!ids.has(id)) this.groupStates.delete(id);
    }
    for (const group of this.settings.groups) {
      const before = previous.get(group.id);
      const state = this.groupStates.get(group.id);
      const changed = !before
        || !samePath(before.targetRoot, group.targetRoot)
        || before.sources.length !== group.sources.length
        || before.sources.some((source, index) => !samePath(source, group.sources[index]));
      if (!state || changed) {
        this.refreshGroupState(group);
        continue;
      }
      state.name = group.name;
      state.enabled = group.enabled;
      for (const source of state.sources) {
        source.watching = this.watchers.has(this.watchKey(group.id, source.path));
      }
    }
  }

  private placeholderGroupState(group: OrganizerGroup): OrganizerGroupState {
    return {
      id: group.id,
      name: group.name,
      enabled: group.enabled,
      sources: group.sources.map((source) => ({
        path: source,
        exists: false,
        watching: this.watchers.has(this.watchKey(group.id, source)),
        fileCount: 0,
        totalSize: 0,
        categories: [],
        lastScanAt: null,
      })),
      targetRoot: group.targetRoot,
      targetExists: false,
      fileCount: 0,
      totalSize: 0,
      categories: [],
      lastScanAt: null,
    };
  }

  private refreshGroupState(group: OrganizerGroup): void {
    const sourceStates = group.sources.map((source) => this.scanSource(group, source));
    const categories = new Map<string, OrganizerCategorySummary>();
    for (const source of sourceStates) {
      for (const category of source.categories) {
        const bucket = categories.get(category.name) ?? { name: category.name, count: 0, size: 0 };
        bucket.count += category.count;
        bucket.size += category.size;
        categories.set(category.name, bucket);
      }
    }
    let targetExists = false;
    try {
      targetExists = fs.statSync(group.targetRoot).isDirectory();
    } catch {
      targetExists = false;
    }
    const errors = sourceStates.map((source) => source.lastError).filter(Boolean) as string[];
    this.groupStates.set(group.id, {
      id: group.id,
      name: group.name,
      enabled: group.enabled,
      sources: sourceStates,
      targetRoot: group.targetRoot,
      targetExists,
      fileCount: sourceStates.reduce((sum, source) => sum + source.fileCount, 0),
      totalSize: sourceStates.reduce((sum, source) => sum + source.totalSize, 0),
      categories: Array.from(categories.values()).sort((left, right) => right.count - left.count),
      lastScanAt: sourceStates.reduce((max, source) => Math.max(max, source.lastScanAt || 0), 0) || null,
      lastError: errors.length ? errors.join('；') : undefined,
    });
  }

  private scanSource(group: OrganizerGroup, source: string): OrganizerSourceState {
    const state: OrganizerSourceState = {
      path: source,
      exists: false,
      watching: this.watchers.has(this.watchKey(group.id, source)),
      fileCount: 0,
      totalSize: 0,
      categories: [],
      lastScanAt: Date.now(),
    };
    const categories = new Map<string, { count: number; size: number }>();
    try {
      const stat = fs.statSync(source);
      if (!stat.isDirectory()) throw new Error('路径不是文件夹');
      state.exists = true;
      const targetRoot = path.resolve(group.targetRoot);
      const skipTarget = !samePath(targetRoot, source) && isPathInside(source, targetRoot)
        ? targetRoot
        : '';
      let visited = 0;
      const walk = (dir: string) => {
        if (visited >= MAX_STATE_FILES) return;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (visited >= MAX_STATE_FILES) return;
          if (entry.isSymbolicLink()) continue;
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (skipTarget && (fullPath === skipTarget || isPathInside(skipTarget, fullPath))) continue;
            walk(fullPath);
            continue;
          }
          if (!entry.isFile()) continue;
          visited += 1;
          let size = 0;
          try { size = fs.statSync(fullPath).size; } catch { /* skip */ }
          const extension = path.extname(entry.name).replace(/^\./, '').toLowerCase();
          const rule = findOrganizerRule(group.rules, extension);
          const name = rule?.name || (this.settings.includeUnknown ? '其他' : '未匹配');
          const bucket = categories.get(name) ?? { count: 0, size: 0 };
          bucket.count += 1;
          bucket.size += size;
          categories.set(name, bucket);
          state.fileCount += 1;
          state.totalSize += size;
        }
      };
      walk(source);
    } catch (err) {
      state.lastError = err instanceof Error ? err.message : String(err);
    }
    state.categories = Array.from(categories.entries())
      .map(([name, value]) => ({ name, ...value }))
      .sort((left, right) => right.count - left.count);
    return state;
  }

  private planGroup(group: OrganizerGroup, reserved: Set<string>): OrganizerPreview & { actions: PlannedAction[] } {
    const result: OrganizerPreview & { actions: PlannedAction[] } = {
      actions: [],
      scanned: 0,
      skipped: 0,
      errors: [],
    };
    const archiveCutoff = Date.now() - group.archive.afterDays * 86_400_000;
    for (const source of group.sources) {
      try {
        const stat = fs.statSync(source);
        if (!stat.isDirectory()) throw new Error('路径不是文件夹');
        const entries = fs.readdirSync(source, { withFileTypes: true });
        let inspected = 0;
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          if (inspected >= MAX_SCAN_FILES) break;
          inspected += 1;
          result.scanned += 1;
          const fileName = entry.name;
          if (fileName.startsWith('.') || fileName.startsWith('~$')) {
            result.skipped += 1;
            continue;
          }
          const fullPath = path.join(source, fileName);
          let fileStat: fs.Stats;
          try { fileStat = fs.statSync(fullPath); } catch {
            result.skipped += 1;
            continue;
          }
          const extension = path.extname(fileName).replace(/^\./, '').toLowerCase();
          if (IGNORED_EXTENSIONS.has(extension)) {
            result.skipped += 1;
            continue;
          }

          if (group.archive.enabled && fileStat.mtimeMs < archiveCutoff) {
            const month = localDateParts(new Date(fileStat.mtimeMs)).date.slice(0, 7);
            const targetFolder = this.resolveTarget(group, path.join(group.archive.folder, month));
            if (!targetFolder) {
              result.errors.push(`${fileName}: 归档目录无效`);
              continue;
            }
            const target = this.uniquePlannedTarget(path.join(targetFolder, fileName), reserved);
            result.actions.push({
              groupId: group.id,
              groupName: group.name,
              sourceRoot: source,
              file: fileName,
              sourcePath: fullPath,
              target,
              targetPath: target,
              rule: '归档',
              reason: 'archive',
              size: fileStat.size,
            });
            continue;
          }

          const rule = findOrganizerRule(group.rules, extension);
          if (!rule && !this.settings.includeUnknown) {
            result.skipped += 1;
            continue;
          }
          const folderName = rule?.folder || this.settings.unknownFolder;
          const targetFolder = this.resolveTarget(group, folderName);
          if (!targetFolder) {
            result.errors.push(`${fileName}: 目标目录无效`);
            continue;
          }
          const targetName = buildOrganizerFileName(
            fileName,
            rule?.name || '其他',
            this.settings,
            new Date(fileStat.mtimeMs),
          );
          const target = this.uniquePlannedTarget(path.join(targetFolder, targetName), reserved);
          if (samePath(target, fullPath)) {
            result.skipped += 1;
            continue;
          }
          result.actions.push({
            groupId: group.id,
            groupName: group.name,
            sourceRoot: source,
            file: fileName,
            sourcePath: fullPath,
            target,
            targetPath: target,
            rule: rule?.name || '其他',
            reason: 'classify',
            size: fileStat.size,
          });
        }
      } catch (err) {
        result.errors.push(`${source}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  }

  private resolveTarget(group: OrganizerGroup, relative: string): string | null {
    try {
      const root = path.resolve(group.targetRoot);
      const target = path.resolve(root, relative);
      return isPathInside(root, target) ? target : null;
    } catch {
      return null;
    }
  }

  /** Reserve a preview name that is both free on disk and unused by this plan. */
  private uniquePlannedTarget(candidate: string, reserved: Set<string>): string {
    const isFree = (value: string) => !fs.existsSync(value) && !reserved.has(value.toLowerCase());
    if (isFree(candidate)) {
      reserved.add(candidate.toLowerCase());
      return candidate;
    }
    const dir = path.dirname(candidate);
    const { base, ext } = splitExtension(path.basename(candidate));
    for (let index = 1; index < 10_000; index += 1) {
      const next = path.join(dir, `${base} (${index})${ext}`);
      if (isFree(next)) {
        reserved.add(next.toLowerCase());
        return next;
      }
    }
    reserved.add(candidate.toLowerCase());
    return candidate;
  }
}
