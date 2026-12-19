import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { FileResult } from '../../../shared/ai/turnFiles.js';
import { normalizeShellReadRoots } from '../../dao/globalConfig.js';
import { PiFileAccess } from '../../modules/cli/infrastructure/PiFileAccess.js';
import { runFileWorker } from '../../modules/cli/infrastructure/runFileWorker.js';
import type { ShellAccess } from '../../modules/cli/infrastructure/windowsShellPolicy.js';

export const uploadRoot = path.join(os.tmpdir(), 'live2d-murasame-attachments');
const limit = 20 * 1024 * 1024;
const plain = new Set(['.md', '.txt', '.csv']);
const office = new Set(['.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.pdf']);

const fileSchema = z.union([
  z.object({ path: z.string() }).strict(),
  z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }).strict(),
]);
const scopeSchema = z.object({
  source: z.string().min(1).max(120),
  isOwner: z.boolean().optional(),
}).strict();
const payloadSchema = z.object({
  file: fileSchema,
  scope: scopeSchema,
}).strict();

const failure = (error: FileResult['error']): FileResult => ({ error, text: '', truncated: false });

const existingDirectories = (paths: string[]): string[] => {
  const next: string[] = [];
  for (const raw of paths) {
    try {
      const directory = fs.realpathSync(raw);
      if (fs.statSync(directory).isDirectory()) next.push(directory);
    } catch { /* 目录已不存在时不再授予读取。 */ }
  }
  return next;
};

const shellReadRootsOf = (settings: unknown): unknown =>
  settings && typeof settings === 'object' ? (settings as { shellReadRoots?: unknown }).shellReadRoots : undefined;

export function createShellAccess(environment: { readonly root: { readonly settings?: unknown } }, protectedRoot: string): () => ShellAccess {
  return () => {
    const roots = existingDirectories(normalizeShellReadRoots(shellReadRootsOf(environment.root.settings)));
    const denied = new Set([path.resolve(protectedRoot), ...existingDirectories([protectedRoot])]);
    for (const temp of [uploadRoot, ...existingDirectories([uploadRoot])]) {
      if (roots.some(root => {
        const inside = path.relative(temp, root);
        if (!path.isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${path.sep}`)) return true;
        const relative = path.relative(root, temp);
        return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
      })) denied.add(temp);
    }
    return { roots, denied: [...denied] };
  };
}

async function ensureRoot(root: string) {
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const info = await fsp.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Invalid upload directory');
}

export async function collectUploads(root = uploadRoot) {
  await ensureRoot(root);
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^turn-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    if ((await fsp.stat(directory)).mtimeMs > Date.now() - 86400000) continue;
    for (const file of await fsp.readdir(directory, { withFileTypes: true })) {
      if (file.isFile() && /^[a-f0-9]{64}\.[a-z0-9]+$/i.test(file.name)) await fsp.unlink(path.join(directory, file.name));
    }
    if (!(await fsp.readdir(directory)).length) await fsp.rmdir(directory);
  }
}

export interface TurnFileReaderOptions {
  access: () => ShellAccess;
  isGranted?: (source: string) => boolean;
  root?: string;
}

/** Host-side attachment reader for SystemAPI IPC (never exposed as an LLM tool). */
export function createTurnFileReader({ access, isGranted, root = uploadRoot }: TurnFileReaderOptions) {
  const guard = new PiFileAccess(access);
  void collectUploads(root).catch(() => console.warn('files.cleanup.failed'));

  return async (raw: unknown, signal?: AbortSignal): Promise<FileResult> => {
    const { file: input, scope } = payloadSchema.parse(raw);
    const ext = path.extname('path' in input ? input.path : input.name).toLowerCase();
    if (!plain.has(ext) && !office.has(ext)) return failure('unsupported');
    if ('path' in input) {
      const allowed = scope.source === 'local' || (scope.isOwner === true && Boolean(isGranted?.(scope.source)));
      if (!allowed) return failure('denied');
      let target: string;
      try { target = guard.check(input.path); } catch { return failure('denied'); }
      try { return await runFileWorker<FileResult>({ mode: 'document', file: target, policy: access() }, signal); } catch { return failure('io'); }
    }
    if (input.bytes.byteLength > limit) return failure('tooLarge');
    try {
      await ensureRoot(root);
      const directory = await fsp.mkdtemp(path.join(root, 'turn-'));
      const file = path.join(directory, createHash('sha256').update(input.bytes).digest('hex') + ext);
      try {
        await fsp.writeFile(file, input.bytes, { flag: 'wx', mode: 0o600 });
        return await runFileWorker<FileResult>({ mode: 'document', file }, signal);
      } finally {
        await fsp.rm(file, { force: true }).catch(() => {});
        await fsp.rmdir(directory).catch(() => {});
      }
    } catch { return failure('io'); }
  };
}
