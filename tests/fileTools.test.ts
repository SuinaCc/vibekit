import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDirectories,
  listDirectory,
  movePath,
  normalizeRelativePath,
  readDirectoryTree,
  renamePath,
} from '../src/main/services/file/fileOps';
import {
  buildOrganizerFileName,
  findOrganizerRule,
  normalizeOrganizerSettings,
} from '../src/shared/utils/organizerRules';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibekit-files-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('目录脚手架文件操作', () => {
  it('创建多层目录并区分新建/已存在', () => {
    const root = makeTempDir();
    const base = path.join(root, 'project');
    fs.mkdirSync(path.join(base, 'src'), { recursive: true });

    const result = createDirectories(base, ['src/components', 'src/pages', 'docs/api']);

    expect(result.errors).toEqual([]);
    expect(fs.existsSync(path.join(base, 'src/components'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'docs/api'))).toBe(true);
    expect(result.existing).toContain(base);
    expect(result.created.some((item) => item.endsWith('components'))).toBe(true);
  });

  it('拒绝路径穿越和绝对路径', () => {
    expect(() => normalizeRelativePath('../escape')).toThrow();
    expect(() => normalizeRelativePath('C:\\Windows')).toThrow();
    expect(normalizeRelativePath('src\\components')).toContain('components');
  });

  it('清洗目录名中的非法字符', () => {
    const root = makeTempDir();
    const result = createDirectories(root, ['bad:name/ok']);
    expect(result.errors).toEqual([]);
    expect(fs.existsSync(path.join(root, 'bad_name/ok'))).toBe(true);
  });
});

describe('文件移动与重命名', () => {
  it('目标重名时自动追加序号，不覆盖原文件', () => {
    const root = makeTempDir();
    const source = path.join(root, 'a.txt');
    const target = path.join(root, 'out', 'a.txt');
    fs.writeFileSync(source, 'new');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'old');

    const moved = movePath(source, target);

    expect(moved.success).toBe(true);
    expect(moved.destination).not.toBe(target);
    expect(fs.readFileSync(target, 'utf-8')).toBe('old');
    expect(fs.readFileSync(moved.destination, 'utf-8')).toBe('new');
  });

  it('重命名不包含路径分隔符', () => {
    const root = makeTempDir();
    const source = path.join(root, 'a.txt');
    fs.writeFileSync(source, 'x');

    const bad = renamePath(source, '../b.txt');
    expect(bad.success).toBe(false);

    const ok = renamePath(source, 'b.txt');
    expect(ok.success).toBe(true);
    expect(fs.existsSync(path.join(root, 'b.txt'))).toBe(true);
  });
});

describe('目录读取与看板树', () => {
  it('目录优先排序并汇总文件数/大小', () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, 'folder'));
    fs.writeFileSync(path.join(root, 'folder', 'a.txt'), '1234');
    fs.writeFileSync(path.join(root, 'b.txt'), '12');

    const entries = listDirectory(root);
    expect(entries[0].isDirectory).toBe(true);
    expect(entries[0].name).toBe('folder');

    const tree = readDirectoryTree(root, { depth: 2, includeFiles: false });
    expect(tree.fileCount).toBe(2);
    expect(tree.size).toBe(6);
    expect(tree.children?.some((child) => child.name === 'folder')).toBe(true);
  });
});

describe('文件整理规则', () => {
  it('扩展名匹配第一条启用规则', () => {
    const rules = normalizeOrganizerSettings({
      groups: [{
        id: 'g',
        name: '下载',
        sources: ['C:\\Temp\\Downloads'],
        targetRoot: 'D:\\Sorted',
        rules: [
          { id: 'a', name: '图片', folder: '图片', extensions: ['JPG', '.png'], enabled: true },
          { id: 'b', name: '其他', folder: '其他', extensions: ['jpg'], enabled: true },
        ],
      }],
    }).groups[0].rules;
    expect(findOrganizerRule(rules, 'jpg')?.name).toBe('图片');
    expect(findOrganizerRule(rules, 'png')?.name).toBe('图片');
    expect(findOrganizerRule(rules, 'exe')).toBeNull();
  });

  it('日期前缀和模板重命名', () => {
    const date = new Date(2026, 11, 8, 9, 5, 6);
    expect(buildOrganizerFileName('report.pdf', '文档', { renameMode: 'date-prefix', renameTemplate: '' }, date))
      .toBe('2026-12-08_report.pdf');
    expect(buildOrganizerFileName('report.pdf', '文档', { renameMode: 'template', renameTemplate: '{date}-{category}-{name}.{ext}' }, date))
      .toBe('2026-12-08-文档-report.pdf');
  });

  it('v1 单文件夹配置迁移为分组，并保留归档设置', () => {
    const settings = normalizeOrganizerSettings({
      folders: [
        { id: 'f1', path: 'C:\\Temp\\A', enabled: true, archiveEnabled: true, archiveAfterDays: 7, archiveFolder: '_Archive' },
        { id: 'f2', path: 'C:\\Temp\\A', enabled: true, archiveEnabled: false, archiveAfterDays: 30, archiveFolder: '_Archive' },
      ],
    });
    expect(settings.groups).toHaveLength(2);
    expect(settings.groups[0].sources).toHaveLength(1);
    expect(settings.groups[0].targetRoot).toBe(path.resolve('C:\\Temp\\A'));
    expect(settings.groups[0].archive.afterDays).toBe(7);
    expect(settings.groups[0].archive.enabled).toBe(true);
    expect(settings.groups[0].rules.length).toBeGreaterThan(5);
  });

  it('支持多源文件夹、跨目录目标并去重源路径', () => {
    const settings = normalizeOrganizerSettings({
      groups: [{
        id: 'g1',
        name: '统一归档',
        enabled: true,
        sources: ['C:\\Temp\\A', 'c:\\temp\\a', 'D:\\Inbox'],
        targetRoot: 'E:\\Sorted',
      }],
    });
    const group = settings.groups[0];
    expect(group.sources).toHaveLength(2);
    expect(group.targetRoot).toBe(path.resolve('E:\\Sorted'));
    expect(group.rules.length).toBeGreaterThan(5);
    expect(group.archive.folder).toBe('_Archive');
  });

  it('丢弃没有源文件夹的分组', () => {
    const settings = normalizeOrganizerSettings({
      groups: [{ id: 'empty', name: '空分组', sources: [], targetRoot: 'D:\\Sorted' }],
    });
    expect(settings.groups).toEqual([]);
  });
});
