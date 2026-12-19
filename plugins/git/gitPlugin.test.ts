import { MessageDecisions } from '../../electron/modules/cli/service/MessageDecisions.js';
import fs from 'node:fs';
import { PiConversation } from '../../src/app/modules/ai/modules/llm/infrastructure/PiConversation';
import { fixtureCall, fixtureStream, fixtureText } from '../../test/piModelFixture';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { registerRuntimeCli } from '../../electron/modules/plugins/registerRuntimeCli';
import { PluginStorageService } from '../../electron/modules/plugins/PluginStorageService';
import { registerWorkflowCommands } from '../../electron/modules/cli/infrastructure/commands/registerWorkflowCommands';
import { SkillDirectory } from '../../electron/modules/cli/infrastructure/SkillDirectory';
import { PiFileAccess } from '../../electron/modules/cli/infrastructure/PiFileAccess';
import { CliService } from '../../electron/modules/cli/service/CliService.js';
import { CallStore } from '../../electron/modules/cli/infrastructure/CallStore.js';
import type { CommandContext } from '../../electron/modules/cli/service/commandTypes.js';

import { JsonModelMemoryRepository } from '../../electron/infrastructure/persistence/JsonModelMemoryRepository.js';
import { registerCoreQueryCommands } from '../../electron/modules/cli/infrastructure/commands/registerCoreQueryCommands.js';

const runtime = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { isReady: () => true, getPath: () => runtime.userData } }));

const owner = { source: 'local', owner: 'local', local: true, conversationId: 'desktop' };
const member = { source: 'plugin:qq', owner: 'member', local: false, conversationId: 'group', senderId: '123' };
const privateOwner: CommandContext = { ...member, verifiedPrivateOwner: true, memoryArchive: { platform: 'qq', scope: 'private', id: '123' } };
const reviewFlow = {
  name: 'review', description: 'Collect PR feedback', scope: { channels: [member.conversationId] },
  commands: ['gh.pr.review'], constraints: { 'gh.pr.review': { repo: 'test/demo' } }, body: 'Submit only the requested feedback.',
};
type Runner = (program: string, args: string[], cwd?: string) => Promise<string>;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
  vi.restoreAllMocks();
});
async function setup(run?: Runner) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-skill-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.resolve('plugins/git');
  fs.symlinkSync(directory, path.join(root, 'git'), 'junction');
  const protectedRoot = path.join(root, 'protected');
  const directoryStore = new SkillDirectory(protectedRoot);
  const grants = { read: () => [member.source], write: vi.fn() };
  const store = new CallStore(path.join(root, 'calls.json'));
  const decisions = new MessageDecisions(store);
  const cli = new CliService(store, grants, undefined, undefined, directoryStore, decisions.capture);
  registerWorkflowCommands(cli, directoryStore, new PiFileAccess(() => ({ roots: [root], denied: [protectedRoot] })));
  const storage = new PluginStorageService({ directory: path.join(root, 'storage') });
  if (run) {
    const backend = await import(directory + '/cli.mjs');
    const create = backend.createPlugin;
    vi.spyOn(backend, 'createPlugin').mockImplementation(host => create(host, run));
  }
  const load = async () => {
    const dispose = await registerRuntimeCli(cli, root, { error: vi.fn(), open: () => ({ traceId: '', event() {} }) },
      storage, owner, { protectedRoot });
    cleanup.push(dispose);
    return dispose;
  };
  expect(cli.list(owner).every(item => item.name.startsWith('workflow.') && !item.skill.length)).toBe(true);
  const dispose = await load();
  const invoke = (command: string, args: object, originRequestId: string, context: CommandContext = owner, workflow?: string) =>
    cli.invoke({ command, args, workflow, originRequestId, requestId: crypto.randomUUID(), issuedAt: Date.now(), invocationId: crypto.randomUUID() }, context);
  return { root, cli, decisions, store, grants, invoke, load, dispose };
}

