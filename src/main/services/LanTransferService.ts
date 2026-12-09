import { app, dialog, Notification } from 'electron';
import * as crypto from 'crypto';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import QRCode from 'qrcode';
import type { ConfigService } from './ConfigService';
import type { EventRouter } from './EventRouter';
import type { LanConfig, LanDevice, LanPath, LanPhoneInfo, LanProgress } from '@shared';

const APP_MAGIC = 'local-vibe-box-lan';
const PROTOCOL_VERSION = 1;
const MAX_FILES = 10_000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024 * 1024;
const MAX_PATH_DEPTH = 32;
const BEACON_INTERVAL_MS = 3_000;
const DEVICE_TTL_MS = 15_000;
const CHUNK_SIZE = 256 * 1024;
const MAX_PHONE_FILES = 500;
const PHONE_UPLOAD_FOLDER = '手机上传';

const VIRTUAL_ADAPTER_RE = /vmware|vmnet|virtualbox|virtual box|vbox|hyper-?v|vethernet|wsl|docker|virtual|loopback|tap-windows|\btap\b|tunnel|tun\b|vpn|tailscale|zerotier|radmin|clash|mihomo|sing-?box|hiddify|openvpn|wireguard|host-only|teredo|isatap|npcap|km-test|wan miniport|wi-?fi direct|hosted network|移动热点|蓝牙网络|bluetooth network|sangfor|easyconnect|anyconnect|fortinet|pppoe|utun/i;
const ETHERNET_ADAPTER_RE = /以太网|ethernet|本地连接|local area connection|gbe|gigabit|千兆|万兆/i;
const WIFI_ADAPTER_RE = /wlan|wi-?fi|wireless|无线/i;

interface ManifestFile {
  sourcePath: string;
  relPath: string;
  size: number;
}

interface Beacon {
  magic: string;
  v: number;
  id: string;
  name: string;
  port: number;
}

interface SendContext {
  transferId: string;
  socket: net.Socket;
  device: LanDevice;
  reader: FrameReader;
  manifest: ManifestFile[];
  total: number;
  bytes: number;
  filesDone: number;
  resolveDecision: (value: 'accept' | 'reject') => void;
  rejectDecision: (error: Error) => void;
  ackWaiters: Map<number, { resolve: () => void; reject: (error: Error) => void }>;
  done: boolean;
  cancelled: boolean;
}

interface ReceiveContext {
  socket: net.Socket;
  reader: FrameReader;
  transferId: string;
  senderId: string;
  senderName: string;
  files: Array<{ relPath: string; size: number }>;
  total: number;
  bytes: number;
  filesDone: number;
  root: string;
  current?: {
    index: number;
    relPath: string;
    stream: fs.WriteStream;
    hash: crypto.Hash;
    tempPath: string;
    finalPath: string;
  };
  done: boolean;
  cancelled: boolean;
}

interface PhoneShareEntry {
  name: string;
  sourcePath: string;
  size: number;
}

class FrameReader {
  private buffer = Buffer.alloc(0);

  constructor(private handler: (header: Record<string, any>, data: Buffer) => void) {}

  push(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 4) {
      const headerLength = this.buffer.readUInt32BE(0);
      if (headerLength <= 0 || headerLength > 8 * 1024 * 1024) {
        throw new Error('Invalid frame header');
      }
      if (this.buffer.length < 4 + headerLength) return;

      let header: Record<string, any>;
      try {
        header = JSON.parse(this.buffer.subarray(4, 4 + headerLength).toString('utf8'));
      } catch {
        throw new Error('Invalid frame JSON');
      }

      const dataLength = typeof header.dataLength === 'number' ? header.dataLength : 0;
      if (dataLength < 0 || dataLength > 4 * 1024 * 1024) {
        throw new Error('Invalid frame payload');
      }
      const frameLength = 4 + headerLength + dataLength;
      if (this.buffer.length < frameLength) return;

      const data = this.buffer.subarray(4 + headerLength, frameLength);
      this.buffer = this.buffer.subarray(frameLength);
      this.handler(header, data);
    }
  }
}

function encodeFrame(header: Record<string, unknown>, data?: Buffer): Buffer {
  const body = { ...header, dataLength: data?.length ?? 0 };
  const headerBuffer = Buffer.from(JSON.stringify(body), 'utf8');
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(headerBuffer.length, 0);
  return Buffer.concat([lengthBuffer, headerBuffer, data ?? Buffer.alloc(0)]);
}

async function writeFrame(
  socket: net.Socket,
  header: Record<string, unknown>,
  data?: Buffer,
): Promise<void> {
  const frame = encodeFrame(header, data);
  if (socket.write(frame)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const cleanup = () => {
      socket.off('drain', onDrain);
      socket.off('error', onError);
    };
    socket.once('drain', onDrain);
    socket.once('error', onError);
  });
}

