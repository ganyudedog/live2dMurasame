import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { FileResult } from '../../../../../shared/ai/turnFiles.js';
import type { CliService } from '../../service/CliService.js';
import type { CommandContext } from '../../service/commandTypes.js';
import { PiFileAccess } from '../PiFileAccess.js';
import type { ShellAccess } from '../windowsShellPolicy.js';

export const uploadRoot = path.join(os.tmpdir(), 'live2d-murasame-attachments');
const limit = 20 * 1024 * 1024;
const plain = new Set(['.md', '.txt', '.csv']);
const office = new Set(['.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.pdf']);
const local = z.object({ path: z.string() }).strict();
const schema = z.union([local, z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }).strict()]);
const failure = (error: FileResult['error']): FileResult => ({ error, text: '', truncated: false });

async function ensureRoot(root: string) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Invalid upload directory');
}

export async function collectUploads(root: string) {
  await ensureRoot(root);
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^turn-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    if ((await fs.stat(directory)).mtimeMs > Date.now() - 86400000) continue;
    for (const file of await fs.readdir(directory, { withFileTypes: true })) {
      if (file.isFile() && /^[a-f0-9]{64}\.[a-z0-9]+$/i.test(file.name)) await fs.unlink(path.join(directory, file.name));
    }
    if (!(await fs.readdir(directory)).length) await fs.rmdir(directory);
  }
}

export async function readPiFile(file: string): Promise<Buffer> {
  const ext = path.extname(file).toLowerCase();
  if (!office.has(ext)) return fs.readFile(file);
  // Pi paginates the converted text using its own offset and limit.
  const result = await extract(file, ext, Infinity);
  if (result.error) throw new Error('Document read failed: ' + result.error);
  return Buffer.from(result.text);
}

async function extract(file: string, ext: string, maxChars = 24000): Promise<FileResult> {
  const stat = await fs.stat(file);
  if (!stat.isFile()) return failure('io');
  if (stat.size > limit) return failure('tooLarge');
  if (!stat.size) return failure('empty');
  let text: string;
  try {
    text = plain.has(ext) ? await fs.readFile(file, 'utf8') : await (await import('@firecrawl/anydoc')).toMarkdown(file);
  } catch (error) {
    return failure((error as NodeJS.ErrnoException).code === 'needsOcr' ? 'needsOcr' : 'conversion');
  }
  if (!text.trim()) return failure('empty');
  const prefix = text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '');
  return { text: prefix, truncated: prefix.length < text.length };
}

export function registerFileRead(cli: CliService, access: () => ShellAccess, root = uploadRoot) {
  const guard = new PiFileAccess(access);
  void collectUploads(root).catch(() => console.warn('files.cleanup.failed'));
  cli.register('files.read', {
    audience: 'all', skill: 'files', omitFromEpisode: true,
    description: '直接读取允许目录里的 Office、文字 PDF、Markdown、CSV 或文本文件。只按正文回答，读取失败说明原因。',
    schema, parameters: z.toJSONSchema(local),
    execute: async (input: z.infer<typeof schema>, context: CommandContext): Promise<FileResult> => {
      const ext = path.extname('path' in input ? input.path : input.name).toLowerCase();
      if (!plain.has(ext) && !office.has(ext)) return failure('unsupported');
      if ('path' in input) {
        if (!cli.canReadFiles(context)) return failure('denied');
        let file: string;
        try { file = guard.check(input.path); } catch { return failure('denied'); }
        try { return await extract(file, ext); } catch { return failure('io'); }
      }
      if (input.bytes.byteLength > limit) return failure('tooLarge');
      try {
        await ensureRoot(root);
        const directory = await fs.mkdtemp(path.join(root, 'turn-'));
        const file = path.join(directory, createHash('sha256').update(input.bytes).digest('hex') + ext);
        const release = async () => {
          await fs.rm(file, { force: true });
          await fs.rmdir(directory);
        };
        let retain = false;
        try {
          await fs.writeFile(file, input.bytes, { flag: 'wx', mode: 0o600 });
          const result = await extract(file, ext);
          if (!result.error && context.onClose) {
            context.onClose(release);
            retain = true;
          }
          return result;
        } finally { if (!retain) await release(); }
      } catch { return failure('io'); }
    },
  });
}