async function decisionSetup(run: Runner) {
  const setupResult = await setup(run);
  const { cli, root, decisions } = setupResult;
  runtime.userData = path.join(root, 'userData');
  const memory = new JsonModelMemoryRepository(turn => decisions.forArchive(turn));
  registerCoreQueryCommands(cli, {
    live2dEnvironmentService: { snapshot: () => ({ activeModelPath: root }) },
    modelEnvironmentService: { loadRecentMemoryTurns: memory.loadRecentTurns.bind(memory) },
  } as never, {} as never, decisions);
  const archive = (requestId: string, caller: CommandContext = owner, at = Date.now()) => memory.appendConversation(root, {
    requestId, at, userText: '操作', assistantText: '请确认', archive: caller.memoryArchive, source: caller.source,
    sender: caller.senderId ? { id: caller.senderId } : undefined, conversationId: caller.conversationId,
  });
  const parent = (command: string, args: object, requestId: string, caller: CommandContext) => cli.invoke({
    command, args, requestId, invocationId: crypto.randomUUID(), issuedAt: Date.now(),
  }, caller);
  const start = async (requestId: string, caller: CommandContext = owner, quote?: string, kind: 'user' | 'reminder' = 'user') => {
    cli.claim(caller, requestId, '同意', kind, quote);
    const history = await parent('memory.history', {}, requestId, caller) as { decisions?: { id: string; status: string }[] };
    return history.decisions ?? [];
  };
  const resolve = (id: string, requestId: string, approved = true, caller: CommandContext = owner) =>
    parent('decision.resolve', { id, approved }, requestId, caller);
  return { ...setupResult, archive, start, resolve };
}

it('binds a returned decision marker to the actual command and scopes approval to one call', async () => {
  const { cli, invoke, archive, start, resolve } = await decisionSetup(async () => 'unused');
  const seen: boolean[] = [];
  cli.register('example.change', {
    skill: 'example', description: 'Change a target', schema: { parse: value => value },
    execute: (args, context) => {
      seen.push(context.approved === true);
      if (context.approved) return args;
      return { needsDecision: true, command: 'other.command', args: { target: 'other' } };
    },
  });
  cli.claim(owner, 'ask', 'change');
  const args = { target: 'original', approved: true };
  await expect(invoke('example.change', args, 'ask')).resolves.toMatchObject({
    status: 'pending', decision: { command: 'example.change', args },
  });
  archive('ask');
  const [item] = await start('confirm');
  await expect(resolve(item.id, 'confirm')).resolves.toEqual({ id: item.id, status: 'completed', result: args });
  await expect(invoke('example.change', args, 'confirm')).resolves.toMatchObject({ status: 'pending' });
  expect(seen).toEqual([false, true, false]);
});

it('distinguishes public visibility from licensing and never returns origin credentials', async () => {
  const { root, invoke } = await setup(async (program, args, cwd) => {
    if (program === 'gh') {
      expect(args).toEqual(['repo', 'view', 'test/demo', '--json', 'nameWithOwner,url,visibility,licenseInfo']);
      return JSON.stringify({ visibility: 'PUBLIC', licenseInfo: null });
    }
    if (args[0] === 'rev-parse') return cwd!;
    return 'https://user:secret@github.com/test/demo.git?token=private';
  });
  const repo = fs.mkdtempSync(path.join(root, 'repo-'));
  expect(await invoke('git.remote', { path: repo }, 'remote')).toEqual({ host: 'github.com', repo: 'test/demo' });
  expect(await invoke('gh.repo.view', { repo: 'test/demo' }, 'view')).toEqual({ visibility: 'PUBLIC', licenseInfo: null });
});

it('requires an installed plugin when approving an archived operation', async () => {
  const { cli, invoke, dispose, archive, start, resolve } = await decisionSetup(async () => 'test/demo');
  const git = cli.list(owner).filter(command => /^(git|gh)\./.test(command.name));
  expect(git).toHaveLength(20);
  expect(git.every(command => command.audience === 'skill')).toBe(true);
  cli.claim(owner, 'before', 'merge');
  const target = { repo: 'test/demo', number: 3, method: 'merge' };
  const pending = await invoke('gh.pr.merge', target, 'before') as { decision: { id: string } };
  archive('before');
  dispose();
  await expect(invoke('gh.pr.review', { ...target, body: 'test' }, 'gone')).rejects.toThrow('unavailable');
  await start('after');
  await expect(resolve(pending.decision.id, 'after')).rejects.toThrow('不可用');
});

