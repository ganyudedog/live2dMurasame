import fs from 'node:fs/promises';
import path from 'node:path';
import { runFileWorker } from '../runFileWorker.js';
import { createReadTool, createGrepTool, createFindTool, createLsTool, createEditTool, createWriteTool, createPowerShellTool } from '@earendil-works/pi-coding-agent';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { PiFileAccess } from '../PiFileAccess.js';
import { parseJsonSchemaArgs } from '../../service/jsonSchemaArgs.js';
import type { CliService } from '../../service/CliService.js';
import { WINDOWS_SHELL_COMMANDS, type ShellAccess } from '../windowsShellPolicy.js';
import { runWindowsShell } from '../windowsShell.js';

export function registerPiTools(cli: CliService, access: () => ShellAccess): void {
  const guard = new PiFileAccess(access);
  const readFile = (file: string) => fs.readFile(guard.check(file));
  const writeFile = async (file: string, content: string) => { await fs.writeFile(guard.check(file), content, 'utf8'); };
  const factories = {
    read: (cwd: string, signal?: AbortSignal) => createReadTool(cwd, { operations: {
      readFile: async file => Buffer.from(await runFileWorker<Uint8Array>({ mode: 'read', file, policy: access() }, signal)),
      access: async file => { await fs.access(guard.check(file)); },
    } }),
    grep: (cwd: string) => ({
      ...createGrepTool(cwd),
      execute: async (_id: string, args: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number }, signal?: AbortSignal) => {
        return runFileWorker<Awaited<ReturnType<AgentTool['execute']>>>({ ...args, mode: 'grep', root: guard.check(args.path ?? cwd), policy: access() }, signal);
      },
    }),
    find: (cwd: string, signal?: AbortSignal) => createFindTool(cwd, { operations: {
      exists: file => fs.access(guard.check(file)).then(() => true, () => false),
      glob: async (pattern, cwd, options) => {
        if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) throw new Error('find pattern 必须位于查询目录内');
        return runFileWorker<string[]>({ mode: 'find', pattern, root: cwd, limit: options.limit, ignore: options.ignore, policy: access() }, signal);
      },
    } }),
    ls: (cwd: string, signal?: AbortSignal) => {
      let entries: Map<string, boolean> | undefined;
      return createLsTool(cwd, { operations: {
        exists: file => fs.access(guard.check(file)).then(() => true, () => false),
        stat: async file => entries
          ? { isDirectory: () => entries!.get(path.basename(file)) === true }
          : fs.stat(guard.check(file)),
        readdir: async file => {
          entries = await runFileWorker<Map<string, boolean>>({ mode: 'list', root: file, policy: access() }, signal);
          return [...entries.keys()];
        },
      } });
    },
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
      audience: 'skill',
      workflowEligible: false,
      omitFromEpisode: true,
      skill: 'files', description: tool.description.replace(' (respects .gitignore)', '').replace('Respects .gitignore. ', '') + ' All paths are restricted to configured shellReadRoots and exclude application userData.'
        + (name === 'find' || name === 'grep' ? ' Scope to a project. Dependency, build and .git directories are skipped unless explicitly targeted.' : '')
        + (name === 'read' ? ' DOCX, PPT, PPTX, XLS, XLSX and text PDFs up to 20 MiB are converted to Markdown before line selection.' : '')
        + (name === 'powershell' ? ` This host allows these PowerShell cmdlets: ${WINDOWS_SHELL_COMMANDS.join(', ')}. Output is bounded in memory.` : ''), parameters: tool.parameters as Record<string, unknown>,
      schema: { parse: input => parseJsonSchemaArgs(tool.parameters as Record<string, unknown>, input) },
      executionMode: name === 'edit' || name === 'write' ? 'sequential' : undefined,
      execute: async (args, context, id) => {
        context.signal?.throwIfAborted();
        const cwd = guard.check(access().roots[0] ?? '');
        const active = factory(cwd, context.signal) as AgentTool;
        const result = await active.execute(id, args, context.signal);
        if (result.isError) throw new Error(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'));
        return result;
      },
    });
  }
}
