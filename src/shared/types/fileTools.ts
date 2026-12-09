/** Generic filesystem results returned through the plugin bridge. */
export interface DirectoryEntryInfo {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtime: number;
}

export interface DirectoryTreeNode extends DirectoryEntryInfo {
  children?: DirectoryTreeNode[];
  fileCount: number;
  directoryCount: number;
}

export interface DirectoryTreeOptions {
  /** Maximum folder depth, default 3. */
  depth?: number;
  /** Hard node limit, default 1200. */
  maxEntries?: number;
  /** Include files in the tree, default false. */
  includeFiles?: boolean;
}

export interface CreateDirectoriesResult {
  base: string;
  created: string[];
  existing: string[];
  errors: Array<{ path: string; error: string }>;
}

export interface MovePathResult {
  success: boolean;
  source: string;
  destination: string;
  error?: string;
}

export interface RenamePathResult {
  success: boolean;
  path: string;
  error?: string;
}

/** Folder organizer rule and state model. */
export type OrganizerRenameMode = 'keep' | 'date-prefix' | 'template';

export interface OrganizerRule {
  id: string;
  name: string;
  /** Destination subfolder relative to the group target root. */
  folder: string;
  /** Lower-case extensions without a leading dot. */
  extensions: string[];
  enabled: boolean;
}

export interface OrganizerArchive {
  enabled: boolean;
  /** Move files older than this many days into folder/YYYY-MM. */
  afterDays: number;
  /** Archive root relative to the group target root. */
  folder: string;
}

export interface OrganizerGroup {
  id: string;
  name: string;
  enabled: boolean;
  /** Source folders scanned at their root level. */
  sources: string[];
  /** Absolute destination root for every source in this group. */
  targetRoot: string;
  rules: OrganizerRule[];
  archive: OrganizerArchive;
}

export interface OrganizerSettings {
  watching: boolean;
  groups: OrganizerGroup[];
  renameMode: OrganizerRenameMode;
  renameTemplate: string;
  /** Move extensions that match no rule into unknownFolder. */
  includeUnknown: boolean;
  unknownFolder: string;
}

export interface OrganizerCategorySummary {
  name: string;
  count: number;
  size: number;
}

export interface OrganizerSourceState {
  path: string;
  exists: boolean;
  watching: boolean;
  fileCount: number;
  totalSize: number;
  categories: OrganizerCategorySummary[];
  lastScanAt: number | null;
  lastError?: string;
}

export interface OrganizerGroupState {
  id: string;
  name: string;
  enabled: boolean;
  sources: OrganizerSourceState[];
  targetRoot: string;
  targetExists: boolean;
  fileCount: number;
  totalSize: number;
  categories: OrganizerCategorySummary[];
  lastScanAt: number | null;
  lastError?: string;
}

export interface OrganizerActivity {
  id: string;
  at: number;
  type: 'moved' | 'archived' | 'error';
  file: string;
  target?: string;
  rule?: string;
  size: number;
  message?: string;
  groupId?: string;
  groupName?: string;
}

export interface OrganizerState {
  settings: OrganizerSettings;
  groups: OrganizerGroupState[];
  recent: OrganizerActivity[];
  watching: boolean;
  pending: boolean;
  lastRunAt: number | null;
}

export interface OrganizerPreviewAction {
  groupId: string;
  groupName: string;
  /** Source root that contained this file. */
  sourceRoot: string;
  file: string;
  target: string;
  rule: string;
  reason: 'classify' | 'archive';
  size: number;
}

export interface OrganizerPreview {
  actions: OrganizerPreviewAction[];
  scanned: number;
  skipped: number;
  errors: string[];
}

export interface OrganizerRunResult extends OrganizerPreview {
  moved: number;
  archived: number;
}
