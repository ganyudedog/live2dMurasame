import { registerRuntimeCli } from '../../plugins/registerRuntimeCli.js';
import { PluginStorageService } from '../../plugins/PluginStorageService.js';
import { environmentFixture } from './environmentFixture.js';
import { PluginCliGrants } from '../infrastructure/PluginCliGrants.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createCliModule } from '../module.js';
import { CallStore } from '../infrastructure/CallStore.js';
import { registerCliIpc } from '../../../interface/ipc/registerCliIpc.js';
import type { IpcMain } from 'electron';
import * as windowsShell from '../infrastructure/windowsShell.js';
import { CliService } from '../service/CliService.js';
import type { CommandContext } from '../service/commandTypes.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
const context: CommandContext = { owner: 'local', local: true, source: 'local', conversationId: 'desktop' };
let nextId = 0;
const request = (command: string, args: Record<string, unknown> = {}, id = `call-${++nextId}`) => ({
  invocationId: id, issuedAt: Date.now(), command, args,
});

const updatePolicy = async (cli: CliService, patch: Record<string, unknown>, caller = context) => {
  const snapshot = await cli.invoke(request('config.get', { scope: 'global' }), caller) as { revision: string };
  return cli.invoke(request('config.update', { scope: 'global', expectedRevision: snapshot.revision, patch }), caller);
};

const setup = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live2d-cli-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings: { displayLang: string; scale: number; apiKey: string; asr: { endpoint: string }; shellReadRoots: string[] } = {
    displayLang: 'zh', scale: 1, apiKey: 'SECRET', asr: { endpoint: '' }, shellReadRoots: [],
  };
  const publishSnapshot = vi.fn();
  const live = {
    root: { settings, currentModelPath: null as string | null },
    listModelPaths: () => [] as string[],
    updateSettings: vi.fn((patch: object) => { Object.assign(settings, patch); fs.writeFileSync(path.join(dir, 'live2denv.json'), JSON.stringify({ settings })); publishSnapshot(settings); }),
    update: vi.fn((patch: object) => patch),
    snapshot: () => ({ activeModelPath: null, activeModelFileUrl: null, configOverrides: {}, live2denvConfig: {} }),
  };
  const runtime = createCliModule({
    directory: dir,
    protectedRoot: path.join(dir, 'appdata'),
    log: { lineage() {} },
    live2dEnvironmentService: live,
    modelEnvironmentService: { updateConfiguration: () => ({}), getConfiguration: () => ({}), getInteractionView: () => null,
      getMemory: () => ({ coreText: '' }), loadRecentMemoryTurns: () => ({ turns: [] }), recallMemoryEpisodes: () => ({ matches: [] }) },
    publishSnapshot,
    sendAll: vi.fn(),
  });
  cleanup.push(() => runtime.dispose());
  publishSnapshot.mockClear();
  runtime.cli.registerExternal('test.plugin', 'jobs.run', {
    skill: 'jobs', description: 'Start test task', schema: z.object({ workspaceId: z.string(), prompt: z.string() }),
    execute: (args, caller, invocationId) => {
      const task = { id: 'task_' + invocationId, requestId: caller.requestId!, conversationId: caller.conversationId,
        workspaceId: args.workspaceId, provider: 'test', status: 'running' as const,
        createdAt: Date.now(), updatedAt: Date.now(), summary: '', sequence: 0 };
      return task;
    },
  });
  return { runtime, dir, live, publishSnapshot };
};