it('requires a workflow and rechecks repository, channel and plugin grants', async () => {
  const run = vi.fn(async (_program: string, args: string[]) => {
    if (args[0] === 'search') return JSON.stringify(Array.from({ length: 23 }, (_, i) => ({ fullName: 'test/repo' + i })));
    if (args.includes('test/missing')) throw Error('missing');
    return 'test/demo';
  });
  const { cli, invoke, grants } = await setup(run);
  expect(cli.list(member).map(row => row.name)).toEqual(['workflow.list']);
  expect(await invoke('gh.repo.search', { query: ' ' }, 'empty')).toEqual([]);
  expect(run).not.toHaveBeenCalled();
  expect(await invoke('gh.repo.search', { query: 'demo' }, 'search', privateOwner)).toHaveLength(20);
  const repo = 'test/demo';
  const review = { repo, number: 9, body: 'Please test' };
  await expect(invoke('workflow.create', reviewFlow, 'bad', member)).rejects.toThrow();
  await invoke('workflow.create', reviewFlow, 'save');
  await expect(invoke('gh.pr.review', review, 'forbidden', member)).rejects.toThrow();
  const submit = () => invoke('gh.pr.review', review, 'ok', member, 'review');
  await expect(invoke('gh.pr.review', review, 'bad', { ...member, conversationId: 'other' }, 'review')).rejects.toThrow();
  await expect(invoke('gh.pr.approve', review, 'bad', member, 'review')).rejects.toThrow();
  await expect(invoke('gh.pr.review', { ...review, event: 'approve' }, 'bad', member, 'review')).rejects.toThrow();
  run.mockClear();
  await submit();
  await invoke('workflow.update', { ...reviewFlow, constraints: { 'gh.pr.review': { repo: 'test/other' } } }, 'edit');
  await expect(submit()).rejects.toThrow('约束');
  await invoke('workflow.update', reviewFlow, 'restore');
  grants.read = () => [];
  await expect(submit()).rejects.toThrow('not enabled');
  grants.read = () => [member.source];
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][1]).toContain('--comment');
  await Promise.all([invoke('gh.pr.approve', review, 'approve'), invoke('gh.pr.approve', review, 'approve')]);
  expect(run).toHaveBeenCalledTimes(2);
  await invoke('workflow.delete', { name: 'review' }, 'remove');
  await expect(submit()).rejects.toThrow();
});

it('exposes discovery and review together only in an enabled workflow', async () => {
  const run = vi.fn(async (_program: string, args: string[]) => args[0] === 'search'
    ? JSON.stringify([{ fullName: 'test/demo' }]) : 'result');
  const { cli, invoke } = await setup(run);
  const groupOwner = { ...privateOwner, memoryArchive: { platform: 'qq', scope: 'group' as const, id: 'group' } };
  expect(cli.list(groupOwner).map(item => item.name)).toContain('gh.repo.search');
  const commands = ['gh.repo.search', 'gh.pr.view', 'gh.pr.diff', 'gh.pr.review'];
  const repo = 'test/demo';
  const constraints = { 'gh.pr.view': { repo }, 'gh.pr.diff': { repo }, 'gh.pr.review': { repo } };
  await invoke('workflow.create', { ...reviewFlow, scope: { channels: ['*'] }, commands, constraints }, 'save', groupOwner);
  const other = { ...member, conversationId: 'other' };
  const call = (command: string, args: object) => invoke(command, args, 'review-request', other, 'review');
  const catalog = await call('commands.list', {}) as { commands: { name: string }[] };
  expect(catalog.commands.map(item => item.name)).toEqual(commands);
  expect(await call('gh.repo.search', { query: 'demo' })).toEqual([repo]);
  const target = { repo, number: 5 };
  await call('gh.pr.view', target);
  await call('gh.pr.diff', target);
  await call('gh.pr.review', { ...target, body: 'comment' });
  await expect(call('gh.pr.view', { ...target, repo: 'test/other' })).rejects.toThrow('约束');
  await expect(call('gh.pr.approve', target)).rejects.toThrow('未授权');
  await expect(invoke('gh.pr.diff', target, 'direct', other)).rejects.toThrow();
  await expect(invoke('commands.list', {}, 'disabled', { ...other, source: 'plugin:disabled' }, 'review')).rejects.toThrow();
  expect(run).toHaveBeenCalledTimes(4);
});

