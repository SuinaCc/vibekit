import * as path from 'path';
import type {
  OrganizerArchive,
  OrganizerGroup,
  OrganizerRenameMode,
  OrganizerRule,
  OrganizerSettings,
} from '../types/fileTools';

export const DEFAULT_ORGANIZER_RULES: OrganizerRule[] = [
  { id: 'images', name: '图片', folder: '图片', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic', 'raw'], enabled: true },
  { id: 'documents', name: '文档', folder: '文档', extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'rtf', 'csv', 'epub'], enabled: true },
  { id: 'videos', name: '视频', folder: '视频', extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v'], enabled: true },
  { id: 'audio', name: '音频', folder: '音频', extensions: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma'], enabled: true },
  { id: 'archives', name: '压缩包', folder: '压缩包', extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'], enabled: true },
  { id: 'installers', name: '安装包', folder: '安装包', extensions: ['exe', 'msi', 'apk', 'dmg', 'pkg', 'deb', 'appimage'], enabled: true },
  { id: 'code', name: '代码', folder: '代码', extensions: ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'go', 'rs', 'c', 'cpp', 'h', 'hpp', 'json', 'yaml', 'yml', 'html', 'css', 'scss', 'sh', 'ps1'], enabled: true },
];

export const DEFAULT_ORGANIZER_ARCHIVE: OrganizerArchive = {
  enabled: false,
  afterDays: 30,
  folder: '_Archive',
};

export const DEFAULT_ORGANIZER_SETTINGS: OrganizerSettings = {
  watching: false,
  groups: [],
  renameMode: 'keep',
  renameTemplate: '{date}_{name}.{ext}',
  includeUnknown: false,
  unknownFolder: '_其他',
};

export function cloneDefaultRules(): OrganizerRule[] {
  return DEFAULT_ORGANIZER_RULES.map((rule) => ({ ...rule, extensions: [...rule.extensions] }));
}

const MAX_GROUPS = 30;
const MAX_SOURCES = 20;
const MAX_RULES = 30;
const MAX_NAME = 40;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, number));
}

function toAbsolutePath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (!path.isAbsolute(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return null;
  try {
    return path.resolve(trimmed);
  } catch {
    return null;
  }
}

export function localDateParts(date: Date): { date: string; time: string } {
  const pad = (value: number) => (value < 10 ? `0${value}` : String(value));
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  };
}

function sanitizeOrganizerName(value: string): string {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') throw new Error('名称无效');
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
  return reserved.test(cleaned) ? `_${cleaned}` : cleaned;
}

function normalizeRelativeFolder(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const segments = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!segments.length || segments.some((segment) => segment === '..')) return fallback;
  try {
    return segments.map((segment) => sanitizeOrganizerName(segment)).join(path.sep);
  } catch {
    return fallback;
  }
}

function normalizeExtensions(value: unknown): string[] {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，\s]+/) : [];
  const result: string[] = [];
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const extension = item.trim().replace(/^\./, '').toLowerCase();
    if (!extension || !/^[a-z0-9][a-z0-9+_-]{0,15}$/i.test(extension)) continue;
    if (!result.includes(extension)) result.push(extension);
    if (result.length >= 80) break;
  }
  return result;
}

function normalizeRule(raw: unknown, index: number): OrganizerRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, 30) : '';
  if (!name) return null;
  const extensions = normalizeExtensions(value.extensions);
  if (!extensions.length) return null;
  return {
    id: typeof value.id === 'string' && value.id ? value.id.slice(0, 80) : `rule-${index + 1}`,
    name,
    folder: normalizeRelativeFolder(value.folder, name),
    extensions,
    enabled: value.enabled !== false,
  };
}

function normalizeRules(raw: unknown, fallback: OrganizerRule[]): OrganizerRule[] {
  if (!Array.isArray(raw)) return fallback.map((rule) => ({ ...rule, extensions: [...rule.extensions] }));
  const rules: OrganizerRule[] = [];
  const seenIds = new Set<string>();
  for (const item of raw.slice(0, MAX_RULES)) {
    const rule = normalizeRule(item, rules.length);
    if (!rule || seenIds.has(rule.id)) continue;
    seenIds.add(rule.id);
    rules.push(rule);
  }
  return rules;
}

function normalizeArchive(raw: unknown, legacy?: Record<string, unknown>): OrganizerArchive {
  const source = raw && typeof raw === 'object'
    ? raw as Record<string, unknown>
    : legacy && typeof legacy === 'object'
      ? legacy
      : {};
  return {
    enabled: source.enabled === true || source.archiveEnabled === true,
    afterDays: clampInt(source.afterDays ?? source.archiveAfterDays, 1, 3650, DEFAULT_ORGANIZER_ARCHIVE.afterDays),
    folder: normalizeRelativeFolder(source.folder ?? source.archiveFolder, DEFAULT_ORGANIZER_ARCHIVE.folder),
  };
}