function uniqueFilePath(root: string, name: string): string {
  const parsed = path.parse(name);
  let candidate = path.join(root, name);
  let suffix = 1;
  while (fs.existsSync(candidate) || fs.existsSync(`${candidate}.part`)) {
    candidate = path.join(root, `${parsed.name} (${suffix})${parsed.ext}`);
    suffix++;
  }
  return candidate;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${index === 0 ? value : value.toFixed(1)} ${units[index]}`;
}

export function sanitizeRelativePath(root: string, relPath: string): string {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) {
    throw new Error('非法文件路径');
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error('不允许绝对路径');
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.length === 0 || segments.length > MAX_PATH_DEPTH) {
    throw new Error('非法路径深度');
  }
  for (const segment of segments) {
    if (segment === '..' || /[<>:"|?*]/.test(segment) || /[. ]$/.test(segment)) {
      throw new Error('非法文件路径');
    }
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(segment)) {
      throw new Error('Windows 保留文件名');
    }
  }
  const destination = path.resolve(root, ...segments);
  const relative = path.relative(root, destination);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('路径必须位于接收目录内');
  }
  return destination;
}

/** Keep only a plain file name for files uploaded from a phone. */
export function sanitizeUploadName(raw: unknown): string {
  const value = typeof raw === 'string' ? raw : '';
  const base = path.basename(value.replace(/\\/g, '/')).trim();
  if (!base || base === '.' || base === '..') return '';
  const cleaned = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 180)
    .replace(/[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(cleaned)) return '';
  return cleaned;
}

function isPrivateIpv4(address: string): boolean {
  if (/^10\./.test(address)) return true;
  if (/^192\.168\./.test(address)) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

export class LanTransferService {
  private udp: dgram.Socket | null = null;
  private server: net.Server | null = null;
  private beaconTimer: ReturnType<typeof setInterval> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private devices = new Map<string, LanDevice>();
  private activeSockets = new Map<string, net.Socket>();
  private lastProgressAt = new Map<string, number>();
  private webServer: http.Server | null = null;
  private webToken = '';
  private phoneShare: PhoneShareEntry[] = [];
  private phoneError = '';
  private phonePageCache: { content: string; mtimeMs: number } | null = null;

  constructor(
    private configService: ConfigService,
    private eventRouter: EventRouter,
  ) {}

  async startIfEnabled(): Promise<void> {
    if (this.getConfig().enabled) {
      await this.start().catch((error) => {
        console.warn('LAN start failed:', error);
      });
    }
  }

  getConfig(): LanConfig {
    const config = this.configService.get().lan;
    let changed = false;
    if (!config.deviceId) {
      config.deviceId = crypto.randomUUID();
      changed = true;
    }
    if (!config.deviceName) {
      config.deviceName = os.hostname();
      changed = true;
    }
    if (changed) {
      this.configService.setValue('lan.deviceId', config.deviceId);
      this.configService.setValue('lan.deviceName', config.deviceName);
    }
    return { ...config };
  }

  setConfig(patch: Partial<Pick<LanConfig, 'deviceName' | 'downloadDir' | 'trustedDevices'>>): LanConfig {
    if (typeof patch.deviceName === 'string') {
      this.configService.setValue('lan.deviceName', patch.deviceName.trim().slice(0, 64));
    }
    if (patch.downloadDir !== undefined) {
      this.configService.setValue('lan.downloadDir', patch.downloadDir);
    }
    if (Array.isArray(patch.trustedDevices)) {
      this.configService.setValue('lan.trustedDevices', patch.trustedDevices);
    }
    return this.getConfig();
  }

  getDevices(): LanDevice[] {
    return Array.from(this.devices.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getPhoneInfo(): Promise<LanPhoneInfo> {
    const config = this.getConfig();
    const files = this.phoneShare.map((entry) => ({ name: entry.name, size: entry.size }));
    if (!config.enabled || !this.webServer) {
      return {
        url: null,
        qrDataUrl: null,
        files,
        error: this.phoneError || (config.enabled ? '手机页面未启动' : '请先启用局域网传输'),
      };
    }
    const { address, name } = this.lanAddress();
    const url = `http://${address}:${config.webPort}/?t=${this.webToken}`;
    try {
      const qrDataUrl = await QRCode.toDataURL(url, { margin: 1, width: 280 });
      return { url, qrDataUrl, networkName: `${name} · ${address}`, files };
    } catch (error) {
      return {
        url,
        qrDataUrl: null,
        networkName: `${name} · ${address}`,
        files,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async sharePhoneFiles(paths: string[]): Promise<LanPhoneInfo> {
    if (!Array.isArray(paths) || paths.length === 0) throw new Error('请选择文件或文件夹');
    const manifest = this.buildManifest(paths);
    if (manifest.files.length > MAX_PHONE_FILES) {
      throw new Error(`一次最多共享 ${MAX_PHONE_FILES} 个文件，请分批选择`);
    }
    this.phoneShare = manifest.files.map((file) => ({
      name: file.relPath.replace(/\\/g, '/'),
      sourcePath: file.sourcePath,
      size: file.size,
    }));
    return this.getPhoneInfo();
  }

  async clearPhoneFiles(): Promise<LanPhoneInfo> {
    this.phoneShare = [];
    return this.getPhoneInfo();
  }

  async enable(): Promise<LanConfig> {
    this.configService.setValue('lan.enabled', true);
    await this.start();
    return this.getConfig();
  }

  disable(): void {
    this.configService.setValue('lan.enabled', false);
    this.stop();
  }

  async pickPaths(mode: 'files' | 'folders'): Promise<LanPath[]> {
    const result = await dialog.showOpenDialog({
      properties: mode === 'files'
        ? ['openFile', 'multiSelections']
        : ['openDirectory', 'multiSelections'],
    });
    if (result.canceled) return [];
    return result.filePaths.map((filePath) => {
      const stat = fs.statSync(filePath);
      return {
        path: filePath,
        name: path.basename(filePath),
        isDir: stat.isDirectory(),
        size: stat.isFile() ? stat.size : undefined,
      };
    });
  }

  send(deviceId: string, paths: string[]): { transferId: string } {
    const device = this.devices.get(deviceId);
    if (!device) throw new Error('设备不在线');
    if (!Array.isArray(paths) || paths.length === 0) throw new Error('请选择文件或文件夹');
    const manifest = this.buildManifest(paths);
    const transferId = crypto.randomUUID();
    void this.runSend(transferId, device, manifest).catch((error) => {
      this.emitProgress({
        transferId,
        deviceId: device.id,
        deviceName: device.name,
        direction: 'send',
        state: 'error',
        bytes: 0,
        total: manifest.total,
        filesDone: 0,
        filesTotal: manifest.files.length,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { transferId };
  }

  cancel(transferId: string): void {
    const socket = this.activeSockets.get(transferId);
    if (!socket) return;
    void writeFrame(socket, { type: 'cancel', transferId }).catch(() => {});
    socket.destroy();
  }

  stop(): void {
    if (this.beaconTimer) { clearInterval(this.beaconTimer); this.beaconTimer = null; }
    if (this.cleanupTimer) { clearInterval(this.cleanupTimer); this.cleanupTimer = null; }
    for (const socket of this.activeSockets.values()) {
      try { socket.destroy(); } catch {}
    }
    this.activeSockets.clear();
    this.closePhoneServer();
    this.phoneShare = [];
    this.phoneError = '';
    if (this.server) {
      try { this.server.close(); } catch {}
      this.server = null;
    }
    if (this.udp) {
      try { this.udp.close(); } catch {}
      this.udp = null;
    }
    if (this.devices.size > 0) {
      this.devices.clear();
      this.eventRouter.emit('vibekit:lanDevices', []);
    }
  }

  private async start(): Promise<void> {
    if (this.udp || this.server) return;
    const config = this.getConfig();

    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    await new Promise<void>((resolve, reject) => {
      udp.once('error', reject);
      udp.bind(config.discoveryPort, '0.0.0.0', () => {
        udp.off('error', reject);
        udp.setBroadcast(true);
        resolve();
      });
    });
    udp.on('error', (error) => console.warn('LAN discovery error:', error.message));
    udp.on('message', (message, remote) => this.handleBeacon(message, remote.address));
    this.udp = udp;

    const server = net.createServer((socket) => this.handleConnection(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.transferPort, '0.0.0.0', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      try { udp.close(); } catch {}
      this.udp = null;
      throw error;
    }
    server.on('error', (error) => console.warn('LAN transfer server error:', error.message));
    this.server = server;

    this.webToken = crypto.randomBytes(18).toString('hex');
    this.phoneError = '';
    await this.startPhoneServer().catch((error) => {
      this.phoneError = `手机页面启动失败: ${error instanceof Error ? error.message : String(error)}`;
      console.warn('LAN phone server failed:', this.phoneError);
    });

    this.broadcastBeacon();
    this.beaconTimer = setInterval(() => this.broadcastBeacon(), BEACON_INTERVAL_MS);
    this.cleanupTimer = setInterval(() => this.cleanupDevices(), 5_000);
    console.log(`LAN transfer listening on ${config.transferPort}`);
  }

  private async startPhoneServer(): Promise<void> {
    if (this.webServer) return;
    const config = this.getConfig();
    const server = http.createServer((req, res) => {
      void this.handlePhoneRequest(req, res);
    });
    server.on('clientError', (_error, socket) => {
      try { socket.destroy(); } catch {}
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.webPort, '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.webServer = server;
    console.log(`LAN phone page listening on ${config.webPort}`);
  }

  private closePhoneServer(): void {
    if (!this.webServer) return;
    try { this.webServer.close(); } catch {}
    this.webServer = null;
    this.phonePageCache = null;
  }

  private isPhoneAuthorized(url: URL): boolean {
    if (!this.webToken) return false;
    const provided = Buffer.from(url.searchParams.get('t') || '');
    const expected = Buffer.from(this.webToken);
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  }

  private async handlePhoneRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://localhost');
    if (!this.isPhoneAuthorized(url)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('链接已失效，请在电脑上重新扫码');
      return;
    }

    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = await this.phonePageHtml();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/info') {
        this.respondJson(res, 200, {
          deviceName: this.getConfig().deviceName,
          files: this.phoneShare.map((entry) => ({ name: entry.name, size: entry.size })),
        });
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/file/')) {
        this.servePhoneFile(url, res);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        this.handlePhoneUpload(req, res, url);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(error instanceof Error ? error.message : String(error));
    }
  }

  private servePhoneFile(url: URL, res: http.ServerResponse): void {
    const match = /^\/file\/(\d+)$/.exec(url.pathname);
    const index = match ? Number(match[1]) : -1;
    const entry = this.phoneShare[index];
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('文件不存在或已从电脑端移除');
      return;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(entry.sourcePath);
      if (!stat.isFile()) throw new Error('不是文件');
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('文件不存在或已被移动');
      return;
    }
    const fileName = path.basename(entry.name);
    const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(fileName).replace(/'/g, '%27').replace(/\*/g, '%2A');
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'no-store',
    });
    const stream = fs.createReadStream(entry.sourcePath);
    stream.on('error', () => {
      try { res.destroy(); } catch {}
    });
    stream.pipe(res);
  }

  private handlePhoneUpload(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const name = sanitizeUploadName(url.searchParams.get('name'));
    if (!name) {
      this.respondJson(res, 400, { error: '无效的文件名' });
      req.resume();
      return;
    }
    const declared = Number(req.headers['content-length']);
    const total = Number.isFinite(declared) && declared > 0 ? declared : 0;
    if (total > MAX_FILE_BYTES) {
      this.respondJson(res, 413, { error: '文件过大' });
      req.resume();
      return;
    }

    const root = this.phoneUploadRoot();
    fs.mkdirSync(root, { recursive: true });
    const finalPath = uniqueFilePath(root, name);
    const tempPath = `${finalPath}.part`;
    const transferId = crypto.randomUUID();
    const progressBase = {
      transferId,
      deviceId: 'phone',
      deviceName: '手机',
      direction: 'receive' as const,
      total,
      filesDone: 0,
      filesTotal: 1,
      currentFile: name,
    };
    const stream = fs.createWriteStream(tempPath);
    let bytes = 0;
    let settled = false;
    let lastEmit = 0;

    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      try { req.unpipe(stream); } catch {}
      try { req.resume(); } catch {}
      try { stream.destroy(); } catch {}
      try { fs.rmSync(tempPath, { force: true }); } catch {}
      this.emitProgress({
        ...progressBase,
        state: 'error',
        bytes,
        error: message,
      });
      this.respondJson(res, 400, { error: message });
    };

    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_FILE_BYTES) {
        fail('文件过大');
        return;
      }
      const now = Date.now();
      if (now - lastEmit >= 150) {
        lastEmit = now;
        this.emitProgress({ ...progressBase, state: 'transferring', bytes });
      }
    });
    req.on('aborted', () => fail('上传已中断'));
    req.on('error', (error) => fail(error.message));
    stream.on('error', (error) => fail(error.message));
    stream.on('finish', () => {
      if (settled) return;
      if (total > 0 && bytes !== total) {
        fail(`上传不完整（${bytes}/${total} 字节）`);
        return;
      }
      try {
        fs.renameSync(tempPath, finalPath);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
        return;
      }
      settled = true;
      this.emitProgress({ ...progressBase, state: 'done', bytes, filesDone: 1 });
      if (Notification.isSupported()) {
        new Notification({
          title: '手机文件已收到',
          body: `${name} · ${formatBytes(bytes)}`,
        }).show();
      }
      this.respondJson(res, 200, { ok: true, name: path.basename(finalPath), size: bytes });
    });

    req.pipe(stream);
  }

  private phoneUploadRoot(): string {
    const config = this.getConfig();
    const base = config.downloadDir || path.join(app.getPath('downloads'), 'VibeKit Transfer');
    return path.join(base, PHONE_UPLOAD_FOLDER);
  }

  private respondJson(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) {
      try { res.end(); } catch {}
      return;
    }
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(JSON.stringify(body));
  }

  private async phonePageHtml(): Promise<string> {
    const filePath = path.join(app.getAppPath(), 'out', 'renderer', 'phone-transfer.html');
    try {
      const stat = fs.statSync(filePath);
      if (this.phonePageCache && this.phonePageCache.mtimeMs === stat.mtimeMs) {
        return this.phonePageCache.content;
      }
      const content = fs.readFileSync(filePath, 'utf-8');
      this.phonePageCache = { content, mtimeMs: stat.mtimeMs };
      return content;
    } catch {
      // fall through to dev/fallback
    }
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl) {
      try {
        const response = await fetch(`${devUrl.replace(/\/$/, '')}/phone-transfer.html`);
        if (response.ok) return await response.text();
      } catch {
        // fall through
      }
    }
    return '<!doctype html><html><body style="background:#0d1117;color:#fff;font-family:sans-serif;padding:24px">phone-transfer.html 未构建，请重新运行 build。</body></html>';
  }

  private lanAddress(): { name: string; address: string } {
    const candidates: Array<{ name: string; address: string; score: number }> = [];
    for (const [name, entries] of Object.entries(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family !== 'IPv4' || entry.internal) continue;
        if (!entry.address || entry.address.startsWith('127.')) continue;
        const virtual = VIRTUAL_ADAPTER_RE.test(name);
        let score = virtual ? -200 : 20;
        if (!virtual) {
          if (ETHERNET_ADAPTER_RE.test(name)) score += 70;
          else if (WIFI_ADAPTER_RE.test(name)) score += 50;
        }
        if (isPrivateIpv4(entry.address)) score += 5;
        if (entry.address.startsWith('169.254.')) score -= 40;
        if (entry.address.endsWith('.1')) score -= 30;
        candidates.push({ name, address: entry.address, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const chosen = candidates[0];
    return chosen ? { name: chosen.name, address: chosen.address } : { name: '本机', address: '127.0.0.1' };
  }

  private broadcastBeacon(): void {
    if (!this.udp || !this.server) return;
    const config = this.getConfig();
    const address = this.server.address();
    if (!address || typeof address === 'string') return;
    const beacon: Beacon = {
      magic: APP_MAGIC,
      v: PROTOCOL_VERSION,
      id: config.deviceId,
      name: config.deviceName,
      port: address.port,
    };
    const payload = Buffer.from(JSON.stringify(beacon), 'utf8');
    const targets = new Set<string>(['255.255.255.255']);
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family !== 'IPv4' || entry.internal) continue;
        const ip = entry.address.split('.').map(Number);
        const mask = entry.netmask.split('.').map(Number);
        const broadcast = ip.map((value, index) => (value & mask[index]) | (~mask[index] & 255)).join('.');
        targets.add(broadcast);
      }
    }
    for (const target of targets) {
      try { this.udp.send(payload, 0, payload.length, config.discoveryPort, target); } catch {}
    }
  }

  private handleBeacon(message: Buffer, address: string): void {
    try {
      const beacon = JSON.parse(message.toString('utf8')) as Beacon;
      if (beacon.magic !== APP_MAGIC || beacon.v !== PROTOCOL_VERSION) return;
      const config = this.getConfig();
      if (!beacon.id || beacon.id === config.deviceId) return;
      const previous = this.devices.get(beacon.id);
      const device: LanDevice = {
        id: beacon.id,
        name: (beacon.name || '未知设备').slice(0, 64),
        address,
        port: beacon.port,
        lastSeen: Date.now(),
      };
      this.devices.set(beacon.id, device);
      if (!previous
        || previous.name !== device.name
        || previous.address !== device.address
        || previous.port !== device.port
        || device.lastSeen - previous.lastSeen > 6_000) {
        this.emitDevices();
      }
    } catch { /* ignore malformed beacons */ }
  }

  private cleanupDevices(): void {
    const cutoff = Date.now() - DEVICE_TTL_MS;
    let changed = false;
    for (const [id, device] of this.devices) {
      if (device.lastSeen < cutoff) {
        this.devices.delete(id);
        changed = true;
      }
    }
    if (changed) this.emitDevices();
  }

  private emitDevices(): void {
    this.eventRouter.emit('vibekit:lanDevices', this.getDevices());
  }

  private buildManifest(paths: string[]): { files: ManifestFile[]; total: number } {
    const files: ManifestFile[] = [];
    const used = new Set<string>();
    let total = 0;

    const addFile = (sourcePath: string, relPath: string) => {
      const stat = fs.statSync(sourcePath);
      if (!stat.isFile()) return;
      if (stat.size > MAX_FILE_BYTES) throw new Error(`文件过大: ${path.basename(sourcePath)}`);
      let candidate = relPath;
      let suffix = 1;
      while (used.has(candidate)) {
        const parsed = path.parse(relPath);
        candidate = path.join(parsed.dir, `${parsed.name} (${suffix})${parsed.ext}`);
        suffix++;
      }
      used.add(candidate);
      files.push({ sourcePath, relPath: candidate, size: stat.size });
      total += stat.size;
      if (files.length > MAX_FILES) throw new Error('文件数量超过限制');
      if (total > MAX_TOTAL_BYTES) throw new Error('传输总大小超过限制');
    };

    const walk = (dir: string, base: string, depth: number) => {
      if (depth > MAX_PATH_DEPTH) throw new Error('目录层级过深');
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        const relPath = path.join(base, entry.name);
        if (entry.isDirectory()) walk(fullPath, relPath, depth + 1);
        else if (entry.isFile()) addFile(fullPath, relPath);
      }
    };

    for (const selected of paths) {
      const stat = fs.statSync(selected);
      if (stat.isDirectory()) walk(selected, path.basename(selected), 0);
      else addFile(selected, path.basename(selected));
    }

    if (files.length === 0) throw new Error('没有可发送的文件');
    return { files, total };
  }

  private async runSend(
    transferId: string,
    device: LanDevice,
    manifest: { files: ManifestFile[]; total: number },
  ): Promise<void> {
    const config = this.getConfig();
    let resolveDecision!: (value: 'accept' | 'reject') => void;
    let rejectDecision!: (error: Error) => void;
    const decision = new Promise<'accept' | 'reject'>((resolve, reject) => {
      resolveDecision = resolve;
      rejectDecision = reject;
    });

    const socket = net.createConnection({ host: device.address, port: device.port });
    const context: SendContext = {
      transferId,
      socket,
      device,
      reader: new FrameReader((header) => {
        if (header.type === 'accept') resolveDecision('accept');
        else if (header.type === 'reject') resolveDecision('reject');
        else if (header.type === 'file-ack') {
          const waiter = context.ackWaiters.get(Number(header.index));
          if (waiter) {
            context.ackWaiters.delete(Number(header.index));
            waiter.resolve();
          }
        } else if (header.type === 'error') {
          this.failSend(context, new Error(String(header.message || '接收方错误')));
        }
      }),
      manifest: manifest.files,
      total: manifest.total,
      bytes: 0,
      filesDone: 0,
      resolveDecision,
      rejectDecision,
      ackWaiters: new Map(),
      done: false,
      cancelled: false,
    };

    this.activeSockets.set(transferId, socket);
    socket.on('data', (chunk) => {
      try { context.reader.push(chunk); } catch (error) { this.failSend(context, error instanceof Error ? error : new Error(String(error))); }
    });
    socket.on('error', (error) => this.failSend(context, error));
    socket.on('close', () => {
      if (!context.done && !context.cancelled) this.failSend(context, new Error('连接已关闭'));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      await writeFrame(socket, {
        type: 'hello',
        v: PROTOCOL_VERSION,
        deviceId: config.deviceId,
        deviceName: config.deviceName,
      });
      await writeFrame(socket, {
        type: 'offer',
        transferId,
        deviceId: config.deviceId,
        deviceName: config.deviceName,
        totalBytes: context.total,
        files: context.manifest.map((file) => ({ relPath: file.relPath, size: file.size })),
      });

      this.emitProgress({
        transferId,
        deviceId: device.id,
        deviceName: device.name,
        direction: 'send',
        state: 'offering',
        bytes: 0,
        total: context.total,
        filesDone: 0,
        filesTotal: context.manifest.length,
      });

      const accepted = await decision;
      if (accepted !== 'accept') {
        this.emitProgress({
          transferId,
          deviceId: device.id,
          deviceName: device.name,
          direction: 'send',
          state: 'cancelled',
          bytes: 0,
          total: context.total,
          filesDone: 0,
          filesTotal: context.manifest.length,
        });
        context.done = true;
        socket.end();
        return;
      }

      for (let index = 0; index < context.manifest.length; index++) {
        const file = context.manifest[index];
        const hash = crypto.createHash('sha256');
        await writeFrame(socket, {
          type: 'file-start',
          transferId,
          index,
          relPath: file.relPath,
          size: file.size,
        });

        const stream = fs.createReadStream(file.sourcePath, { highWaterMark: CHUNK_SIZE });
        for await (const chunk of stream) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(data);
          await writeFrame(socket, { type: 'chunk', transferId, index, length: data.length }, data);
          context.bytes += data.length;
          this.emitProgress({
            transferId,
            deviceId: device.id,
            deviceName: device.name,
            direction: 'send',
            state: 'transferring',
            bytes: context.bytes,
            total: context.total,
            filesDone: context.filesDone,
            filesTotal: context.manifest.length,
            currentFile: file.relPath,
          });
        }

        const ack = new Promise<void>((resolve, reject) => {
          context.ackWaiters.set(index, { resolve, reject });
        });
        await writeFrame(socket, {
          type: 'file-end',
          transferId,
          index,
          sha256: hash.digest('hex'),
        });
        await ack;
        context.filesDone++;
      }

      await writeFrame(socket, { type: 'done', transferId });
      context.done = true;
      this.emitProgress({
        transferId,
        deviceId: device.id,
        deviceName: device.name,
        direction: 'send',
        state: 'done',
        bytes: context.total,
        total: context.total,
        filesDone: context.manifest.length,
        filesTotal: context.manifest.length,
      });
      socket.end();
    } catch (error) {
      this.failSend(context, error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.activeSockets.delete(transferId);
    }
  }

  private failSend(context: SendContext, error: Error): void {
    if (context.done || context.cancelled) return;
    context.cancelled = true;
    context.rejectDecision(error);
    for (const waiter of context.ackWaiters.values()) waiter.reject(error);
    context.ackWaiters.clear();
    context.socket.destroy();
    this.activeSockets.delete(context.transferId);
    this.emitProgress({
      transferId: context.transferId,
      deviceId: context.device.id,
      deviceName: context.device.name,
      direction: 'send',
      state: 'error',
      bytes: context.bytes,
      total: context.total,
      filesDone: context.filesDone,
      filesTotal: context.manifest.length,
      error: error.message,
    });
  }

  private handleConnection(socket: net.Socket): void {
    const context: ReceiveContext = {
      socket,
      reader: new FrameReader((header, data) => this.handleReceiveFrame(context, header, data)),
      transferId: '',
      senderId: '',
      senderName: '',
      files: [],
      total: 0,
      bytes: 0,
      filesDone: 0,
      root: '',
      done: false,
      cancelled: false,
    };

    socket.on('data', (chunk) => {
      try { context.reader.push(chunk); } catch (error) { this.failReceive(context, error instanceof Error ? error : new Error(String(error))); }
    });
    socket.on('error', (error) => this.failReceive(context, error));
    socket.on('close', () => {
      if (!context.done && !context.cancelled) this.failReceive(context, new Error('连接已关闭'));
    });
  }

  private handleReceiveFrame(context: ReceiveContext, header: Record<string, any>, data: Buffer): void {
    switch (header.type) {
      case 'hello':
        context.senderId = String(header.deviceId || '');
        context.senderName = String(header.deviceName || '未知设备').slice(0, 64);
        void writeFrame(context.socket, {
          type: 'hello-ack',
          deviceId: this.getConfig().deviceId,
          deviceName: this.getConfig().deviceName,
        });
        break;
      case 'offer':
        void this.handleOffer(context, header);
        break;
      case 'file-start':
        this.handleFileStart(context, header);
        break;
      case 'chunk':
        this.handleChunk(context, data);
        break;
      case 'file-end':
        this.handleFileEnd(context, header);
        break;
      case 'done':
        this.handleDone(context);
        break;
      case 'cancel':
        context.cancelled = true;
        this.cleanupReceive(context);
        this.emitProgress({
          transferId: context.transferId,
          deviceId: context.senderId,
          deviceName: context.senderName,
          direction: 'receive',
          state: 'cancelled',
          bytes: context.bytes,
          total: context.total,
          filesDone: context.filesDone,
          filesTotal: context.files.length,
        });
        break;
      case 'error':
        this.failReceive(context, new Error(String(header.message || '发送方错误')));
        break;
      default:
        break;
    }
  }

  private async handleOffer(context: ReceiveContext, header: Record<string, any>): Promise<void> {
    try {
      context.transferId = String(header.transferId || '');
      context.senderId = String(header.deviceId || context.senderId);
      context.senderName = String(header.deviceName || context.senderName || '未知设备').slice(0, 64);
      const files = Array.isArray(header.files) ? header.files : [];
      if (!context.transferId || files.length === 0 || files.length > MAX_FILES) {
        throw new Error('无效的文件清单');
      }
      context.root = this.getDownloadRoot(context.senderName);
      let total = 0;
      context.files = files.map((file: any) => {
        if (typeof file.relPath !== 'string' || typeof file.size !== 'number' || file.size < 0 || file.size > MAX_FILE_BYTES) {
          throw new Error('无效的文件条目');
        }
        sanitizeRelativePath(context.root, file.relPath);
        total += file.size;
        if (total > MAX_TOTAL_BYTES) throw new Error('传输总大小超过限制');
        return { relPath: file.relPath, size: file.size };
      });
      context.total = total;
      this.activeSockets.set(context.transferId, context.socket);

      this.eventRouter.emit('vibekit:lanIncoming', {
        transferId: context.transferId,
        deviceId: context.senderId,
        deviceName: context.senderName,
        total,
        filesTotal: context.files.length,
      });

      const config = this.getConfig();
      const trusted = config.trustedDevices.includes(context.senderId);
      let accepted = trusted;
      if (!trusted) {
        const result = await dialog.showMessageBox({
          type: 'question',
          title: '局域网文件传输',
          message: `${context.senderName} 想发送 ${context.files.length} 个文件`,
          detail: `总大小：${formatBytes(total)}\n保存到：${context.root}\n\n${context.files.slice(0, 8).map((file) => file.relPath).join('\n')}${context.files.length > 8 ? `\n… 还有 ${context.files.length - 8} 个文件` : ''}`,
          buttons: ['接收', '拒绝'],
          defaultId: 0,
          cancelId: 1,
          checkboxLabel: '信任此设备，以后自动接收',
          checkboxChecked: false,
          noLink: true,
        });
        accepted = result.response === 0;
        if (accepted && result.checkboxChecked) {
          const next = Array.from(new Set([...config.trustedDevices, context.senderId]));
          this.configService.setValue('lan.trustedDevices', next);
        }
      }

      if (!accepted) {
        try { fs.rmSync(context.root, { recursive: true, force: true }); } catch {}
        this.activeSockets.delete(context.transferId);
        await writeFrame(context.socket, { type: 'reject', transferId: context.transferId });
        context.done = true;
        context.socket.end();
        return;
      }

      await writeFrame(context.socket, { type: 'accept', transferId: context.transferId });
      this.emitProgress({
        transferId: context.transferId,
        deviceId: context.senderId,
        deviceName: context.senderName,
        direction: 'receive',
        state: 'transferring',
        bytes: 0,
        total,
        filesDone: 0,
        filesTotal: context.files.length,
      });
    } catch (error) {
      this.failReceive(context, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private handleFileStart(context: ReceiveContext, header: Record<string, any>): void {
    try {
      if (!context.root) throw new Error('未接受传输');
      const index = Number(header.index);
      const relPath = String(header.relPath || '');
      const destination = sanitizeRelativePath(context.root, relPath);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      let finalPath = destination;
      if (fs.existsSync(finalPath)) {
        const parsed = path.parse(destination);
        let suffix = 1;
        while (fs.existsSync(finalPath)) {
          finalPath = path.join(parsed.dir, `${parsed.name} (${suffix})${parsed.ext}`);
          suffix++;
        }
      }
      const tempPath = `${finalPath}.part`;
      const stream = fs.createWriteStream(tempPath);
      context.current = {
        index,
        relPath,
        stream,
        hash: crypto.createHash('sha256'),
        tempPath,
        finalPath,
      };
    } catch (error) {
      this.failReceive(context, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private handleChunk(context: ReceiveContext, data: Buffer): void {
    if (!context.current) {
      this.failReceive(context, new Error('收到无归属的数据块'));
      return;
    }
    context.current.stream.write(data);
    context.current.hash.update(data);
    context.bytes += data.length;
    this.emitProgress({
      transferId: context.transferId,
      deviceId: context.senderId,
      deviceName: context.senderName,
      direction: 'receive',
      state: 'transferring',
      bytes: context.bytes,
      total: context.total,
      filesDone: context.filesDone,
      filesTotal: context.files.length,
      currentFile: context.current.relPath,
    });
  }

  private handleFileEnd(context: ReceiveContext, header: Record<string, any>): void {
    const current = context.current;
    if (!current) {
      this.failReceive(context, new Error('收到无归属的文件结束帧'));
      return;
    }
    context.current = undefined;
    current.stream.end(() => {
      try {
        const digest = current.hash.digest('hex');
        if (header.sha256 && digest !== String(header.sha256)) {
          throw new Error(`文件校验失败: ${current.relPath}`);
        }
        fs.renameSync(current.tempPath, current.finalPath);
        context.filesDone++;
        this.emitProgress({
          transferId: context.transferId,
          deviceId: context.senderId,
          deviceName: context.senderName,
          direction: 'receive',
          state: 'transferring',
          bytes: context.bytes,
          total: context.total,
          filesDone: context.filesDone,
          filesTotal: context.files.length,
        });
        void writeFrame(context.socket, {
          type: 'file-ack',
          transferId: context.transferId,
          index: current.index,
        });
      } catch (error) {
        try { fs.rmSync(current.tempPath, { force: true }); } catch {}
        this.failReceive(context, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleDone(context: ReceiveContext): void {
    context.done = true;
    this.activeSockets.delete(context.transferId);
    this.emitProgress({
      transferId: context.transferId,
      deviceId: context.senderId,
      deviceName: context.senderName,
      direction: 'receive',
      state: 'done',
      bytes: context.bytes,
      total: context.total,
      filesDone: context.filesDone,
      filesTotal: context.files.length,
    });
    if (Notification.isSupported()) {
      new Notification({
        title: '局域网传输完成',
        body: `${context.senderName} 发送的 ${context.files.length} 个文件已保存`,
      }).show();
    }
    context.socket.end();
  }

  private failReceive(context: ReceiveContext, error: Error): void {
    if (context.done || context.cancelled) return;
    context.cancelled = true;
    this.cleanupReceive(context);
    void writeFrame(context.socket, { type: 'error', message: error.message }).catch(() => {});
    context.socket.destroy();
    this.activeSockets.delete(context.transferId);
    this.emitProgress({
      transferId: context.transferId,
      deviceId: context.senderId,
      deviceName: context.senderName,
      direction: 'receive',
      state: 'error',
      bytes: context.bytes,
      total: context.total,
      filesDone: context.filesDone,
      filesTotal: context.files.length,
      error: error.message,
    });
  }

  private cleanupReceive(context: ReceiveContext): void {
    if (context.current) {
      try { context.current.stream.destroy(); } catch {}
      try { fs.rmSync(context.current.tempPath, { force: true }); } catch {}
      context.current = undefined;
    }
  }

  private getDownloadRoot(senderName: string): string {
    const config = this.getConfig();
    const base = config.downloadDir || path.join(app.getPath('downloads'), 'VibeKit Transfer');
    fs.mkdirSync(base, { recursive: true });
    const safeName = senderName.replace(/[^\w.-]+/g, '_').slice(0, 40) || 'device';
    return fs.mkdtempSync(path.join(base, `${safeName}-`));
  }

  private emitProgress(progress: LanProgress): void {
    const now = Date.now();
    const last = this.lastProgressAt.get(progress.transferId) ?? 0;
    if (progress.state === 'transferring' && now - last < 100) return;
    this.lastProgressAt.set(progress.transferId, now);
    this.eventRouter.emit('vibekit:lanProgress', progress);
    if (progress.state === 'error') this.eventRouter.emit('vibekit:lanError', progress);
    if (progress.state === 'done' || progress.state === 'error' || progress.state === 'cancelled') {
      this.lastProgressAt.delete(progress.transferId);
      this.eventRouter.emit('vibekit:lanComplete', progress);
    }
  }
}