it('allows only the archived proposer or the group owner to decide and rechecks workflow bindings', async () => {
  const run = vi.fn(async () => 'merged');
  const { cli, invoke, archive, start, resolve } = await decisionSetup(run);
  const proposer: CommandContext = { ...member, memoryArchive: { platform: 'qq', scope: 'group', id: 'group' } };
  const other = { ...proposer, senderId: '456', owner: 'other' };
  const groupOwner = { ...other, verifiedPrivateOwner: true };
  const command = 'gh.pr.merge';
  const repo = 'test/demo';
  const flow = { ...reviewFlow, commands: [command], constraints: { [command]: { repo } } };
  await invoke('workflow.create', flow, 'create');
  cli.claim(proposer, 'ask', 'merge');
  for (const number of [1, 2, 3]) {
    await invoke(command, { repo, number, method: 'merge' }, 'ask', proposer, flow.name);
  }
  archive('ask', proposer);
  const [first, second, third] = await start('mine', proposer);
  expect(await start('another', other, 'ask')).toEqual([]);
  await expect(resolve(first.id, 'another', false, other)).rejects.toThrow();
  await resolve(first.id, 'mine', true, proposer);
  await resolve(second.id, 'mine', false, proposer);
  expect(await start('owner', groupOwner, 'ask')).toMatchObject([
    { status: 'approved' }, { status: 'rejected' }, { id: third.id, status: 'pending' },
  ]);
  await invoke('workflow.update', { ...flow, constraints: { [command]: { repo: 'test/other' } } }, 'limit');
  await expect(resolve(third.id, 'owner', true, groupOwner)).rejects.toThrow('约束');
  await invoke('workflow.update', flow, 'restore');
  await resolve(third.id, 'owner', true, groupOwner);
  await expect(resolve(third.id, 'mine', false, proposer)).rejects.toThrow('已抉择');
  expect(run).toHaveBeenCalledTimes(2);
});

it('archives independent decisions and enforces user, scope, reference and one final choice', async () => {
  const run = vi.fn(async () => 'merged');
  const { cli, invoke, archive, start, resolve } = await decisionSetup(run);
  const target = { repo: 'test/demo', number: 3, method: 'merge' };
  cli.claim(owner, 'first', 'merge');
  for (const number of [3, 4]) await invoke('gh.pr.merge', { ...target, number }, 'first');
  archive('first');
  archive('unrelated');
  expect(await start('foreign', privateOwner)).toEqual([]);
  expect(await start('timer', owner, undefined, 'reminder')).toEqual([]);
  const [a, b] = await start('second');
  expect(a.id).not.toEqual(b.id);
  await expect(resolve(a.id, 'first')).rejects.toThrow();
  await expect(resolve(a.id, 'timer')).rejects.toThrow();
  await expect(resolve(a.id, 'second', false)).resolves.toMatchObject({ status: 'rejected' });
  await expect(resolve(a.id, 'second')).rejects.toThrow();
  for (let i = 0; i < 11; i++) archive('unrelated-' + i);
  expect(await start('third')).toEqual([]);
  await expect(resolve(b.id, 'third')).rejects.toThrow();
  expect(await start('fourth', owner, 'unrelated')).toEqual([]);
  expect((await start('fifth', owner, 'first')).map(d => d.status)).toEqual(['rejected', 'pending']);
  await resolve(b.id, 'fifth');
  expect((await start('sixth', owner, 'first')).map(d => d.status)).toEqual(['rejected', 'approved']);
  await expect(resolve(b.id, 'sixth', false)).rejects.toThrow();
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]).toContainEqual(['pr', 'merge', '4', '--repo', 'github.com/test/demo', '--merge']);
});

