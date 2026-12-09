import * as fs from 'fs';
import * as path from 'path';
import type {
  CreateDirectoriesResult,
  DirectoryEntryInfo,
  DirectoryTreeOptions,
  DirectoryTreeNode,
  MovePathResult,
  RenamePathResult,
} from '@shared/types/fileTools';

const MAX_TREE_ENTRIES = 3000;

export function isPathInside(parent: string, child: string): boolean {
  const parentResolved = path.resolve(parent);
  const childResolved = path.resolve(child);
  const relative = path.relative(parentResolved, childResolved);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function assertAbsolutePath(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('路径不能为空');
  const resolved = path.resolve(value.trim());
  if (!path.isAbsolute(resolved)) throw new Error('必须使用绝对路径');
  return resolved;
}

/** Normalize a relative folder path and reject traversal/absolute segments. */
export function normalizeRelativePath(value: string): string {
  if (typeof value !== 'string') throw new Error('相对路径格式错误');
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!normalized) throw new Error('相对路径不能为空');
  if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`不允许绝对路径: ${value}`);
  }
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length || segments.some((segment) => segment === '..')) {
    throw new Error(`路径不能包含 ..: ${value}`);
  }
  return segments.map((segment) => sanitizeName(segment)).join(path.sep);
}

export function sanitizeName(value: string): string {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') throw new Error('名称无效');
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
  return reserved.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function splitExtension(fileName: string): { base: string; ext: string } {
  const ext = path.extname(fileName);
  return { base: ext ? fileName.slice(0, -ext.length) : fileName, ext };
}

/** Return a non-existing path by appending " (n)" before the extension. */
export function uniquePath(candidate: string): string {
  if (!fs.existsSync(candidate)) return candidate;
  const dir = path.dirname(candidate);
  const { base, ext } = splitExtension(path.basename(candidate));
  for (let index = 1; index < 10000; index += 1) {
    const next = path.join(dir, `${base} (${index})${ext}`);
    if (!fs.existsSync(next)) return next;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

export function createDirectories(base: string, relativePaths: string[]): CreateDirectoriesResult {
  const root = assertAbsolutePath(base);
  const result: CreateDirectoriesResult = { base: root, created: [], existing: [], errors: [] };
  const createdSet = new Set<string>();
  const existingSet = new Set<string>();
  const addCreated = (value: string) => {
    if (!createdSet.has(value)) {
      createdSet.add(value);
      result.created.push(value);
    }
  };
  const addExisting = (value: string) => {
    if (!existingSet.has(value)) {
      existingSet.add(value);
      result.existing.push(value);
    }
  };
  const unique = Array.from(new Set(
    relativePaths
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean),
  ));

  if (!fs.existsSync(root)) {
    try {
      fs.mkdirSync(root, { recursive: true });
      addCreated(root);
    } catch (err) {
      result.errors.push({ path: root, error: String(err) });
      return result;
    }
  } else {
    if (!fs.statSync(root).isDirectory()) {
      result.errors.push({ path: root, error: '基础路径不是文件夹' });
      return result;
    }
    addExisting(root);
  }

  for (const relative of unique) {
    let normalized: string;
    try {
      normalized = normalizeRelativePath(relative);
    } catch (err) {
      result.errors.push({ path: relative, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const target = path.join(root, normalized);
    if (!isPathInside(root, target)) {
      result.errors.push({ path: relative, error: '路径越界' });
      continue;
    }
    const segments = normalized.split(path.sep).filter(Boolean);
    let current = root;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        if (fs.existsSync(current)) {
          if (!fs.statSync(current).isDirectory()) {
            result.errors.push({ path: current, error: '同名文件已存在' });
            break;
          }
          addExisting(current);
        } else {
          fs.mkdirSync(current);
          addCreated(current);
        }
      } catch (err) {
        result.errors.push({ path: current, error: String(err) });
        break;
      }
    }
  }

  return result;
}

export function listDirectory(dirPath: string): DirectoryEntryInfo[] {
  const root = assertAbsolutePath(dirPath);
  const entries = fs.readdirSync(root, { withFileTypes: true });
  return entries
    .filter((entry) => !entry.isSymbolicLink())
    .map((entry) => {
      const fullPath = path.join(root, entry.name);
      let size = 0;
      let mtime = 0;
      try {
        const stat = fs.statSync(fullPath);
        size = stat.size;
        mtime = stat.mtimeMs;
      } catch {
        // Keep metadata best-effort for inaccessible entries.
      }
      return {
        name: entry.name,
        path: fullPath,
        isDirectory: entry.isDirectory(),
        size,
        mtime,
      };
    })
    .sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
      return left.name.localeCompare(right.name, 'zh-CN');
    });
}

export function readDirectoryTree(rootPath: string, options?: DirectoryTreeOptions): DirectoryTreeNode {
  const root = assertAbsolutePath(rootPath);
  const maxDepth = Math.max(0, Math.min(options?.depth ?? 3, 8));
  const maxEntries = Math.max(1, Math.min(options?.maxEntries ?? 1200, MAX_TREE_ENTRIES));
  const includeFiles = options?.includeFiles === true;
  let visited = 0;

  const walk = (currentPath: string, depth: number): DirectoryTreeNode => {
    const name = path.basename(currentPath) || currentPath;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(currentPath);
    } catch {
      stat = null as unknown as fs.Stats;
    }

    const node: DirectoryTreeNode = {
      name,
      path: currentPath,
      isDirectory: stat ? stat.isDirectory() : true,
      size: stat?.isFile() ? stat.size : 0,
      mtime: stat ? stat.mtimeMs : 0,
      children: [],
      fileCount: 0,
      directoryCount: 0,
    };

    if (!node.isDirectory || depth >= maxDepth || visited >= maxEntries) return node;

    let entries: DirectoryEntryInfo[];
    try {
      entries = listDirectory(currentPath);
    } catch {
      return node;
    }
    entries.sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
      return left.name.localeCompare(right.name, 'zh-CN');
    });

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      if (!entry.isDirectory && !includeFiles) {
        node.fileCount += 1;
        node.size += entry.size;
        continue;
      }
      visited += 1;
      const child = walk(entry.path, depth + 1);
      node.children?.push(child);
      if (child.isDirectory) {
        node.directoryCount += 1 + child.directoryCount;
        node.fileCount += child.fileCount;
        node.size += child.size;
      } else {
        node.fileCount += 1;
        node.size += child.size;
      }
    }
    return node;
  };

  return walk(root, 0);
}

