/** Lightweight update-check payload derived from the GitHub Releases API. */
export interface UpdateInfo {
  version: string;
  tag: string;
  notes: string;
  releaseUrl: string;
  downloadUrl: string;
  publishedAt: string;
}

export interface UpdateState {
  currentVersion: string;
  enabled: boolean;
  checking: boolean;
  lastCheckAt: number | null;
  latest: UpdateInfo | null;
  available: boolean;
  /** Last failure reason. Intentionally not surfaced as an error dialog. */
  error: string | null;
}
