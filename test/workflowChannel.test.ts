import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { fixtureCall, fixtureStream, fixtureText } from './piModelFixture';
import { CoreConversations } from '../src/app/modules/ai/modules/llm/infrastructure/CoreConversations';
import { editWorkflow } from '../electron/interface/ipc/workflowEditor';
import { registerCliIpc } from '../electron/interface/ipc/registerCliIpc';
import { CliService } from '../electron/modules/cli/service/CliService';
import { CallStore } from '../electron/modules/cli/infrastructure/CallStore';
import { PiFileAccess } from '../electron/modules/cli/infrastructure/PiFileAccess';
import { loadWorkflow, registerWorkflowCommands } from '../electron/modules/cli/infrastructure/commands/registerWorkflowCommands';
import { SkillDirectory } from '../electron/modules/cli/infrastructure/SkillDirectory';
import { ConversationScheduler } from '../src/app/modules/plugin/hosts/ai/ConversationScheduler';
import { createDefaultConversationExecutor } from '../src/app/modules/plugin/hosts/ai/createConversationExecutor';

const stream = vi.hoisted(() => vi.fn());
vi.mock('@earendil-works/pi-ai/api/openai-completions', () => ({ stream }));
afterEach(() => vi.unstubAllGlobals());

it('shares a verified owner across channels without sharing request receipts or redirecting child results', async () => {
  const conversations = new CoreConversations();
  const desktop = { source: 'local', conversationId: 'desktop' };
  const qq = { source: 'plugin:qq', conversationId: 'group', senderId: '123', verifiedPrivateOwner: true };
  const feishu = { source: 'plugin:feishu', conversationId: 'dm', senderId: 'abc', verifiedPrivateOwner: true };
  const runtime = conversations.get('pet', desktop);
  const other = conversations.get('pet', feishu);
  expect(conversations.get('pet', qq)).toBe(runtime);
  expect(other).toBe(runtime);
  expect(conversations.get('pet', { ...qq, verifiedPrivateOwner: false })).not.toBe(runtime);
  expect(conversations.get('other', desktop)).not.toBe(runtime);
  const catalog = [{ name: 'files.read', audience: 'skill', description: 'read', skill: ['files'],
    parameters: { type: 'object', properties: {} } }];
  const turn = { requestId: 'same-id', persona: '角色', config: { model: 'fixture', apiKey: 'fixture' },
    openSession: async () => ({ invoke: async () => catalog, close: async () => {} }) as never };
  const original = vi.fn(async () => {});
  const second = vi.fn(async () => {});
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const child = vi.fn(async () => { await gate; return fixtureText('child result'); });
  stream.mockImplementation(fixtureStream(({ messages, tools }) => {
    if (!tools.some(tool => tool.function.name === 'delegate_skill')) return child();
    const receipt = messages.find(item => item.role === 'toolResult');
    if (!receipt) return fixtureCall('delegate_skill', { task: '核对仓库' });
    const data = JSON.stringify(receipt.content);
    if (data.includes('child result')) return fixtureText('已核对');
    return fixtureText(data.includes('reused') ? '复用' : '已派工');
  }));
  try {
    const first = await runtime.run({ ...turn, text: '开始', sessionScope: qq, deliver: original });
    expect(first.text).toBe('已派工');
    const next = await other.run({ ...turn, text: '继续', sessionScope: feishu, deliver: second });
    expect(next.text).toBe('复用');
    const messages = other.agent.state.messages;
    expect(JSON.stringify(messages.find(item => item.role === 'user'))).toContain('plugin:qq');
    expect(messages.find(item => item.role === 'toolResult')).toMatchObject({
      details: { reused: true, resultChannel: { source: 'plugin:qq', conversationId: 'group' } },
    });
    release();
    await vi.waitFor(() => expect(original).toHaveBeenCalledWith(expect.any(String), '已核对',
      expect.objectContaining({ sessionScope: qq })));
    expect(second).not.toHaveBeenCalled();
    expect(child).toHaveBeenCalledOnce();
    const executor = createDefaultConversationExecutor({} as never, {} as never, { conversations });
    executor.dispose?.();
    expect(conversations.get('pet', desktop)).toBe(runtime);
    stream.mockImplementation(fixtureStream(() => fixtureText('桌面可用')));
    await expect(runtime.run({ ...turn, sessionScope: desktop, text: '你好', deliver: second }))
      .resolves.toMatchObject({ text: '桌面可用' });
  } finally {
    release();
    conversations.dispose();
  }
});

