import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { appendModelMemoryConversation, loadModelMemoryDocuments, loadRecentModelMemoryTurns, recallModelMemoryEpisodes } from '../electron/dao/modelMemoryDao.ts';
import { createDefaultConversationExecutor } from '../src/app/modules/plugin/hosts/ai/createConversationExecutor';
import { ConversationScheduler } from '../src/app/modules/plugin/hosts/ai/ConversationScheduler';
import { LlmService } from '../src/app/modules/ai/modules/llm/service/LlmService';
import { LogService } from '../src/app/shared/logging/LogService';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { isReady: () => true, getPath: () => state.dir } }));
const complete = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({ default: class { chat = { completions: { create: complete } }; } }));

it('passes a private QQ fact to the Feishu and desktop model prompts and excludes it from a group prompt', async () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-memory-'));
  const modelPath = path.join(state.dir, 'character');
  fs.mkdirSync(modelPath);
  const snapshot = { activeModelPath: modelPath, globalModelConfig: { apiKey: 'fixture',
    llmModels: [{ id: 'model', efforts: [], probedAt: 1 }] }, modelConfig: { actions: [] } };
  vi.stubGlobal('window', { MemoryAPI: {
    get: async () => loadModelMemoryDocuments(modelPath),
    appendConversation: async input => appendModelMemoryConversation(modelPath, input),
    loadRecentTurns: async input => loadRecentModelMemoryTurns(modelPath, input),
    recallEpisodes: async input => recallModelMemoryEpisodes(modelPath, input),
  } });
  const fact = '编号青禾七九';
  function history() {
    const prompt = complete.mock.lastCall[0].messages.at(-1).content;
    const json = prompt.match(/历史对话归档[^\n]*\n([^\n]+)/)?.[1];
    return json ? JSON.parse(json) : [];
  }
  complete.mockImplementation(async body => {
    const known = history().some(item => item.role === 'user' && item.content.includes(fact));
    const content = JSON.stringify({ sentences: [{ display_text: known ? fact : '收到' }] });
    return body.stream ? [{ choices: [{ delta: { content } }] }] : { choices: [{ message: { content } }] };
  });
  const log = new LogService({ windowKind: 'pet', startedAt: 0, configSnapshot: null });
  const scheduler = new ConversationScheduler(createDefaultConversationExecutor(snapshot, log));
  const desktop = new LlmService({ getConfigSnapshot: () => snapshot });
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
    const original = rows => rows.filter(item => item.role === 'user' && item.content.includes(fact));
    expect(original(history())).toHaveLength(1);
    expect(original(history())[0].content).toContain('qq-owner');
    expect(original(history())[0].content).toContain('qq/private');
    const result = await desktop.ask('再说一下编号', { requestId: 'desktop', model: 'model', trace: { record() {} } });
    expect(result.ok).toBe(true);
    expect(original(history())).toHaveLength(1);
    expect(await ask('qq','group','room3','guest','编号是什么','group',false)).toMatchObject({ text: '收到' });
    expect(JSON.stringify(complete.mock.lastCall[0].messages)).not.toContain(fact);
  } finally {
    desktop.dispose();
    scheduler.dispose();
    vi.unstubAllGlobals();
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});