it('uses only the seven-day archive after command journal cleanup, including delayed replies', async () => {
  const run = vi.fn(async () => 'merged');
  const { cli, archive, start, resolve, store, grants } = await decisionSetup(run);
  const sevenDays = 7 * 86400000;
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(now - sevenDays);
    cli.claim(privateOwner, 'original', 'merge');
    archive('original', privateOwner);
    cli.claim(privateOwner, 'delayed', 'merge', 'child');
    for (const number of [2, 3]) {
      await cli.invoke({ command: 'gh.pr.merge', args: { repo: 'test/demo', number, method: 'merge' },
        invocationId: 'call-' + number, issuedAt: Date.now(), requestId: 'delayed', originRequestId: 'original' }, privateOwner);
    }
    archive('delayed', privateOwner);
    vi.setSystemTime(now);
    store.collect();
    expect(store.data.calls).toEqual({});
    const [a, b] = await start('day7', privateOwner, 'delayed');
    expect(a.status).toBe('pending');
    grants.read = () => [];
    await expect(resolve(a.id, 'day7', true, privateOwner)).rejects.toThrow('not enabled');
    grants.read = () => [member.source];
    await resolve(a.id, 'day7', true, privateOwner);
    vi.setSystemTime(now + 86400000);
    expect(await start('day8', privateOwner, 'delayed')).toEqual([]);
    await expect(resolve(b.id, 'day7', true, privateOwner)).rejects.toThrow('归档');
    expect(run).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('prevents concurrent and late replays even if the approved command fails', async () => {
  const run = vi.fn(async () => { throw Error('merge rejected'); });
  const { cli, invoke, archive, start, resolve } = await decisionSetup(run);
  cli.claim(owner, 'start', 'merge');
  await invoke('gh.pr.merge', { repo: 'test/demo', number: 4, method: 'squash' }, 'start');
  archive('start');
  const [item] = await start('confirm');
  const attempts = await Promise.allSettled([resolve(item.id, 'confirm'), resolve(item.id, 'confirm')]);
  expect(attempts.map(item => item.status)).toEqual(['rejected', 'rejected']);
  expect(await start('later')).toMatchObject([{ status: 'approved' }]);
  expect(run).toHaveBeenCalledOnce();
});

it('does not approve twice when two children reword the same approval', async () => {
  const run = vi.fn(async () => 'approved');
  const { invoke } = await setup(run);
  const target = { repo: 'test/demo', number: 5 };
  await invoke('gh.pr.approve', { ...target, body: 'LGTM' }, 'one');
  await expect(invoke('gh.pr.approve', { ...target, body: 'Looks good' }, 'one')).rejects.toThrow('Invocation conflict');
  expect(run).toHaveBeenCalledOnce();
});

it.each([true, false])('keeps ordinary replies on the parent even with reminders (listed=%s)', async listed => {
  const { cli, invoke } = await setup();
  if (listed) await invoke('workflow.create', reviewFlow, 'create');
  const requested: string[] = [];
  const conversation = new PiConversation(crypto.randomUUID(), fixtureStream(({ tools }) => {
    expect(tools.map(item => item.function.name).sort()).toEqual(listed ? ['delegate_skill', 'workflow_list'] : ['workflow_list']);
    return fixtureText('普通回复');
  }));
  try {
    const result = await conversation.run({ requestId: 'hello', text: '你好', persona: 'test',
      sessionScope: { source: member.source, conversationId: member.conversationId },
      extraChildTools: [{ name: 'set_reminder', execute: vi.fn() } as never],
      config: { model: 'fixture', apiKey: 'fixture' }, deliver: vi.fn(),
      openSession: async () => ({
        invoke: (input: { command: string }) => {
          requested.push(input.command);
          return cli.invoke(input, member);
        }, close: async () => {},
      }) as never });
    expect(result.text).toBe('普通回复');
    expect(requested).toEqual(['commands.list', 'workflow.list']);
  } finally { conversation.dispose(); }
});

it.each([true, false])('delivers the parent review outcome to the originating member channel (allowed=%s)', async allowed => {
  const repo = 'test/demo';
  const run = vi.fn(async (_program: string, args: string[]) => args[0] === 'repo' ? repo : 'submitted');
  const { cli, invoke, root } = await setup(run);
  await invoke('workflow.create', reviewFlow, 'save');
  run.mockClear();
  const commands: string[] = [];
  const deliver = vi.fn(async () => {});
  let dispatched = false;
  let reviewed = false;
  const conversation = new PiConversation(crypto.randomUUID(), fixtureStream(async ({ tools, messages }) => {
    const names = tools.map(tool => tool.function.name);
    const receipt = [...messages].reverse().find(message => message.role === 'toolResult');
    const result = JSON.stringify(receipt?.content ?? []);
    if (names.includes('workflow_list')) {
      expect(names).not.toContain('gh_pr_review');
      if (!dispatched) {
        dispatched = true;
        expect(JSON.stringify(messages)).toContain(reviewFlow.description);
        expect(JSON.stringify(messages)).not.toContain(reviewFlow.body);
        return fixtureCall('delegate_skill', { workflow: 'review', task: 'Review test/demo PR 9' });
      }
      if (result.includes('review accepted')) return fixtureText('Parent: review posted');
      if (result.includes('review refused')) return fixtureText('Parent: cannot review');
      return fixtureText('Parent: pending');
    }
    expect(names).toEqual(['gh_pr_review']);
    if (!reviewed) {
      reviewed = true;
      expect(JSON.stringify(messages)).toContain(reviewFlow.body);
      if (!allowed) await invoke('workflow.delete', { name: 'review' }, 'remove');
      return fixtureCall('gh_pr_review', { repo, number: 9, body: 'Please add tests', event: 'request-changes' });
    }
    return fixtureText(receipt?.isError ? 'review refused' : result.includes('submitted') ? 'review accepted' : 'unknown');
  }));
  const sessionScope = { source: member.source, conversationId: member.conversationId, senderId: member.senderId };
  try {
    await conversation.run({ requestId: 'member-review', text: 'Review PR 9', persona: 'test', deliver, sessionScope,
      config: { model: 'fixture', apiKey: 'fixture' },
      openSession: async () => ({
        claim: (id: string, body: string, kind?: import('../../shared/cli/contracts').CommandTurnKind) => cli.claim(member, id, body, kind),
        invoke: (input: { command: string }) => {
          commands.push(input.command);
          return cli.invoke(input, member);
        }, close: async () => {},
      }) as never });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String),
      allowed ? 'Parent: review posted' : 'Parent: cannot review', expect.objectContaining({ sessionScope })));
    expect(commands.filter(name => name !== 'commands.list')).toEqual(['workflow.list', 'gh.pr.review', 'workflow.list']);
    expect(fs.existsSync(path.join(root, 'protected/skills/review'))).toBe(allowed);
    expect(run).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(run.mock.calls[0][1]).toEqual(['pr', 'review', '9', '--repo', 'github.com/test/demo', '--request-changes', '--body', 'Please add tests']);
  } finally { conversation.dispose(); }
});

