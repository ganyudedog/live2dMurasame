import { CliService } from '../electron/modules/cli/service/CliService';
import { z } from 'zod';
import { MessageDecisions } from '../electron/modules/cli/service/MessageDecisions';
import { ToolConversationService } from '../electron/modules/cli/service/ToolConversationService';
import { JsonToolConversationRepository } from '../electron/modules/cli/infrastructure/JsonToolConversationRepository';
import { CallStore } from '../electron/modules/cli/infrastructure/CallStore';
import { registerCoreQueryCommands } from '../electron/modules/cli/infrastructure/commands/registerCoreQueryCommands';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { appendModelMemoryConversation, loadModelMemoryDocuments, loadRecentModelMemoryTurns, recallModelMemoryEpisodes } from '../electron/dao/modelMemoryDao.ts';
import { createDefaultConversationExecutor } from '../src/app/modules/plugin/hosts/ai/createConversationExecutor';
import { ConversationScheduler } from '../src/app/modules/plugin/hosts/ai/ConversationScheduler';
import { LlmService } from '../src/app/modules/ai/modules/llm/service/LlmService';
import { LogService } from '../src/app/shared/logging/LogService';
import { openCommandSession } from '../src/app/shared/electron/commandSession';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { isReady: () => true, getPath: () => state.dir } }));
const complete = vi.hoisted(() => vi.fn());
vi.mock('@earendil-works/pi-ai/api/openai-completions', async () => { const { fixtureStream } = await import('./piModelFixture'); return { stream: fixtureStream(complete) }; });
import { fixtureCall, fixtureText } from './piModelFixture';

it('passes a private QQ fact to the Feishu and desktop model prompts and excludes it from a group prompt', async () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-memory-'));
  const modelPath = path.join(state.dir, 'character');
  fs.mkdirSync(modelPath);
  const snapshot = { activeModelPath: modelPath, globalModelConfig: { apiKey: 'fixture',
    llmModels: [{ id: 'model', efforts: [], probedAt: 1 }] }, modelConfig: { actions: [] } };
  const store = new CallStore(path.join(state.dir, 'calls.json'));
  const cli = new CliService(store, { read: () => ['plugin:qq', 'plugin:feishu'] });
  const conversations = new ToolConversationService(new JsonToolConversationRepository(path.join(state.dir, 'conversations')));
  cli.register('web.search', { audience: 'skill', description: 'search', schema: z.object({ query: z.string() }), execute: vi.fn() });
  registerCoreQueryCommands(cli, {
    live2dEnvironmentService: { snapshot: () => ({ activeModelPath: modelPath }) },
    modelEnvironmentService: { loadRecentMemoryTurns: loadRecentModelMemoryTurns, recallMemoryEpisodes: recallModelMemoryEpisodes,
      getMemory: loadModelMemoryDocuments },
  }, conversations, new MessageDecisions(store));
  vi.stubGlobal('window', { MemoryAPI: {
    get: async () => loadModelMemoryDocuments(modelPath),
    appendConversation: async input => appendModelMemoryConversation(modelPath, input),
    loadRecentTurns: async input => loadRecentModelMemoryTurns(modelPath, input),
    recallEpisodes: async input => recallModelMemoryEpisodes(modelPath, input),
  }, CliAPI: {
    open: async scope => scope,
    invoke: async (scope, request) => cli.invoke(request, { ...scope, local: scope.source === 'local', owner: scope.source }),
    close: async () => {}, claim: async () => ({}), finish: async () => {}, reply: async () => {}, compact: async () => true,
  } });
  const fact = '编号青禾七九';
  function history() {
    return JSON.stringify(complete.mock.calls.at(-1)?.[0]?.messages ?? []);
  }
  complete.mockImplementation(async body => {
    const lastUser = body.messages.findLastIndex(message => message.role === 'user');
    if (!body.messages.slice(lastUser + 1).some(message => message.role === 'toolResult')) return fixtureCall('memory_history', {}, crypto.randomUUID());
    return fixtureText(JSON.stringify(body.messages).includes(fact) ? fact : '收到');
  });
  const log = new LogService({ windowKind: 'pet', startedAt: 0, configSnapshot: null });
  const scheduler = new ConversationScheduler(createDefaultConversationExecutor(snapshot, log));
  const desktop = new LlmService({ getConfigSnapshot: () => snapshot,
    openCommands: () => openCommandSession({ source: 'local', conversationId: 'desktop' }) });
  async function ask(platform, scope, id, senderId, text, requestId, isOwner) {
    const channel = scheduler.openChannel({ source: 'plugin:' + platform, conversationId: platform, interaction: { mode: 'queue' } });
    const response = new Promise(resolve => channel.onResponse(value => { if (['done','error'].includes(value.status)) resolve(value); }));
    expect(channel.sendText({ requestId, conversationId: id, isOwner, sender: { id: senderId },
      memoryArchive: { platform, scope, id }, ...(isOwner ? { personalMemory: { userText: text } } : {}), text }).accepted).toBe(true);
    try { return await response; } finally { channel.dispose(); }
  }
  try {
    expect(await ask('qq','private','room1','qq-owner',fact,'original',true)).toMatchObject({ status: 'done' });
    expect(await ask('feishu','private','room2','fs-owner','编号是什么','followup',true)).toMatchObject({ text: fact });
    expect(history()).toContain(fact);
    expect(history()).toContain('qq-owner');
    expect(history()).toContain('qq');
    const result = await desktop.ask('再说一下编号', { requestId: 'desktop', model: 'model', trace: { record() {} } });
    expect(result.ok).toBe(true);
    expect(history()).toContain(fact);
    expect(await ask('qq','group','room3','guest','编号是什么','group',false)).toMatchObject({ text: '收到' });
    expect(JSON.stringify(complete.mock.lastCall[0].messages)).not.toContain(fact);
    const scope = { source: 'plugin:live2d.feishu', conversationId: 'room2', senderId: 'fs-owner' };
    conversations.claim(scope, 'ticket', '今日资讯');
    conversations.operation(scope, 'ticket', { command: 'web.search', invocationId: 'search', status: 'succeeded', args: '{"query":"sculta"}' });
    conversations.finish(scope, 'ticket');
    appendModelMemoryConversation(modelPath, { archive: { platform: 'feishu', scope: 'private', id: 'room2' },
      requestId: 'ticket', conversationId: 'room2', sender: { id: 'fs-owner' }, isOwner: true, userText: '任务结算', assistantText: '文档已创建' });
    const lookup = (command, owner, args) => cli.invoke({ command, args, invocationId: crypto.randomUUID(), issuedAt: Date.now() },
      { source: 'plugin:qq', conversationId: 'room3', senderId: owner ? 'qq-owner' : 'guest', local: false, owner: 'remote',
        verifiedPrivateOwner: owner, memoryArchive: { platform: 'qq', scope: 'group', id: 'room3' } });
    for (const name of ['memory.history', 'tools.history']) {
      expect(JSON.stringify(await lookup(name, true, {}))).not.toContain('sculta');
      expect(JSON.stringify(await lookup(name, false, { query: 'sculta' }))).not.toContain('sculta');
      expect((await lookup(name, true, { query: 'sculta' })).text).toContain('sculta');
    }
  } finally {
    desktop.dispose();
    scheduler.dispose();
    vi.unstubAllGlobals();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});