it('routes owner setup, member dispatch and ordinary chat through inbox, bound IPC and the original channel', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-channel-'));
  const conversationId = 'qq:group:123';
  const source = 'plugin:example';
  const directory = new SkillDirectory(root);
  const cli = new CliService(new CallStore(path.join(root, 'calls.json')), { read: () => [source], write: vi.fn() }, undefined, undefined, directory);
  registerWorkflowCommands(cli, directory, new PiFileAccess(() => ({ roots: [], denied: [root] })));
  const write = vi.fn(() => ({ accepted: true, ok: true }));
  cli.registerExternal('documents', 'document.append', { skill: 'documents', description: 'append feedback',
    schema: z.strictObject({ target: z.string(), note: z.string() }), execute: write });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const release = registerCliIpc({ cli, ipcMain: {
    handle: (key: string, fn: (...args: unknown[]) => unknown) => handlers.set(key, fn),
    removeHandler: (key: string) => handlers.delete(key),
  } as unknown as IpcMain });
  const event = { senderFrame: { url: 'app://desktop' }, sender: { id: 1, once: vi.fn() } };
  const invoke = vi.spyOn(cli, 'invoke');
  const methods = ['open', 'claim', 'invoke', 'finish', 'reply', 'close'];
  vi.stubGlobal('window', { CliAPI: Object.fromEntries(methods.map(method => [method,
    async (...args: unknown[]) => handlers.get('cli:' + method)!(event, ...args)])) });
  const trace = { record: vi.fn(), end: vi.fn(), fail: vi.fn() };
  const execute = createDefaultConversationExecutor({ globalModelConfig: {
    llmModels: [{ id: 'fixture', efforts: ['low'], effortsSource: 'probe', probedAt: 1 }], apiKey: 'fixture',
  } } as never, { contextRegistry: { register: () => ({ beginTrace: () => trace, dispose: vi.fn() }) } } as never);
  const scheduler = new ConversationScheduler(execute);
  const report = vi.fn(async () => ({ accepted: true as const }));
  const channel = scheduler.openChannel({ source, conversationId: 'bridge', interaction: { mode: 'queue' }, deliverReport: report });
  const response = vi.fn();
  channel.onResponse(response);
  const definition = { name: 'feedback', description: '收集反馈', scope: { channels: [conversationId] },
    commands: ['document.append'], constraints: { 'document.append': { target: 'fixed' } }, body: '记录到指定文档' };
  let phase = 'save';
  stream.mockImplementation(fixtureStream(({ messages, tools }) => {
    const names = tools.map(item => item.function.name);
    const result = [...messages].reverse().find(item => item.role === 'toolResult');
    if (names.includes('workflow_list')) {
      if (phase === 'chat') return fixtureText('你好');
      if (!result) return fixtureCall('delegate_skill', { reasoningEffort: 'low', ...(phase === 'save'
        ? { task: '保存工作流' } : { task: '记录反馈', workflow: 'feedback' }) });
      const content = result.content[0];
      if (content.type !== 'text') throw Error('Expected a dispatch receipt');
      const latest = JSON.parse(content.text).settlements?.at(-1);
      const status = latest?.commands?.at(-1)?.status;
      if (latest?.commands?.length === 0) return fixtureText('没有执行记录');
      if (status === 'not-executed') return fixtureText('未执行');
      if (status === 'failed') return fixtureText('记录失败');
      if (status === 'returned' && latest.detail.includes('child saved')) return fixtureText('已保存');
      if (status === 'returned' && latest.detail.includes('child appended')) return fixtureText('反馈已记录');
      return fixtureText('处理中');
    }
    const ticket = JSON.stringify(messages.find(message => message.role === 'user')?.content);
    expect(ticket).toContain(conversationId);
    expect(ticket).toContain(source);
    expect(ticket).toContain('bridge');
    if (phase === 'save') return result ? fixtureText(result.isError ? 'failed' : 'child saved')
      : fixtureCall('workflow_create', { ...definition, scope: { channels: ['current'] } });
    expect(names).toEqual(['document_append']);
    if (phase === 'empty') return fixtureText('child appended');
    if (phase === 'offline' && result) {
      const content = result.content[0];
      if (content.type !== 'text') throw Error('Expected a command receipt');
      expect(JSON.parse(content.text)).toEqual({ executed: true, result: { ok: false, error: 'offline' },
        skills: [{ name: 'review', body: 'read-state-before-retry' }] });
      return fixtureText('child appended');
    }
    if (result && JSON.stringify(result.content).includes('review-before-write') && phase !== 'blocked') {
      return fixtureCall('document_append', { target: 'fixed', note: '反馈' }, 'second');
    }
    return result ? fixtureText(result.isError ? 'failed' : 'child appended') : fixtureCall('document_append', { target: 'fixed', note: '反馈' });
  }));
  try {
    for (const [id, text, reply] of [['save', '保存工作流', '已保存'], ['empty', '记录反馈', '没有执行记录'], ['blocked', '记录反馈', '未执行'], ['failure', '记录反馈', '记录失败'], ['collect', '记录反馈', '反馈已记录'], ['offline', '记录反馈', '记录失败'], ['chat', '你好', '你好']]) {
      phase = id;
      write.mockClear();
      if (phase === 'failure') write.mockReturnValueOnce({ accepted: false, ok: false });
      if (phase === 'offline') {
        const previous = directory.source('review');
        editWorkflow(directory, cli, { action: 'save', key: 'review', previous,
          source: previous.replace('execute: false', 'execute: true').replace('review-before-write', 'read-state-before-retry') });
        write.mockImplementationOnce(() => { throw Error('offline'); });
      }
      invoke.mockClear();
      expect(channel.sendText({ requestId: id, conversationId, text, sender: { id: id === 'save' ? 'owner' : 'member' }, isOwner: id === 'save' }).accepted).toBe(true);
      await vi.waitFor(() => {
        expect(trace.fail.mock.calls).toEqual([]);
        expect(id === 'chat' ? response : report).toHaveBeenCalledWith(expect.objectContaining({ requestId: id, conversationId, text: reply }));
      });
      const calls = invoke.mock.calls.map(([input]) => input as { command: string; workflow?: string; requestId?: string; invocationId: string });
      if (id === 'save') {
        expect(calls.some(call => call.command === 'workflow.create')).toBe(true);
        expect(loadWorkflow(new SkillDirectory(root), 'feedback', { source, conversationId, owner: 'member', local: false })).toEqual(definition);
        expect(() => loadWorkflow(directory, 'feedback', { source, conversationId: 'qq:group:456', owner: 'member', local: false })).toThrow('未授权');
        expect(write).not.toHaveBeenCalled();
        editWorkflow(directory, cli, { action: 'save', key: 'review', previous: null,
          source: '---\nname: review\nmount: [{command: document.append, execute: false}]\n---\nreview-before-write' });
      } else if (id === 'empty') {
        expect(calls.some(call => call.command === 'document.append')).toBe(false);
        expect(write).not.toHaveBeenCalled();
      } else if (id === 'blocked') {
        expect(calls.find(call => call.command === 'document.append')?.requestId).toBeTruthy();
        expect(write).not.toHaveBeenCalled();
      } else if (id === 'offline') {
        expect(write).toHaveBeenCalledOnce();
      } else if (id === 'collect' || id === 'failure') {
        const attempts = calls.filter(call => call.command === 'document.append');
        expect(attempts).toHaveLength(2);
        expect(attempts[0].requestId).toBe(attempts[1].requestId);
        expect(attempts[0].invocationId).not.toBe(attempts[1].invocationId);
        expect(calls).toEqual(expect.arrayContaining([expect.objectContaining({ command: 'document.append', workflow: 'feedback' })]));
        expect(write).toHaveBeenCalledOnce();
      } else {
        expect(calls.map(call => call.command)).toEqual(['commands.list', 'workflow.list']);
        expect(response).toHaveBeenCalledWith(expect.objectContaining({ requestId: id, text: reply, status: 'done' }));
      }
    }
    const member = { source, conversationId, owner: 'member', local: false };
    const owner = { ...member, owner: 'owner', verifiedPrivateOwner: true };
    const save = (command: string, channels: string[]) => ({ command, invocationId: crypto.randomUUID(), issuedAt: Date.now(),
      args: { ...definition, scope: { channels } } });
    await expect(cli.invoke(save('workflow.create', ['current']), member)).rejects.toThrow('Command unavailable');
    await expect(cli.invoke(save('workflow.update', ['current']), { ...owner, conversationId: '*' })).rejects.toThrow('当前会话标识无效');
    const other = 'qq:group:456';
    await expect(cli.invoke(save('workflow.update', ['current', other]), owner)).resolves.toMatchObject({
      scope: { channels: [conversationId, other] },
    });
    expect(loadWorkflow(directory, 'feedback', { ...member, conversationId: other }).scope.channels).toEqual([conversationId, other]);
  } finally {
    scheduler.dispose();
    release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
