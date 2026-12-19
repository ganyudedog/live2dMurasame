import fs from 'node:fs';
import path from 'node:path';
import type { ShellAccess } from './windowsShellPolicy.js';

/** The main process checks both lexical paths and existing ancestors before every file operation. */
export class PiFileAccess {
  private readonly access: () => ShellAccess;
  constructor(access: () => ShellAccess) { this.access = access; }

  check(input: string): string {
    const policy = this.access();
    const base = policy.roots[0];
    if (!base) throw new Error('请先配置 shellReadRoots');
    if (!input || input.includes('\0') || (process.platform === 'win32'
      && (/^(?:\\\\|\/\/)|:[^\\/]/.test(input) || input.slice(2).includes(':')))) throw new Error('不支持的文件路径');
    if (process.platform === 'win32' && input.split(/[\\/]/).some(part =>
      part !== '.' && part !== '..' && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) throw new Error('不支持的 Windows 文件名');
    const target = path.resolve(base, input);
    const under = (file: string, root: string) => {
      const relative = path.relative(path.resolve(root), file);
      return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
    };
    if (!policy.roots.some(root => under(target, root)) || policy.denied.some(root => under(target, root))) {
      throw new Error('路径超出 shellReadRoots 或位于用户数据目录');
    }
    for (let current = target; ; current = path.dirname(current)) {
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) throw new Error('不允许链接或多硬链接文件');
        const actual = fs.realpathSync(current);
        if (policy.denied.some(root => under(actual, root))) throw new Error('路径解析进入用户数据目录');
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      if (path.dirname(current) === current) break;
    }
    return target;
  }

  /** Enumerate only accessible entries, never descend into protected or linked directories. */
  *files(input: string, include: (file: string) => boolean, descend: (name: string) => boolean): Generator<string> {
    const target = this.check(input);
    if (!fs.statSync(target).isDirectory()) { if (include(target)) yield target; return; }
    const pending = [target];
    while (pending.length) {
      const directory = pending.pop()!;
      this.check(directory);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() ? !descend(entry.name) : !entry.isFile() || !include(file)) continue;
        try { this.check(file); } catch { continue; }
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile()) yield file;
      }
    }
  }
}
