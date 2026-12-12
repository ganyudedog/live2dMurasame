import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadTool, createGrepTool, createFindTool, createLsTool, createEditTool, createWriteTool, createPowerShellTool } from '@earendil-works/pi-coding-agent';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { PiFileAccess } from '../PiFileAccess.js';
import { readPiFile } from './registerFileRead.js';
import { parseJsonSchemaArgs } from '../../service/jsonSchemaArgs.js';
import type { CliService } from '../../service/CliService.js';
import { WINDOWS_SHELL_COMMANDS, type ShellAccess } from '../windowsShellPolicy.js';
import { runWindowsShell } from '../windowsShell.js';

export function registerPiTools(cli: CliService, access: () => ShellAccess): void {
  const guard = new PiFileAccess(access);
  const readFile = (file: string) => fs.readFile(guard.check(file));
  const writeFile = async (file: string, content: string) => { await fs.writeFile(guard.check(file), content, 'utf8'); };
  const factories = {
    read: (cwd: string) => createReadTool(cwd, { operations: {
      readFile: file => readPiFile(guard.check(file)),
      access: async file => { await fs.access(guard.check(file)); },
    } }),
    grep: (cwd: string) => ({
      ...createGrepTool(cwd),
      execute: async (_id: string, args: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number }, signal?: AbortSignal) => {
        const root = guard.check(args.path ?? cwd);
        const base = (await fs.stat(root)).isDirectory() ? root : path.dirname(root);
        const limit = Math.max(1, Math.min(10000, Math.floor(args.limit ?? 100)));
        const selected = [...guard.files(root)].filter(file => !args.glob || path.matchesGlob(
          args.glob.includes('/') ? path.relative(base, file).replaceAll('\\', '/') : path.basename(file), args.glob));
        const lines: string[] = [];
        let matches = 0;
        let bytes = 0;
        while (selected.length && matches < limit && bytes < 50000) {
          const batch: string[] = [];
          let size = 0;
          while (selected.length && size + selected[0].length < 24000) {
            const file = guard.check(selected.shift()!); batch.push(file); size += file.length + 3;
          }
          if (!batch.length) throw new Error('查询路径超出命令行长度限制');
          const flags = ['--no-config', '--json', '--line-number', '--color=never', '--hidden',
            ...(args.ignoreCase ? ['--ignore-case'] : []), ...(args.literal ? ['--fixed-strings'] : []),
            ...(args.context ? ['--context', String(Math.max(0, Math.floor(args.context)))] : []),
            '--', args.pattern, ...batch];
          let output: string;
          try { output = (await promisify(execFile)('rg', flags, { windowsHide: true, signal, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' })).stdout; }
          catch (error) {
            if ((error as { code?: number }).code === 1) continue;
            throw error;
          }
          for (const line of output.split('\n').filter(Boolean)) {
            const event = JSON.parse(line);
            if (event.type !== 'match' && event.type !== 'context') continue;
            const file = guard.check(event.data.path.text ?? Buffer.from(event.data.path.bytes, 'base64').toString());
            const text = (event.data.lines.text ?? Buffer.from(event.data.lines.bytes, 'base64').toString()).trimEnd();
            const value = `${path.relative(base, file)}:${event.data.line_number}: ${text}`;
            bytes += Buffer.byteLength(value);
            if (bytes > 50000) break;
            lines.push(value);
            if (event.type === 'match' && ++matches >= limit) break;
          }
        }
        return { content: [{ type: 'text' as const, text: lines.join('\n') || 'No matches found' }], details: { matchLimitReached: matches >= limit, truncated: bytes >= 50000 } };
      },
    }),
    find: (cwd: string) => createFindTool(cwd, { operations: {
      exists: file => fs.access(guard.check(file)).then(() => true, () => false),
      glob: async (pattern, cwd, options) => {
        if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) throw new Error('find pattern 必须位于查询目录内');
        const found: string[] = [];
        for (const file of guard.files(cwd)) {
          const relative = path.relative(cwd, file).replaceAll('\\', '/');
          if (!path.matchesGlob(relative, pattern)) continue;
          if (options.ignore.some(ignored => path.matchesGlob(relative, ignored))) continue;
          found.push(relative);
          if (found.length >= options.limit) break;
        }
        return found;
      },
    } }),
    ls: (cwd: string) => createLsTool(cwd, { operations: {
      exists: file => fs.access(guard.check(file)).then(() => true, () => false),
      stat: file => fs.stat(guard.check(file)),
      readdir: async file => {
        const directory = guard.check(file);
        return (await fs.readdir(directory)).filter(name => { try { guard.check(path.join(directory, name)); return true; } catch { return false; } });
      },
    } }),
    edit: (cwd: string) => createEditTool(cwd, { operations: { readFile, writeFile, access: async file => { await fs.access(guard.check(file)); } } }),
    write: (cwd: string) => createWriteTool(cwd, { operations: { writeFile, mkdir: async dir => { await fs.mkdir(guard.check(dir), { recursive: true }); } } }),
    powershell: (cwd: string) => createPowerShellTool(cwd, { exposeSessionEnvironment: false, operations: {
      exec: async (command, directory, options) => {
        guard.check(directory);
        options.signal?.throwIfAborted();
        const result = await runWindowsShell(command, { ...access(), strictPaths: true, cwd: directory });
        const output = result.stdout + result.stderr;
        const lines = output.split('\n');
        // Bound both dimensions before Pi's accumulator so it never spills into an external temp directory.
        options.onData(Buffer.from(lines.length > 1000 ? lines.slice(-1000).join('\n') + '\n[输出已截断]' : output));
        return { exitCode: result.exitCode };
      },
    } }),
  };
  for (const [name, factory] of Object.entries(factories)) {
    const tool = factory(process.cwd()) as AgentTool;
    cli.register(`pi.${name}`, {
      audience: ['read', 'grep', 'find', 'ls'].includes(name) ? 'all' : 'skill',
      omitFromEpisode: true,
      skill: 'files', description: tool.description.replace(' (respects .gitignore)', '').replace('Respects .gitignore. ', '') + ' All paths are restricted to configured shellReadRoots and exclude application userData.'
        + (name === 'read' ? ' DOCX, PPT, PPTX, XLS, XLSX and text PDFs up to 20 MiB are converted to Markdown before line selection.' : '')
        + (name === 'powershell' ? ` This host allows these PowerShell cmdlets: ${WINDOWS_SHELL_COMMANDS.join(', ')}. Output is bounded in memory.` : ''), parameters: tool.parameters as Record<string, unknown>,
      schema: { parse: input => parseJsonSchemaArgs(tool.parameters as Record<string, unknown>, input) },
      executionMode: name === 'edit' || name === 'write' ? 'sequential' : undefined,
      execute: async (args, _context, id) => {
        const cwd = guard.check(access().roots[0] ?? '');
        const active = factory(cwd) as AgentTool;
        const result = await active.execute(id, args);
        if (result.isError) throw new Error(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'));
        return result;
      },
    });
  }
}