it.each([
  [privateOwner, 'gh.repo.search', { query: 'demo' }, 'test/demo'],
  [owner, 'workflow.create', reviewFlow, 'review'],
  [privateOwner, 'workflow.import', { path: 'external.md' }, 'review'],
  [privateOwner, 'workflow.update', { ...reviewFlow, body: 'Revised workflow.' }, 'review'],
  [owner, 'workflow.delete', { name: 'review' }, 'deleted'],
  [privateOwner, 'gh.pr.approve', { repo: 'test/demo', number: 5 }, 'approved'],
  [owner, 'git.push', { remote: 'origin', branch: 'main' }, 'pushed'],
] as const)('delivers owner result through the parent for %s %s', async (context, command, args, marker) => {
  const { cli, root } = await setup(async (_program, argv, cwd) => {
    switch (argv[0]) {
      case 'search': return JSON.stringify([{ fullName: 'test/demo' }]);
      case 'repo': return 'test/demo';
      case 'pr':
        expect(argv).toEqual(['pr', 'review', '5', '--repo', 'github.com/test/demo', '--approve']);
        return 'approved';
      case 'rev-parse': return cwd!;
      case 'remote': return 'origin';
      case 'push': return 'pushed';
      default: throw Error('Unexpected command');
    }
  });
  const deliver = vi.fn(async () => {});
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  if (command === 'workflow.import') {
    const { body, ...metadata } = reviewFlow;
    fs.writeFileSync(path.join(root, 'external.md'), '---\n' + JSON.stringify(metadata) + '\n---\n' + body);
  }
  if (command === 'workflow.update' || command === 'workflow.delete') {
    await cli.invoke({ command: 'workflow.create', args: reviewFlow, issuedAt: Date.now(), invocationId: crypto.randomUUID() }, owner);
  }
  const tool = command.replaceAll('.', '_');
  const commands: string[] = [];
  let dispatched = false;
  const conversation = new PiConversation(crypto.randomUUID(), fixtureStream(({ tools, messages }) => {
    const names = tools.map(item => item.function.name);
    const receipt = [...messages].reverse().find(item => item.role === 'toolResult');
    const result = JSON.stringify(receipt?.content);
    if (names.includes('delegate_skill')) {
      expect(names).not.toContain(tool);
      if (!dispatched) {
        dispatched = true;
        return fixtureCall('delegate_skill', { task: 'Handle request' });
      }
      return fixtureText(result?.includes('child ' + marker) ? 'parent ' + marker : 'pending');
    }
    expect(names).toContain(tool);
    if (!receipt) return fixtureCall(tool, command === 'git.push' ? { ...args, path: work } : args);
    return fixtureText(result.includes(marker) && !receipt.isError ? 'child ' + marker : 'failed');
  }));
  const sessionScope = { source: context.source, conversationId: context.conversationId, ...(!context.local ? { verifiedPrivateOwner: true as const } : {}) };
  try {
    await conversation.run({ requestId: 'owner-request', text: 'Handle request', persona: 'test', deliver, sessionScope,
      config: { model: 'fixture', apiKey: 'fixture' }, openSession: async () => ({
        claim: (id: string, body: string, kind?: import('../../shared/cli/contracts').CommandTurnKind) => cli.claim(context, id, body, kind),
        invoke: (input: { command: string }) => {
          commands.push(input.command);
          return cli.invoke(input, context);
        }, close: async () => {},
      }) as never });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), 'parent ' + marker, expect.objectContaining({ sessionScope })));
    expect(commands.filter(name => name !== 'commands.list')).toEqual([command]);
    const directory = path.join(root, 'protected/skills/review');
    if (command === 'workflow.delete') expect(fs.existsSync(directory)).toBe(false);
    else if (command.startsWith('workflow.')) {
      const saved = fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8');
      for (const value of ['review', 'group', 'gh.pr.review', 'test/demo', command === 'workflow.update' ? 'Revised workflow.' : reviewFlow.body]) {
        expect(saved).toContain(value);
      }
    }
  } finally { conversation.dispose(); }
});