function copyRecursive(source: string, destination: string): void {
  const stat = fs.lstatSync(source);
  if (stat.isDirectory()) {
    fs.cpSync(source, destination, { recursive: true, force: false, errorOnExist: true });
  } else {
    fs.copyFileSync(source, destination);
  }
}

export function movePath(sourcePath: string, destinationPath: string): MovePathResult {
  let source = '';
  let destination = '';
  try {
    source = assertAbsolutePath(sourcePath);
    if (!fs.existsSync(source)) throw new Error('源路径不存在');
    let requested = assertAbsolutePath(destinationPath);
    if (fs.existsSync(requested) && fs.statSync(requested).isDirectory()) {
      requested = path.join(requested, path.basename(source));
    }
    if (path.resolve(requested) === path.resolve(source)) {
      return { success: true, source, destination: source };
    }
    destination = uniquePath(requested);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (isPathInside(source, destination)) throw new Error('不能把文件夹移动到自身内部');
    try {
      fs.renameSync(source, destination);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EXDEV') throw err;
      copyRecursive(source, destination);
      fs.rmSync(source, { recursive: true, force: true });
    }
    return { success: true, source, destination };
  } catch (err) {
    return {
      success: false,
      source,
      destination,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function renamePath(filePath: string, newName: string): RenamePathResult {
  let source = '';
  try {
    source = assertAbsolutePath(filePath);
    if (!fs.existsSync(source)) throw new Error('路径不存在');
    if (typeof newName !== 'string' || !newName.trim()) throw new Error('新名称不能为空');
    if (/[\\/]/.test(newName)) throw new Error('新名称不能包含路径分隔符');
    const safeName = sanitizeName(newName);
    const requested = path.join(path.dirname(source), safeName);
    if (path.resolve(requested) === path.resolve(source)) {
      return { success: true, path: source };
    }
    const destination = uniquePath(requested);
    fs.renameSync(source, destination);
    return { success: true, path: destination };
  } catch (err) {
    return {
      success: false,
      path: source,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
