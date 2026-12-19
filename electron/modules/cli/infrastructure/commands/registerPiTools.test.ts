import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runFileWorker } from '../runFileWorker.js';
import { registerPiTools } from './registerPiTools.js';
import { CliService } from '../../service/CliService.js';
import { CallStore } from '../CallStore.js';
import { PiFileAccess } from '../PiFileAccess.js';
const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tools-')); temporary.push(root);
  const allowed = path.join(root, 'workspace'); const denied = path.join(allowed, 'userdata');
  fs.mkdirSync(denied, { recursive: true }); fs.writeFileSync(path.join(denied, 'secret.txt'), 'sensitive');
  const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
  registerPiTools(cli, () => ({ roots: [allowed], denied: [denied] }));
  const context = { local: true, source: 'local', owner: 'local', conversationId: 'desktop' };
  const invoke = (command: string, args: Record<string, unknown>) => cli.invoke({ command, args, invocationId: crypto.randomUUID(), issuedAt: Date.now() }, context);
  return { root, allowed, denied, cli, context, invoke };
}
describe('Pi file execution in the main process', () => {
  it('checks directory entries and identifies folders off the main thread', async () => {
    const { allowed, invoke } = setup();
    fs.mkdirSync(path.join(allowed, 'folder'));
    for (let i = 0; i < 40; ++i) fs.writeFileSync(path.join(allowed, i + '.txt'), 'test');
    const checks = vi.spyOn(PiFileAccess.prototype, 'check');
    try {
      const result = JSON.stringify(await invoke('pi.ls', {}));
      expect(result).toContain('folder/');
      expect(result).not.toContain('userdata');
      expect(checks.mock.calls.length).toBeLessThan(8);
    } finally { checks.mockRestore(); }
  });

  it('propagates CLI cancellation and enforces the worker deadline', async () => {
    const { allowed, cli, context } = setup();
    const controller = new AbortController();
    const pending = cli.invoke({ command: 'pi.grep', args: { pattern: 'test' },
      invocationId: crypto.randomUUID(), issuedAt: Date.now() }, { ...context, signal: controller.signal });
    setTimeout(() => controller.abort(Error('取消检索')), 5);
    await expect(pending).rejects.toThrow('取消检索');
    const policy = { roots: [allowed], denied: [] };
    await expect(runFileWorker({ mode: 'list', root: allowed, policy }, undefined, 1)).rejects.toThrow('超时');
  });

  it('uses Pi read, write and edit with sequential mutations', async () => {
    const { cli, context, invoke, allowed } = setup();
    expect(cli.list(context).map(tool => tool.name)).toEqual(['pi.read', 'pi.grep', 'pi.find', 'pi.ls', 'pi.edit', 'pi.write', 'pi.powershell']);
    expect(cli.list(context).filter(tool => tool.executionMode === 'sequential').map(tool => tool.name)).toEqual(['pi.edit', 'pi.write']);
    await invoke('pi.write', { path: 'note.txt', content: 'before' });
    await invoke('pi.edit', { path: 'note.txt', edits: [{ oldText: 'before', newText: 'after' }] });
    expect(fs.readFileSync(path.join(allowed, 'note.txt'), 'utf8')).toBe('after');
    expect(JSON.stringify(await invoke('pi.read', { path: 'note.txt' }))).toContain('after');
  });
  it('denies outside paths and userdata beneath an allowed root', async () => {
    const { invoke, root, denied } = setup();
    await expect(invoke('pi.write', { path: path.join(root, 'outside.txt'), content: 'bad' })).rejects.toThrow();
    await expect(invoke('pi.read', { path: path.join(denied, 'secret.txt') })).rejects.toThrow();
    await expect(invoke('pi.write', { path: path.join(denied, 'new.txt'), content: 'bad' })).rejects.toThrow();
    await expect(invoke('pi.edit', { path: path.join(denied, 'secret.txt'), edits: [{ oldText: 'sensitive', newText: 'bad' }] })).rejects.toThrow();
    expect(fs.readFileSync(path.join(denied, 'secret.txt'), 'utf8')).toBe('sensitive');
    expect(JSON.stringify(await invoke('pi.ls', {}))).not.toContain('userdata');
  });
  it('searches allowed files while excluding userdata and links', async () => {
    const { invoke, allowed, denied, root } = setup();
    fs.writeFileSync(path.join(allowed, 'note.txt'), 'visible');
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
    fs.symlinkSync(denied, path.join(allowed, 'alias'), 'junction');
    const found = JSON.stringify(await invoke('pi.find', { pattern: '**/*.txt' }));
    expect(found).toContain('note.txt');
    expect(found).not.toContain('secret');
    await expect(invoke('pi.find', { pattern: '../*.txt' })).rejects.toThrow();
    const grep = JSON.stringify(await invoke('pi.grep', { pattern: 'visible|sensitive' }));
    expect(grep).toContain('visible');
    expect(grep).not.toContain('sensitive');
  });
  it('rejects junction ancestors', () => {
    const { allowed, denied } = setup(); fs.symlinkSync(denied, path.join(allowed, 'alias'), 'junction');
    const guard = new PiFileAccess(() => ({ roots: [allowed], denied: [denied] }));
    expect(() => guard.check(path.join(allowed, 'alias', 'secret.txt'))).toThrow();
  });
  it('keeps timers responsive during traversal and skips dependencies unless targeted', async () => {
    const { allowed, invoke } = setup();
    const deps = path.join(allowed, 'node_modules');
    fs.mkdirSync(deps);
    fs.writeFileSync(path.join(deps, 'license.txt'), 'dependency');
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(allowed, i + '.txt'), 'content');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      expect(JSON.stringify(await invoke('pi.find', { pattern: '**/license.txt' }))).not.toContain('node_modules');
      expect(ticks).toBeGreaterThan(0);
      expect(JSON.stringify(await invoke('pi.find', { path: deps, pattern: '**/license.txt' }))).toContain('license.txt');
    } finally { clearInterval(timer); }
  });
  it.runIf(process.platform === 'win32')('rejects a hard link to protected data in both file and PowerShell tools', async () => {
    const { allowed, denied, invoke } = setup();
    const alias = path.join(allowed, 'alias.txt');
    fs.linkSync(path.join(denied, 'secret.txt'), alias);
    await expect(invoke('pi.read', { path: alias })).rejects.toThrow();
    await expect(invoke('pi.powershell', { command: `Get-Content -LiteralPath '${alias}'` })).rejects.toThrow();
  });
  it.runIf(process.platform === 'win32')('runs Pi powershell through the guarded process', async () => {
    const { invoke, allowed, denied, root } = setup(); fs.writeFileSync(path.join(allowed, 'note.txt'), 'visible');
    expect(JSON.stringify(await invoke('pi.powershell', { command: 'Get-Content -LiteralPath ./note.txt' }))).toContain('visible');
    for (const file of [path.join(denied, 'secret.txt'), path.join(root, 'calls.json')]) {
      await expect(invoke('pi.powershell', { command: `Get-Content -LiteralPath '${file}'` })).rejects.toThrow();
    }
  });
});
