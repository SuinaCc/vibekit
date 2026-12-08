import { app, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { getConfigDir } from '../utils/paths';
import type { UpdateInfo, UpdateState } from '@shared/types/update';

const RELEASES_API = 'https://api.github.com/repos/SuinaCc/vibekit/releases/latest';
const RELEASES_PAGE = 'https://github.com/SuinaCc/vibekit/releases';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const START_DELAY_MS = 10_000;
const REQUEST_TIMEOUT_MS = 8_000;
/** Re-opening settings should not fire a request every time. */
const CACHE_TTL_MS = 30 * 60 * 1000;

interface UpdateStore {
  enabled: boolean;
  lastCheckAt: number | null;
  latest: UpdateInfo | null;
}

const DEFAULT_STORE: UpdateStore = { enabled: true, lastCheckAt: null, latest: null };

/** Compare "1.2.10" vs "1.2.9" etc. Returns >0 when a is newer. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v.replace(/^v/, '').split(/[-+]/)[0].split('.').map((p) => Number(p) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * Lightweight update checker. Only ever performs a single unauthenticated GET
 * to the public GitHub Releases API; no local data is uploaded. Every failure
 * is swallowed so the offline-first experience is never interrupted.
 */
export class UpdateService {
  private store: UpdateStore;
  private state: UpdateState;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private notifiedTag = '';

  constructor(private readonly onAvailable?: (info: UpdateInfo) => void) {
    this.store = this.loadStore();
    this.state = this.toState(false, null);
  }

  private get storePath(): string {
    return path.join(getConfigDir(), 'updates.json');
  }

  private loadStore(): UpdateStore {
    try {
      if (!fs.existsSync(this.storePath)) return { ...DEFAULT_STORE };
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf-8')) as Partial<UpdateStore>;
      return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
        lastCheckAt: typeof raw.lastCheckAt === 'number' ? raw.lastCheckAt : null,
        latest: raw.latest && typeof raw.latest === 'object' && typeof raw.latest.version === 'string'
          ? raw.latest as UpdateInfo
          : null,
      };
    } catch {
      return { ...DEFAULT_STORE };
    }
  }

  private saveStore(): void {
    try {
      const dir = getConfigDir();
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = this.storePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), 'utf-8');
      fs.renameSync(tmp, this.storePath);
    } catch {
      // Best effort: update checks must never break the app.
    }
  }

  private toState(checking: boolean, error: string | null): UpdateState {
    const latest = this.store.latest;
    return {
      currentVersion: app.getVersion(),
      enabled: this.store.enabled,
      checking,
      lastCheckAt: this.store.lastCheckAt,
      latest,
      available: !!latest && compareVersions(latest.version, app.getVersion()) > 0,
      error,
    };
  }

  getState(): UpdateState {
    return this.toState(false, null);
  }

  /** Called once after app ready; first check is delayed so startup stays instant. */
  start(): void {
    if (!this.store.enabled) return;
    setTimeout(() => { void this.check(); }, START_DELAY_MS);
    this.timer = setInterval(() => { void this.check(); }, CHECK_INTERVAL_MS);
  }

  destroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setEnabled(enabled: boolean): UpdateState {
    this.store.enabled = !!enabled;
    this.saveStore();
    this.destroy();
    if (this.store.enabled) this.start();
    return this.getState();
  }

  async check(force = false): Promise<UpdateState> {
    if (this.inFlight || !this.store.enabled) return this.getState();
    if (!force && this.store.lastCheckAt && Date.now() - this.store.lastCheckAt < CACHE_TTL_MS) {
      return this.getState();
    }
    this.inFlight = true;
    let error: string | null = null;
    try {
      const res = await fetch(RELEASES_API, {
        headers: { 'User-Agent': 'VibeKit-Updater', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as Record<string, unknown>;
      const tag = typeof data.tag_name === 'string' ? data.tag_name : '';
      if (!tag) throw new Error('Invalid release payload');

      const assets = Array.isArray(data.assets) ? data.assets as Array<Record<string, unknown>> : [];
      const exe = assets.find((a) => typeof a.name === 'string' && /\.exe$/i.test(a.name));
      const info: UpdateInfo = {
        version: tag.replace(/^v/, ''),
        tag,
        notes: typeof data.body === 'string' ? data.body.slice(0, 4000) : '',
        releaseUrl: typeof data.html_url === 'string' ? data.html_url : RELEASES_PAGE,
        downloadUrl: typeof exe?.browser_download_url === 'string' ? exe.browser_download_url : RELEASES_PAGE,
        publishedAt: typeof data.published_at === 'string' ? data.published_at : '',
      };
      this.store.latest = info;
      this.store.lastCheckAt = Date.now();
      this.saveStore();

      if (compareVersions(info.version, app.getVersion()) > 0 && this.notifiedTag !== tag) {
        this.notifiedTag = tag;
        try { this.onAvailable?.(info); } catch { /* notification is best effort */ }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      this.inFlight = false;
    }
    this.state = this.toState(false, error);
    return this.state;
  }

  async openRelease(): Promise<void> {
    await shell.openExternal(this.store.latest?.releaseUrl || RELEASES_PAGE);
  }
}
