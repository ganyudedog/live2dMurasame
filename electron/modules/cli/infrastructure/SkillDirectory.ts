import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { z } from 'zod';

export const skillName = z.string().regex(/^[\p{L}\p{N}_-]{1,80}$/u).refine(value => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value));

export function readSource(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('工作流必须是 1 MiB 以内的独立文件');
  return fs.readFileSync(file, 'utf8');
}

export function parseFrontMatter(source: string) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
  if (!match) throw Error('需要 YAML 前言和 Markdown 正文');
  const header = parse(match[1], { maxAliasCount: 0 });
  if (!header || typeof header !== 'object' || 'body' in header) throw Error('无效的 SKILL.md 前言');
  return { ...header, body: match[2] };
}

export function isFlow(source: string) {
  try { return Object.hasOwn(parseFrontMatter(source), 'mount'); }
  catch { return false; } // Plain workflow drafts have no front matter yet.
}

export class SkillDirectory {
  private readonly root: string;
  private readonly onChange?: () => void;
  constructor(userData: string, onChange?: () => void) {
    this.onChange = onChange;
    this.root = path.join(userData, 'skills');
  }

  private directory(key: string) {
    const directory = path.join(this.root, skillName.parse(key));
    for (const target of [this.root, directory]) {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw Error('无效的工作流目录');
    }
    return directory;
  }

  source(key: string) {
    return readSource(path.join(this.directory(key), 'SKILL.md'));
  }

  keys() {
    if (!fs.lstatSync(this.root, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs.readdirSync(this.root).filter(key => skillName.safeParse(key).success &&
      fs.lstatSync(path.join(this.root, key), { throwIfNoEntry: false })?.isDirectory() &&
      fs.lstatSync(path.join(this.root, key, 'SKILL.md'), { throwIfNoEntry: false })?.isFile());
  }

  write(key: string, source: string, replace: boolean) {
    if (!skillName.safeParse(key).success) throw Error('名称限 1 到 80 个文字、数字、下划线或短横线，请避开系统保留名');
    const directory = this.directory(key);
    const file = path.join(directory, 'SKILL.md');
    const exists = fs.lstatSync(file, { throwIfNoEntry: false });
    if (fs.existsSync(directory) && path.basename(fs.realpathSync(directory)) !== key) {
      throw Error('工作流名称大小写不匹配');
    }
    if (replace) {
      if (!exists?.isFile() || exists.nlink !== 1) throw Error('工作流不存在或文件无效');
      if (isFlow(this.source(key)) !== isFlow(source)) throw Error('不能覆盖其他类型的 SKILL.md');
    } else if (exists || this.keys().some(other => other.toLowerCase() === key.toLowerCase())) throw Error('工作流已存在，请更换名称');
    if (Buffer.byteLength(source) > 1024 * 1024) throw Error('工作流过大');
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(directory, randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temporary, source, { flag: 'wx', flush: true });
      fs.renameSync(temporary, file);
      this.onChange?.();
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  delete(key: string, kind: 'workflow' | 'flow') {
    if (isFlow(this.source(key)) !== (kind === 'flow')) throw Error('SKILL.md 类型不匹配');
    const directory = this.directory(key);
    if (path.basename(fs.realpathSync(directory)) !== key) throw Error('工作流名称大小写不匹配');
    fs.unlinkSync(path.join(directory, 'SKILL.md'));
    if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
    this.onChange?.();
    return { deleted: key };
  }

  save<T extends { name: string; body: string }>({ body, ...metadata }: T, replace: boolean) {
    this.write(metadata.name, '---\n' + stringify(metadata) + '---\n' + body + '\n', replace);
    return metadata;
  }
}
