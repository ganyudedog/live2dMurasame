import { parentPort, workerData } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FileResult } from '../../../../shared/ai/turnFiles.js';
const { PiFileAccess }: typeof import('./PiFileAccess.js') = await import(
  new URL(import.meta.url.endsWith('.ts') ? './PiFileAccess.ts' : './PiFileAccess.js', import.meta.url).href
);
import type { ShellAccess } from './windowsShellPolicy.js';

export type FileWorkerRequest =
  | { mode: 'read'; file: string; policy: ShellAccess }
  | { mode: 'document'; file: string; policy?: ShellAccess }
  | { mode: 'list'; root: string; policy: ShellAccess }
  | {
  mode: 'find' | 'grep';
  policy: ShellAccess;
  root: string;
  pattern: string;
  limit?: number;
  ignore?: string[];
  glob?: string;
  literal?: boolean;
  ignoreCase?: boolean;
  context?: number;
}

const { state, request }: { state: Int32Array; request: FileWorkerRequest } = workerData;
const limit = 20 * 1024 * 1024;
const plain = new Set(['.md', '.txt', '.csv']);
const office = new Set(['.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.pdf']);
const failure = (error: FileResult['error']): FileResult => ({ error, text: '', truncated: false });

async function readPiFile(file: string): Promise<Buffer> {
  const ext = path.extname(file).toLowerCase();
  if (!office.has(ext)) return fs.promises.readFile(file);
  // Pi paginates the converted text using its own offset and limit.
  const result = await extract(file, ext, Infinity);
  if (result.error) throw new Error('Document read failed: ' + result.error);
  return Buffer.from(result.text);
}

async function extract(file: string, ext: string, maxChars = 24000): Promise<FileResult> {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) return failure('io');
  if (stat.size > limit) return failure('tooLarge');
  if (!stat.size) return failure('empty');
  let text: string;
  try {
    text = plain.has(ext) ? await fs.promises.readFile(file, 'utf8') : await (await import('@firecrawl/anydoc')).toMarkdown(file);
  } catch (error) {
    return failure((error as NodeJS.ErrnoException).code === 'needsOcr' ? 'needsOcr' : 'conversion');
  }
  if (!text.trim()) return failure('empty');
  const prefix = text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '');
  return { text: prefix, truncated: prefix.length < text.length };
}

async function execute(args: FileWorkerRequest) {
  if (args.mode === 'document') {
    const policy = args.policy;
    const file = policy ? new PiFileAccess(() => policy).check(args.file) : args.file;
    return extract(file, path.extname(file).toLowerCase());
  }
  const guard = new PiFileAccess(() => args.policy);
  if (args.mode === 'read') return readPiFile(guard.check(args.file));
  const root = guard.check(args.root);
  if (args.mode === 'list') {
    const entries = new Map<string, boolean>();
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      try { guard.check(path.join(root, entry.name)); } catch { continue; }
      entries.set(entry.name, entry.isDirectory());
    }
    return entries;
  }
  const base = fs.statSync(root).isDirectory() ? root : path.dirname(root);
  const relative = (file: string) => path.relative(base, file).replaceAll('\\', '/');
  const limit = Math.max(1, Math.min(10000, Math.floor(args.limit ?? 100)));
  const skipped = new Set(['node_modules', '.git', '.venv', 'venv', 'release', 'dist', 'dist-electron', '__pycache__']);
  const glob = args.mode === 'find' ? args.pattern : args.glob;
  const files = guard.files(root, file => {
    const name = relative(file);
    return (!glob || path.matchesGlob(args.mode === 'find' || glob.includes('/') ? name : path.basename(file), glob))
      && !args.ignore?.some(ignored => path.matchesGlob(name, ignored));
  }, name => !skipped.has(name) || !!glob?.split('/').includes(name));
  const lines: string[] = [];
  if (args.mode === 'find') {
    for (const file of files) {
      lines.push(relative(file));
      if (lines.length >= limit) break;
    }
    return lines;
  }
  const { rgPath } = await import('@vscode/ripgrep');
  let matches = 0;
  let bytes = 0;
  const flags = ['--no-config', '--json', '--line-number', '--color=never', '--hidden',
    ...(args.ignoreCase ? ['--ignore-case'] : []), ...(args.literal ? ['--fixed-strings'] : []),
    ...(args.context ? ['--context', String(Math.max(0, Math.floor(args.context)))] : []),
    '--', args.pattern];
  async function scan(batch: string[]) {
    const argv = [...flags, ...batch.map(file => guard.check(file))];
    // 0: traversing, 1: child owned by this worker, 2: cancelled by parent.
    if (Atomics.compareExchange(state, 0, 0, 1) !== 0) throw Error('检索已取消');
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(rgPath, argv, { encoding: 'utf8', windowsHide: true, timeout: 10000,
        maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        parentPort!.off('message', cancel);
        process.off('exit', cancel);
        if (error && error.code !== 1) reject(error);
        else resolve(stdout);
      });
      const cancel = () => { child.kill('SIGKILL'); };
      parentPort!.once('message', cancel);
      process.once('exit', cancel);
      if (Atomics.load(state, 0) === 2) cancel();
    });
    if (Atomics.compareExchange(state, 0, 1, 0) !== 1) throw Error('检索已取消');
    for (const line of output.split('\n').filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type !== 'match' && event.type !== 'context') continue;
      const file = guard.check(event.data.path.text ?? Buffer.from(event.data.path.bytes, 'base64').toString());
      const text = (event.data.lines.text ?? Buffer.from(event.data.lines.bytes, 'base64').toString()).trimEnd();
      const value = relative(file) + ':' + event.data.line_number + ': ' + text;
      bytes += Buffer.byteLength(value);
      if (bytes > 50000) return;
      lines.push(value);
      if (event.type === 'match' && ++matches >= limit) return;
    }
  }
  let batch: string[] = [];
  let size = 0;
  for (const file of files) {
    if (size + file.length >= 24000 && batch.length) {
      await scan(batch);
      if (matches >= limit || bytes >= 50000) break;
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += file.length + 3;
  }
  if (batch.length && matches < limit && bytes < 50000) await scan(batch);
  return { content: [{ type: 'text', text: lines.join('\n') || 'No matches found' }],
    details: { matchLimitReached: matches >= limit, truncated: bytes >= 50000 } };
}

parentPort!.postMessage(await execute(request));