function normalizeSources(value: Record<string, unknown>): string[] {
  const raw = Array.isArray(value.sources)
    ? value.sources
    : typeof value.path === 'string'
      ? [value.path]
      : [];
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_SOURCES)) {
    const resolved = toAbsolutePath(item);
    if (!resolved) continue;
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(resolved);
  }
  return sources;
}

function normalizeGroup(raw: unknown, index: number, fallbackRules: OrganizerRule[]): OrganizerGroup | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const sources = normalizeSources(value);
  if (!sources.length) return null;
  const targetRoot = toAbsolutePath(value.targetRoot) || sources[0];
  const name = typeof value.name === 'string' && value.name.trim()
    ? value.name.trim().slice(0, MAX_NAME)
    : (path.basename(targetRoot).trim() || `分组 ${index + 1}`);
  return {
    id: typeof value.id === 'string' && value.id ? value.id.slice(0, 80) : `group-${index + 1}`,
    name,
    enabled: value.enabled !== false,
    sources,
    targetRoot,
    rules: normalizeRules(value.rules, fallbackRules.length ? fallbackRules : cloneDefaultRules()),
    archive: normalizeArchive(value.archive, value),
  };
}

/** Read both the current group model and the v1 single-folder model. */
export function normalizeOrganizerSettings(raw: unknown): OrganizerSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_ORGANIZER_SETTINGS,
      groups: [],
    };
  }
  const value = raw as Record<string, unknown>;
  const groups: OrganizerGroup[] = [];
  const seenIds = new Set<string>();
  const pushGroup = (group: OrganizerGroup | null) => {
    if (!group) return;
    if (seenIds.has(group.id)) group.id = `${group.id}-${groups.length + 1}`;
    seenIds.add(group.id);
    groups.push(group);
  };

  if (Array.isArray(value.groups)) {
    for (const item of value.groups.slice(0, MAX_GROUPS)) {
      pushGroup(normalizeGroup(item, groups.length, cloneDefaultRules()));
    }
  } else if (Array.isArray(value.folders)) {
    // v1 -> v2: every watched folder becomes a group whose target is itself.
    const legacyRules = normalizeRules(value.rules, cloneDefaultRules());
    for (const item of value.folders.slice(0, MAX_GROUPS)) {
      if (!item || typeof item !== 'object') continue;
      const folder = item as Record<string, unknown>;
      const folderPath = toAbsolutePath(folder.path);
      if (!folderPath) continue;
      pushGroup(normalizeGroup({
        id: folder.id,
        name: path.basename(folderPath).trim() || `分组 ${groups.length + 1}`,
        enabled: folder.enabled,
        sources: [folderPath],
        targetRoot: folderPath,
        rules: legacyRules,
        archive: {
          enabled: folder.archiveEnabled === true,
          afterDays: folder.archiveAfterDays,
          folder: folder.archiveFolder,
        },
      }, groups.length, legacyRules));
    }
  }

  const renameMode: OrganizerRenameMode = value.renameMode === 'date-prefix' || value.renameMode === 'template'
    ? value.renameMode
    : 'keep';
  const renameTemplate = typeof value.renameTemplate === 'string' && value.renameTemplate.trim()
    ? value.renameTemplate.trim().slice(0, 160)
    : DEFAULT_ORGANIZER_SETTINGS.renameTemplate;
  return {
    watching: value.watching === true,
    groups,
    renameMode,
    renameTemplate,
    includeUnknown: value.includeUnknown === true,
    unknownFolder: normalizeRelativeFolder(value.unknownFolder, DEFAULT_ORGANIZER_SETTINGS.unknownFolder),
  };
}

/** Match the first enabled rule that owns this extension. */
export function findOrganizerRule(rules: OrganizerRule[], extension: string): OrganizerRule | null {
  const normalized = extension.replace(/^\./, '').toLowerCase();
  return rules.find((rule) => rule.enabled && rule.extensions.includes(normalized)) ?? null;
}

/** Build the destination file name for a rule. */
export function buildOrganizerFileName(
  fileName: string,
  ruleName: string,
  settings: Pick<OrganizerSettings, 'renameMode' | 'renameTemplate'>,
  now = new Date(),
): string {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  const parts = localDateParts(now);
  let output: string;
  if (settings.renameMode === 'date-prefix') {
    output = `${parts.date}_${fileName}`;
  } else if (settings.renameMode === 'template') {
    output = (settings.renameTemplate || '{date}_{name}.{ext}')
      .replace(/\{name\}/gi, base)
      .replace(/\{ext\}/gi, ext.replace(/^\./, ''))
      .replace(/\{date\}/gi, parts.date)
      .replace(/\{time\}/gi, parts.time)
      .replace(/\{category\}/gi, ruleName);
    if (!path.extname(output) && ext) output += ext;
  } else {
    output = fileName;
  }
  try {
    return sanitizeOrganizerName(output).slice(0, 180);
  } catch {
    return fileName;
  }
}