it('carries a merge confirmation through two parent turns, child claims and delivery', async () => {
  const run = vi.fn(async () => 'merged');
  const { cli, archive } = await decisionSetup(run);
  const deliver = vi.fn(async (id: string) => { archive(id); });
  const target = { repo: 'test/demo', number: 3, method: 'merge' };
  const phrase = '是否合并 test/demo 的 PR 3？';
  let dispatched = false;
  let called = false;
  let approved = false;
  const conversation = new PiConversation(crypto.randomUUID(), fixtureStream(({ tools, messages }) => {
    const names = tools.map(tool => tool.function.name);
    const text = JSON.stringify(messages);
    if (names.includes('delegate_skill')) {
      expect(names).not.toContain('gh_pr_merge');
      if (approved) {
        if (text.includes('merged')) return fixtureText('已合并');
        expect(names).toContain('decision_resolve');
        const user = [...messages].reverse().find(item => item.role === 'user');
        const metadata = JSON.parse((user?.content as { text: string }[])[0].text.split('\n')[0].slice('[消息元数据] '.length));
        return fixtureCall('decision_resolve', { id: metadata.decisions[0].id, approved: true });
      }
      if (!dispatched) {
        dispatched = true;
        return fixtureCall('delegate_skill', { task: '合并 test/demo 的 PR 3' });
      }
      return fixtureText(text.includes('merged') ? '已合并' : text.includes('尚未执行') ? phrase : '处理中');
    }
    expect(names).toContain('gh_pr_merge');
    if (!called) {
      called = true;
      return fixtureCall('gh_pr_merge', target);
    }
    const receipt = [...messages].reverse().find(message => message.role === 'toolResult');
    const result = JSON.stringify(receipt?.content ?? []);
    return fixtureText(result.includes('pending') ? '尚未执行 ' + phrase : result.includes('merged') ? 'merged' : '失败');
  }));
  async function send(requestId: string, text: string) {
    dispatched = false;
    called = false;
    return conversation.run({ requestId, text, presenceLine: '眼前状态：微笑', persona: '测试', deliver,
      config: { model: 'fixture', apiKey: 'fixture' }, openSession: async () => ({
        claim: (id: string, body: string, kind?: import('../../shared/cli/contracts').CommandTurnKind) => cli.claim(owner, id, body, kind),
        invoke: (input: unknown) => cli.invoke(input, owner), close: async () => {},
      }) as never });
  }
  try {
    await send('first', '合并 test/demo 的 PR 3');
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.any(String), phrase, expect.anything()));
    expect(run).not.toHaveBeenCalled();
    approved = true;
    expect((await send('second', '同意')).text).toBe('已合并');
    expect(run).toHaveBeenCalledOnce();
  } finally { conversation.dispose(); }
});