describe('CLI dispatch, persistence and host policy', () => {
  it('registers command IPC without task handlers or event subscriptions', async () => {
    const { runtime } = await setup();
    const handle = vi.fn();
    const removeHandler = vi.fn();
    const dispose = registerCliIpc({ ipcMain: { handle, removeHandler } as unknown as IpcMain, cli: runtime.cli });
    expect(handle.mock.calls.map(([name]) => name)).toEqual([
      'cli:open', 'cli:span', 'cli:invoke', 'cli:claim', 'cli:finish', 'cli:close', 'cli:reply', 'cli:compact',
    ]);
    dispose();
    expect(removeHandler.mock.calls).toHaveLength(handle.mock.calls.length);
  });


  it('allows core queries through a bound IPC session without a dispatch grant', async () => {
    const { runtime } = await setup();
    runtime.cli.register('status.query', { audience: 'core', skill: 'status', description: 'read status', schema: z.object({}), execute: () => ({ ok: true }) });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const dispose = registerCliIpc({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler), removeHandler: vi.fn() } as unknown as IpcMain, cli: runtime.cli });
    const event = { senderFrame: { url: 'app://pet/index.html' }, sender: { id: 1, once: vi.fn() } };
    try {
      const session = handlers.get('cli:open')!(event, { source: 'plugin:ungranted', conversationId: 'room', senderId: 'sender' });
      const listed = await handlers.get('cli:invoke')!(event, session, request('commands.list')) as { name: string }[];
      expect(listed.map(item => item.name)).toContain('status.query');
      expect(listed.map(item => item.name)).not.toContain('jobs.run');
      expect(await handlers.get('cli:invoke')!(event, session, request('status.query'))).toEqual({ ok: true });
      await expect(handlers.get('cli:invoke')!(event, session, request('jobs.run', { workspaceId: 'project', prompt: 'test' }))).rejects.toThrow('not enabled');
    } finally { dispose(); }
  });

  it('passes current host read roots and the protected directory to Pi powershell', async () => {
    const run = vi.spyOn(windowsShell, 'runWindowsShell').mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0 });
    try {
      const { runtime, dir } = await setup();
      const protectedRoot = path.join(dir, 'appdata');
      fs.mkdirSync(protectedRoot);
      await updatePolicy(runtime.cli, { shellReadRoots: [dir] });
      await runtime.cli.invoke(request('pi.powershell', { command: 'Get-Location' }), context);
      expect(run).toHaveBeenLastCalledWith('Get-Location', { roots: [fs.realpathSync(dir)], denied: [fs.realpathSync(protectedRoot)], cwd: fs.realpathSync(dir), strictPaths: true });
      await updatePolicy(runtime.cli, { shellReadRoots: [] });
      await expect(runtime.cli.invoke(request('pi.powershell', { command: 'Get-Location' }), context)).rejects.toThrow('shellReadRoots');
    } finally { run.mockRestore(); }
  });

  it('loads only call records from the legacy ledger without interrupting tasks', async () => {
    const { dir } = await setup();
    const file = path.join(dir, 'tasks.json');
    const calls = { reserved: { hash: 'reserved', state: 'reserved', issuedAt: Date.now() } };
    const legacy = { version: 1, calls, tasks: { running: { status: 'running' } }, settings: { remoteSources: ['plugin:test'] } };
    fs.writeFileSync(file, JSON.stringify(legacy));
    const store = new CallStore(file);
    expect(store.data).toEqual({ version: 1, calls });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(legacy);
    expect(new CliService(store).isAvailable({ ...context, local: false, source: 'plugin:test' })).toBe(false);
    store.save();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, calls });
  });

  it('checks plugin availability quietly and persists grants and revocations', async () => {
    const { runtime, dir } = await setup();
    const remote = { ...context, local: false, source: 'plugin:test', owner: 'remote' };
    expect(runtime.cli.isAvailable(remote)).toBe(false);
    expect(() => runtime.cli.authorize(remote)).toThrow();
    await updatePolicy(runtime.cli, { pluginCliWhitelist: ['plugin:test'].map((source) => ({ pluginId: source.slice(7), cliEnabled: true })) });
    expect(runtime.cli.isAvailable(remote)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'live2denv.json'), 'utf8')).settings.pluginCliWhitelist)
      .toEqual([{ pluginId: 'test', cliEnabled: true }]);
    expect(new CliService(new CallStore(path.join(dir, 'tasks.json')), new PluginCliGrants(environmentFixture(path.join(dir, 'live2denv.json')))).isAvailable(remote)).toBe(true);
    await updatePolicy(runtime.cli, { pluginCliWhitelist: [] });
    expect(runtime.cli.isAvailable(remote)).toBe(false);
    expect(new CliService(new CallStore(path.join(dir, 'tasks.json')), new PluginCliGrants(environmentFixture(path.join(dir, 'live2denv.json')))).isAvailable(remote)).toBe(false);
  });

  it('reads and writes host policy through config and denies remote policy changes', async () => {
    const { runtime, dir, live } = await setup();
    const readable = fs.mkdtempSync(path.join(dir, 'readable-'));
    await updatePolicy(runtime.cli, { shellReadRoots: [` ${readable} `], pluginCliWhitelist: [{ pluginId: 'example', cliEnabled: true }] });
    expect(live.root.settings.shellReadRoots).toEqual([fs.realpathSync(readable)]);
    const visible = await runtime.cli.invoke(request('config.get', { scope: 'global' }), context) as { value: Record<string, unknown> };
    expect(visible.value.shellReadRoots).toEqual([fs.realpathSync(readable)]);
    const remote = { ...context, local: false, source: 'plugin:example', owner: 'remote', verifiedPrivateOwner: true };
    await expect(updatePolicy(runtime.cli, { shellReadRoots: [] }, remote)).rejects.toThrow('local access');
    await expect(updatePolicy(runtime.cli, { pluginCliWhitelist: [] }, remote)).rejects.toThrow('local access');
    await expect(updatePolicy(runtime.cli, { shellReadRoots: [path.join(dir, 'missing')] })).rejects.toThrow('existing directory');
  });

  it('registers an external command after startup and removes it from the catalog', async () => {
    const { runtime } = await setup();
    const execute = vi.fn((args: { text: string }) => ({ saved: args.text }));
    const remove = runtime.cli.registerExternal('plugin.notes', 'notes.add', {
      skill: 'notes',
      description: 'Save a note',
      instructions: '先确认内容再写入。',
      schema: z.object({ text: z.string().min(1).max(200) }).strict(),
      execute,
    });
    const listed = await runtime.cli.invoke(request('commands.list'), context) as Array<{ name: string; skill: string[]; instructions?: string }>;
    expect(listed.find((item) => item.name === 'notes.add')).toMatchObject({ skill: [], instructions: '先确认内容再写入。' });
    expect(await runtime.cli.invoke(request('notes.add', { text: 'hello' }), context)).toEqual({ saved: 'hello' });
    expect(execute).toHaveBeenCalledOnce();
    expect(() => runtime.cli.registerExternal('plugin.other', 'notes.add', {
      skill: 'notes', description: 'replace', schema: z.object({}).strict(), execute: () => ({}),
    })).toThrow('Duplicate command');
    remove();
    const after = await runtime.cli.invoke(request('commands.list'), context) as Array<{ name: string }>;
    expect(after.map((item) => item.name)).not.toContain('notes.add');
    await expect(runtime.cli.invoke(request('notes.add', { text: 'again' }), context)).rejects.toThrow('unavailable');
  });

  it('registers plugin camel-case command names without changing their identity', async () => {
    const { runtime } = await setup();
    runtime.cli.registerExternal('test.plugin', 'notes.applyMarkdown', {
      skill: 'notes', description: 'apply text', schema: z.object({ text: z.string() }), execute: args => args.text,
    });
    expect(await runtime.cli.invoke(request('notes.applyMarkdown', { text: 'saved' }), context)).toBe('saved');
    expect(runtime.cli.list(context).some(tool => tool.name === 'notes.applyMarkdown')).toBe(true);
  });

  it('validates configuration, redacts credentials, checks revisions and broadcasts once on retry', async () => {
    const { runtime, live, publishSnapshot } = await setup();
    const read = await runtime.cli.invoke(request('config.get', { scope: 'global' }), context) as { revision: string };
    expect(JSON.stringify(read)).not.toContain('SECRET');
    const update = request('config.update', { scope: 'global', expectedRevision: read.revision, patch: { displayLang: 'en' } });
    const [one, two] = await Promise.all([
      runtime.cli.invoke(update, context),
      runtime.cli.invoke(update, context),
    ]) as [{ revision: string }, { revision: string }];
    expect(one).toEqual(two);
    expect(live.root.settings.displayLang).toBe('en');
    expect(publishSnapshot).toHaveBeenCalledTimes(1);
    await expect(runtime.cli.invoke(request('config.update', { ...update.args, patch: { scale: 2 } }), context)).rejects.toThrow('revision conflict');
    await expect(runtime.cli.invoke(request('config.update', { scope: 'global', expectedRevision: one.revision, patch: { apiKey: 'overwrite' } }), context)).rejects.toThrow();
    await expect(runtime.cli.invoke({ ...update, args: { ...update.args, patch: { scale: 2 } } }, context)).rejects.toThrow('Invocation conflict');
  });

  it('returns opaque plugin results without a task ledger', async () => {
    const { runtime } = await setup();
    const input = request('jobs.run', { workspaceId: 'project', prompt: 'one' });
    const first = await runtime.cli.invoke(input, context);
    expect(await runtime.cli.invoke(input, context)).toEqual(first);
    for (let index = 0; index < 3; index++) await runtime.cli.invoke(request('jobs.run', { workspaceId: 'project', prompt: 'next' }), context);
    const names = runtime.cli.list(context).map((item) => item.name);
    expect(names).not.toContain('agent.run');
    expect(names.filter((name) => name.startsWith('agent.'))).toEqual([]);
    for (const name of ['agent.list', 'agent.get', 'agent.settings.get', 'agent.settings.update']) {
      await expect(runtime.cli.invoke(request(name), context)).rejects.toThrow('unavailable');
    }
    expect(runtime.cli).not.toHaveProperty('publishTask');
    expect(runtime.cli).not.toHaveProperty('getTask');
  });

  it('rejects shell lookup outside Windows and still registers the command', async () => {
    const { runtime } = await setup();
    const listed = await runtime.cli.invoke(request('commands.list'), context) as Array<{ name: string }>;
    expect(listed.map((item) => item.name)).toContain('pi.powershell');
    if (process.platform === 'win32') return;
    await expect(runtime.cli.invoke(request('pi.powershell', { command: 'Get-Location' }), context)).rejects.toThrow('仅支持 Windows');
  });

  it('does not expose or accept a kernel project directory registry', async () => {
    const { runtime } = await setup();
    const catalog = await runtime.cli.invoke(request('commands.list'), context) as Array<{ name: string }>;
    expect(catalog.map((item) => item.name)).not.toContain('agent.workspaces');
    expect(catalog.map((item) => item.name)).not.toContain('agent.workspace.add');
    await expect(runtime.cli.invoke(request('agent.settings.update', { remoteSources: [], workspaces: [] }), context)).rejects.toThrow();
  });

  it.each(['constructor', 'toString', '__proto__'])('runs tasks in a workspace named %s', async (workspaceId) => {
    const { runtime } = await setup();
    const task = await runtime.cli.invoke(request('jobs.run', { workspaceId, prompt: 'inspect project' }), context) as { workspaceId: string };
    expect(task.workspaceId).toBe(workspaceId);
  });

  it('requires a remote grant and keeps remote owners separate', async () => {
    const { runtime } = await setup();
    const remote: CommandContext = { owner: 'remote-person', local: false, source: 'plugin:example', conversationId: 'group' };
    const denied = await runtime.cli.invoke(request('commands.list'), remote) as Array<{ name: string; audience: string }>;
    expect(denied.some((item) => item.name === 'memory.history' && item.audience === 'core')).toBe(true);
    expect(denied.some((item) => item.audience !== 'core')).toBe(false);
    await expect(runtime.cli.invoke(request('pi.powershell', { command: 'Get-Location' }), remote)).rejects.toThrow('not enabled');
    await updatePolicy(runtime.cli, { pluginCliWhitelist: ['plugin:example'].map((source) => ({ pluginId: source.slice(7), cliEnabled: true })) });
    const catalog = await runtime.cli.invoke(request('commands.list'), remote) as Array<{ name: string }>;
    expect(catalog.some((item) => item.name === 'agent.settings.update')).toBe(false);
    await expect(runtime.cli.invoke(request('agent.settings.get'), remote)).rejects.toThrow('unavailable');
  });

  it('keeps the caller and workflow when a plugin invokes another command', async () => {
    const { runtime: { cli }, dir } = await setup();
    await updatePolicy(cli, { pluginCliWhitelist: [{ pluginId: 'example', cliEnabled: true }] });
    const folder = path.join(dir, 'relay');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({
      id: 'live2d.relay', name: 'Relay', version: '1.0.0', permissions: ['commands.register'],
    }));
    fs.writeFileSync(path.join(folder, 'cli.js'),       `export const commands = [{
        name: 'relay.run', skill: 'relay', description: 'Invoke a second command',
        execute: (args, ctx, id, host) => host.invoke({
          invocationId: id + '-nested', issuedAt: Date.now(), command: 'target.read', args: {},
        }),
      }];`);
    cleanup.push(await registerRuntimeCli(cli, dir, { error: vi.fn(), open: () => ({ traceId: '', event() {} }) },
      new PluginStorageService({ directory: path.join(dir, 'storage') })));
    cli.register('target.read', { skill: 'target', description: 'Read', schema: z.strictObject({}),
      execute: (_, caller) => ({ senderId: caller.senderId, origin: caller.originRequestId }) });
    const member = { owner: 'member', local: false, source: 'plugin:example', conversationId: 'group', senderId: '123' };
    const flow = { name: 'relay', scope: { channels: ['group'] }, description: 'Relay', body: 'Forward request.', commands: ['relay.run'] };
    const run = () => cli.invoke({ ...request('relay.run'), workflow: flow.name, requestId: 'child', originRequestId: 'parent' }, member);
    await cli.invoke(request('workflow.create', flow), context);
    await expect(run()).rejects.toThrow('未授权');
    await cli.invoke(request('workflow.update', { ...flow, commands: [...flow.commands, 'target.read'] }), context);
    await expect(run()).resolves.toEqual({ senderId: '123', origin: 'parent' });
  });

  it('authorizes Feishu block updates together with reads of the same document', async () => {
    const { runtime: { cli }, dir } = await setup();
    await updatePolicy(cli, { pluginCliWhitelist: [{ pluginId: 'example', cliEnabled: true }] });
    fs.symlinkSync(path.resolve('plugins/feishu'), path.join(dir, 'feishu'), 'junction');
    const storage = new PluginStorageService({ directory: path.join(dir, 'storage') });
    storage.set('live2d.feishu', 'settings', { enabled: false, appId: 'fixture', appSecret: 'fixture' });
    cleanup.push(await registerRuntimeCli(cli, dir, { error: vi.fn(), open: () => ({ traceId: '', event() {} }) }, storage));
    const member = { owner: 'member', local: false, source: 'plugin:example', conversationId: 'group' };
    const read = 'feishu.docx.read';
    const update = 'feishu.docx.update';
    const flow = { name: 'edit', scope: { channels: ['group'] }, description: 'Edit a document', body: 'Read first.' };
    const run = (command: string, args = {}) => cli.invoke({ ...request(command, args), workflow: flow.name }, member);
    const readOnly = { [read]: { document: 'docA' } };
    await cli.invoke(request('workflow.create', { ...flow, commands: [read], constraints: readOnly }), context);
    const save = (commands: string[], constraints: object) => cli.invoke(request('workflow.update', { ...flow, commands, constraints }), context);
    await expect(save([update], {})).rejects.toThrow(read);
    await expect(save([read, update], readOnly)).rejects.toThrow('相同');
    await expect(save([read, update], { ...readOnly, [update]: { documentId: 'docB' } })).rejects.toThrow('相同');
    const catalog = await run('commands.list') as { commands: { name: string }[] };
    expect(catalog.commands.map(entry => entry.name)).toEqual([read]);
    const block = { block_id: 'b1', text: { elements: [{ text_run: { content: 'original' } }] } };
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('Unexpected HTTP call'));
    cleanup.push(() => { fetch.mockRestore(); });
    await expect(run(update, { documentId: 'docA', block })).rejects.toThrow('未授权');
    await save([read, update], { ...readOnly, [update]: { documentId: 'docA' } });
    await expect(run(read, { document: 'docB' })).rejects.toThrow('约束');
    await expect(run(update, { documentId: 'docB', block })).rejects.toThrow('约束');
    expect(fetch).not.toHaveBeenCalled();
    const token = () => Response.json({ code: 0, tenant_access_token: 'fixture' });
    fetch.mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({ code: 0, data: { items: [block] } }))
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({ code: 0, data: {} }));
    const page = await run(read, { document: 'docA' }) as { documentId: string; items: typeof block[] };
    page.items[0].text.elements[0].text_run.content = 'edited';
    await run(update, { documentId: page.documentId, block: page.items[0] });
    expect(fetch.mock.calls[1][0]).toContain('/documents/docA/blocks?');
    expect(fetch.mock.calls[3]).toEqual([expect.stringContaining('/documents/docA/blocks/b1'),
      expect.objectContaining({ method: 'PATCH', body: expect.stringContaining('edited') })]);
  });

  it('keeps drafts editable and exposes only complete saved skills to the runtime', async () => {
    const { runtime: { cli, skillDirectory } } = await setup();
    const { editWorkflow } = await import('../../../interface/ipc/workflowEditor.js');
    const edit = (action: string, input = {}) => editWorkflow(skillDirectory, cli, { action, ...input });
    const key = 'collect';
    const draft = '收集反馈';
    const source = '---\nname: collect\ndescription: Collect\nscope: {channels: ["*"]}\ncommands: [jobs.run]\n---\n收集反馈';
    expect(edit('inspect', { source })).toMatchObject({ name: key });
    expect(edit('list')).toEqual([]);
    expect(edit('save', { key, source: draft, previous: null })).toHaveProperty('issue');
    expect(edit('read', { key })).toBe(draft);
    expect(edit('list')).toEqual([{ key, issue: expect.any(String) }]);
    expect(() => edit('save', { key, source, previous: null })).toThrow('已存在');
    expect(() => edit('save', { key: '../escape', source, previous: null })).toThrow();
    const list = () => cli.invoke(request('workflow.list'), context);
    expect(await list()).toEqual([]);
    edit('save', { key, source, previous: draft });
    expect(await list()).toMatchObject([{ name: key }]);
    expect(() => edit('save', { key, source: draft, previous: draft })).toThrow('文件已更改');
    expect(() => edit('delete', { key, previous: draft })).toThrow('文件已更改');
    edit('delete', { key, previous: source });
    expect(edit('list')).toEqual([]);
  });

  it('imports a private copy, verifies disk policies again and isolates other workflows', async () => {
    const { runtime: { cli }, dir } = await setup();
    const external = path.join(dir, 'external');
    fs.mkdirSync(external);
    await updatePolicy(cli, { shellReadRoots: [dir], pluginCliWhitelist: [{ pluginId: 'example', cliEnabled: true }] });
    const member = { source: 'plugin:example', conversationId: 'qq:group:123', local: false, owner: 'member' };
    const file = path.join(external, 'SKILL.md');
    const managed = path.join(dir, 'appdata/skills/collect/SKILL.md');
    const metadata = { name: 'collect', description: 'Collect feedback', scope: { channels: [member.conversationId] },
      commands: ['jobs.run'], constraints: { 'jobs.run': { workspaceId: 'feedback' } } };
    const call = (command: string, args: Record<string, unknown> = {}) => cli.invoke(request(command, args), context);
    fs.writeFileSync(file, `---
name: collect
---
Incomplete`);
    await expect(call('workflow.import', { path: file })).rejects.toThrow();
    expect(fs.existsSync(path.dirname(managed))).toBe(false);
    fs.writeFileSync(file, `---
name: collect
description: Collect feedback
scope:
  channels: [qq:group:123]
commands: [jobs.run]
constraints:
  jobs.run: { workspaceId: feedback }
---
Only collect feedback.`);
    await expect(call('workflow.import', { path: file })).resolves.toEqual(metadata);
    const original = fs.readFileSync(managed, 'utf8');
    fs.writeFileSync(file, original.replace('feedback', 'changed'));
    await expect(call('workflow.import', { path: file })).rejects.toThrow('已存在');
    await expect(call('workflow.import', { path: managed })).rejects.toThrow('用户数据');
    await expect(call('pi.read', { path: managed })).rejects.toThrow();
    await expect(call('workflow.list')).resolves.toEqual([metadata]);
    await expect(cli.invoke(request('workflow.list'), member)).resolves.toEqual([{ name: 'collect', description: metadata.description }]);
    await expect(cli.invoke(request('workflow.list'), { ...member, conversationId: 'qq:group:999' })).resolves.toEqual([]);
    const catalog = await cli.invoke({ ...request('commands.list'), workflow: 'collect' }, member) as { commands: { name: string }[]; body: string };
    expect(catalog.commands.map(item => item.name)).toEqual(['jobs.run']);
    expect(catalog.body).toBe('Only collect feedback.');
    const item = { ...metadata, body: 'Changed' };
    await expect(call('workflow.create', item)).rejects.toThrow('已存在');
    const rename = fs.renameSync;
    const interrupted = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === managed) throw Error('interrupted');
      return rename(from, to);
    });
    try {
      await expect(call('workflow.update', item)).rejects.toThrow('interrupted');
    } finally { interrupted.mockRestore(); }
    expect(fs.readdirSync(path.dirname(managed))).toEqual(['SKILL.md']);
    expect(fs.readFileSync(managed, 'utf8')).toBe(original);
    await expect(call('workflow.delete', { name: 'missing' })).rejects.toThrow();
    for (const action of ['list', 'create', 'update', 'delete', 'import']) {
      await expect(call('workflow.create', { ...item, name: 'invalid', constraints: {}, commands: ['workflow.' + action] })).rejects.toThrow();
    }
    expect(fs.readFileSync(managed, 'utf8')).toBe(original);
    await call('workflow.create', { ...item, name: 'other' });
    const other = path.join(dir, 'appdata/skills/other/SKILL.md');
    const before = fs.readFileSync(other, 'utf8');
    const submit = () => cli.invoke({ ...request('jobs.run', { workspaceId: 'feedback', prompt: 'note' }), workflow: 'collect' }, member);
    await expect(submit()).resolves.toMatchObject({ status: 'running' });
    await call('workflow.update', { ...item, scope: { channels: ['another'] } });
    await expect(submit()).rejects.toThrow('未授权');
    await expect(call('workflow.update', { ...item, commands: ['missing.tool'], constraints: {} })).rejects.toThrow('缺少可用能力');
    fs.writeFileSync(managed, `---
name: collect
description: Collect feedback
scope: {channels: [qq:group:123]}
commands: [jobs.run, missing.tool]
---
Only collect feedback.`);
    await expect(call('workflow.list')).resolves.toMatchObject([{ name: 'other' }]);
    await expect(submit()).rejects.toThrow('缺少可用能力');
    await call('workflow.delete', { name: 'collect' });
    expect(fs.existsSync(path.dirname(managed))).toBe(false);
    expect(fs.readFileSync(other, 'utf8')).toBe(before);
  });

  it('checks workflow access before reserving, joining or replaying the same invocation', async () => {
    const { runtime: { cli } } = await setup();
    await updatePolicy(cli, { pluginCliWhitelist: [{ pluginId: 'example', cliEnabled: true }] });
    const member = { owner: 'member', local: false, source: 'plugin:example', conversationId: 'group' };
    const flow = { name: 'notes', scope: { channels: ['group'] }, description: 'Read notes', body: 'Read notes.' };
    const allow = { ...flow, commands: ['notes.read'] };
    const deny = { ...flow, commands: ['jobs.run'] };
    const input = { ...request('notes.read'), workflow: flow.name };
    const submit = () => cli.invoke(input, member);
    let finish!: (text: string) => void;
    const execute = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    cli.register('notes.read', { skill: 'notes', description: 'Read', schema: z.strictObject({}), execute });
    await cli.invoke(request('workflow.create', deny), context);
    await expect(submit()).rejects.toThrow('未授权');
    await cli.invoke(request('workflow.update', allow), context);
    const first = submit();
    const concurrent = submit();
    await cli.invoke(request('workflow.update', deny), context);
    await expect(submit()).rejects.toThrow('未授权');
    finish('note');
    await expect(Promise.all([first, concurrent])).resolves.toEqual(['note', 'note']);
    await expect(submit()).rejects.toThrow('未授权');
    await cli.invoke(request('workflow.update', allow), context);
    await expect(submit()).resolves.toBe('note');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('persists workflow claims and refuses uncertain replay across restart', async () => {
    const { runtime, dir } = await setup();
    expect(runtime.cli.claim(context, 'message-1', 'fix').context).toContain('turns');
    const reopened = new CliService(new CallStore(path.join(dir, 'tasks.json')));
    expect(() => reopened.claim(context, 'message-1', 'fix')).toThrow('already executing');
    runtime.cli.finish(context, 'message-1', { handled: true, context: 'task accepted' });
    expect(runtime.cli.claim(context, 'message-1', 'fix').cached).toEqual({ handled: true, context: 'task accepted' });
    expect(() => runtime.cli.claim(context, 'message-1', 'different')).toThrow('different text');
  });

  it('does not execute a persisted reservation and rejects expired envelopes', async () => {
    const { runtime, dir } = await setup();
    let execute: ((value: { saved: boolean }) => void) | undefined;
    runtime.cli.register('test.write', {
      skill: 'settings',
      schema: z.object({}),
      description: '',
      execute: () => new Promise((resolve) => { execute = resolve; }),
    });
    const input = request('test.write');
    const pending = runtime.cli.invoke(input, context);
    await Promise.resolve();
    const reopened = new CliService(new CallStore(path.join(dir, 'tasks.json')));
    const handler = vi.fn();
    reopened.register('test.write', { skill: 'settings', schema: z.object({}), description: '', execute: handler });
    await expect(reopened.invoke(input, context)).rejects.toThrow('uncertain');
    expect(handler).not.toHaveBeenCalled();
    execute?.({ saved: true });
    await pending;
    await expect(runtime.cli.invoke({ ...request('test.write'), issuedAt: 1 }, context)).rejects.toThrow('expired');
  });
});
