export interface LanConfig {
  enabled: boolean;
  deviceId: string;
  deviceName: string;
  discoveryPort: number;
  transferPort: number;
  /** HTTP port for the phone page (QR code). */
  webPort: number;
  downloadDir: string | null;
  trustedDevices: string[];
}

export interface LanPhoneFile {
  name: string;
  size: number;
}

export interface LanPhoneInfo {
  /** Page URL including the one-time token, null when the server is not running. */
  url: string | null;
  qrDataUrl: string | null;
  /** e.g. "WLAN · 192.168.1.8" for display under the QR code. */
  networkName?: string;
  /** Files the desktop has selected for the phone to download. */
  files: LanPhoneFile[];
  error?: string;
}

export interface LanDevice {
  id: string;
  name: string;
  address: string;
  port: number;
  lastSeen: number;
}

export interface LanPath {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

export type LanTransferState = 'offering' | 'transferring' | 'done' | 'cancelled' | 'error';

export interface LanProgress {
  transferId: string;
  deviceId: string;
  deviceName: string;
  direction: 'send' | 'receive';
  state: LanTransferState;
  bytes: number;
  total: number;
  filesDone: number;
  filesTotal: number;
  currentFile?: string;
  error?: string;
}