it.each([
  ['git.push', { remote: 'origin', branch: 'main', force: 'force' }, ['push', '--force', 'origin', 'HEAD:refs/heads/main']],
  ['git.push', { remote: 'origin', branch: 'main', force: 'force-with-lease' }, ['push', '--force-with-lease', 'origin', 'HEAD:refs/heads/main']],
  ['git.reset', { mode: 'hard', revision: 'HEAD' }, ['reset', '--hard', 'HEAD']],
  ['git.clean', {}, ['clean', '-fd']],
  ['git.branch.delete', { branch: 'obsolete' }, ['branch', '-D', '--', 'obsolete']],
  ['git.rebase', { upstream: 'main' }, ['rebase', 'main']],
] as const)('requires a matching second user turn before %s %j', async (command, options, expected) => {
  const writes: string[][] = [];
  const { root, cli, invoke, archive, start, resolve } = await decisionSetup(async (_program, args, cwd) => {
    if (args[0] === 'rev-parse') return cwd!;
    if (args[0] === 'remote') return 'origin';
    writes.push(args);
    return 'done';
  });
  const directory = path.join(root, 'work');
  fs.mkdirSync(directory);
  const target = { path: directory, ...options };
  cli.claim(privateOwner, 'one', command);
  const receipt = await invoke(command, target, 'one', privateOwner);
  expect(receipt).toMatchObject({ status: 'pending', decision: { command, originRequestId: 'one' } });
  archive('one', privateOwner);
  expect(writes).toEqual([]);
  const [item] = await start('two', privateOwner);
  await resolve(item.id, 'two', true, privateOwner);
  expect(writes).toEqual([expected]);
});

it('commits, pushes to a disposable bare remote and pulls into a second repository', async () => {
  const { invoke, root } = await setup();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '--bare', '-b', 'main', 'remote');
  for (const folder of ['first', 'second']) {
    git('init', '-q', '-b', 'main', folder);
    git('-C', folder, 'remote', 'add', 'origin', path.join(root, 'remote'));
  }
  const first = path.join(root, 'first');
  git('-C', first, 'config', 'user.email', 'tester@example.invalid');
  git('-C', first, 'config', 'user.name', 'Fixture');
  git('-C', first, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(first, 'demo.txt'), 'demo');
  git('-C', first, 'add', 'demo.txt');
  expect(await invoke('git.diff', { path: first, staged: true }, 'diff')).toMatchObject({ output: expect.stringContaining('+demo') });
  await invoke('git.commit', { path: first, message: 'fixture' }, 'commit');
  const remote = { remote: 'origin', branch: 'main' };
  await invoke('git.push', { path: first, ...remote }, 'push');
  await invoke('git.pull', { path: path.join(root, 'second'), ...remote }, 'pull');
  expect(git('-C', 'second', 'rev-parse', 'HEAD')).toBe(git('-C', 'first', 'rev-parse', 'HEAD'));
}, 30000);
