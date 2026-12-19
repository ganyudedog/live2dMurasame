import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallStore } from '../electron/modules/cli/infrastructure/CallStore';
import { PiFileAccess } from '../electron/modules/cli/infrastructure/PiFileAccess';
import { SkillDirectory } from '../electron/modules/cli/infrastructure/SkillDirectory';
import { registerKnowledgeCommands } from '../electron/modules/cli/infrastructure/commands/registerKnowledgeCommands';
import { CliService } from '../electron/modules/cli/service/CliService';
import type { CommandContext } from '../electron/modules/cli/service/commandTypes';
import { runCoreAgent } from '../src/app/modules/ai/modules/llm/application/coreAgent';
import { ConversationInbox } from '../src/app/modules/ai/modules/llm/infrastructure/ConversationInbox';
import { PiConversation } from '../src/app/modules/ai/modules/llm/infrastructure/PiConversation';
import type { CommandRequest, CommandSession } from '../shared/cli/contracts';
import { fixtureCall, fixtureStream, fixtureText } from './piModelFixture';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Knowledge recall pipeline (PiConversation existing session -> Core -> kb.get)', () => {
  it('reuses PiConversation session for kb.search using raw user text without attachment pollution, and hides kb tools when non-owner has 0 visible entries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-e2e-'));
    tempDirs.push(root);
    const directory = new SkillDirectory(root);
    const store = new CallStore(path.join(root, 'tasks.json'));
    const grants = { read: () => ['plugin:live2d.feishu'] } as never;
    const cli = new CliService(store, grants, undefined, undefined, directory);
    registerKnowledgeCommands(cli, directory, new PiFileAccess(() => ({ roots: [root], denied: [] })));

    const ownerCtx: CommandContext = { local: true, source: 'local', conversationId: 'desktop', owner: 'local' };
    await cli.invoke({
      command: 'kb.create',
      args: {
        name: 'alpha-backend',
        description: 'Alpha 后端服务架构与对外对接规范',
        aliases: ['Alpha', '后端中台'],
        scope: { channels: ['plugin:live2d.feishu:group-1'] },
        body: '# 架构概览\nAlpha 使用 Go + PostgreSQL。\n\n## 对外对接\n对接接口人是我，接口鉴权使用内部 JWT。',
      },
      invocationId: crypto.randomUUID(),
      issuedAt: Date.now(),
    }, ownerCtx);

    await cli.invoke({
      command: 'kb.create',
      args: {
        name: 'owner-secret',
        description: '主人内部绩效复盘',
        aliases: ['绩效复盘'],
        scope: { channels: [] },
        body: '# 机密\n仅主人可见内容。',
      },
      invocationId: crypto.randomUUID(),
      issuedAt: Date.now(),
    }, ownerCtx);

    const memberScope = { source: 'plugin:live2d.feishu', channelKey: 'feishu', conversationId: 'group-1', senderId: 'u-2' };
    const memberCtx: CommandContext = {
      local: false, source: memberScope.source, channelKey: memberScope.channelKey,
      conversationId: memberScope.conversationId, senderId: memberScope.senderId, owner: 'member:u-2',
    };

    const recordedInvokes: CommandRequest[] = [];
    const openSession = vi.fn(async (): Promise<CommandSession> => ({
      invoke: (req: CommandRequest) => {
        recordedInvokes.push(req);
        return cli.invoke(req, memberCtx);
      },
      close: async () => {},
      claim: async (requestId, text, kind, replyToRequestId) => cli.claim(memberCtx, requestId, text, kind, replyToRequestId),
      finish: async (requestId, result) => cli.finish(memberCtx, requestId, result),
      reply: async (requestId, text) => cli.reply(memberCtx, requestId, text),
      compact: async input => cli.compact(memberCtx, input),
    }));

    const inboxCliOpen = vi.fn(async () => 'unused');
    vi.stubGlobal('window', { CliAPI: { open: inboxCliOpen, invoke: vi.fn(), close: vi.fn() } });

    const seenRequests: Array<{ tools: string[]; messages: unknown[] }> = [];
    let turn = 0;
    const conversation = new PiConversation('test-kb', fixtureStream(({ tools, messages }) => {
      seenRequests.push({ tools: tools.map(t => t.function.name), messages: structuredClone(messages) });
      turn += 1;
      if (turn === 1) return fixtureCall('kb_get', { name: 'alpha-backend' }, 'call-1');
      return fixtureText('Alpha 后端服务使用 Go + PostgreSQL，对接鉴权走内部 JWT。');
    }));

    const inbox = new ConversationInbox();
    const userQuestion = '请问 Alpha 后端服务怎么对外对接？';
    const result = await inbox.enqueue({
      kind: 'user',
      requestId: 'req-1',
      source: memberScope.source,
      channelKey: memberScope.channelKey,
      conversationId: memberScope.conversationId,
      sender: { id: memberScope.senderId, displayName: '同事A' },
      isOwner: false,
      rawBody: userQuestion,
      body: `${userQuestion}\n\n【文件内容】\n${'无关附件噪音 '.repeat(800)}`,
    }, async ready => runCoreAgent({
      conversation,
      config: { apiKey: 'test', baseURL: 'http://localhost', model: 'test-model' },
      text: ready.body,
      requestId: ready.requestId,
      sender: ready.sender,
      sessionScope: memberScope,
      openSession,
      inboxItem: ready,
      deliver: async () => {},
    }));

    expect(inboxCliOpen).not.toHaveBeenCalled();
    expect(result.rawText).toContain('Go + PostgreSQL');
    expect(seenRequests).toHaveLength(2);

    // kb.search pre-fetch received ONLY raw user text without attachment content.
    const searchCall = recordedInvokes.find(item => item.command === 'kb.search');
    expect(searchCall?.args).toEqual({ query: userQuestion });

    expect(seenRequests[0].tools).toEqual(expect.arrayContaining(['kb_search', 'kb_get']));
    expect(seenRequests[0].tools).not.toContain('delegate_skill');
    expect(seenRequests[0].tools).not.toContain('kb_create');

    const serializedFirst = JSON.stringify(seenRequests[0].messages);
    expect(serializedFirst).toContain('alpha-backend');
    expect(serializedFirst).toContain('个人知识库自动摘录');
    expect(serializedFirst).not.toContain('owner-secret');
    expect(serializedFirst).not.toContain('仅主人可见内容');
    expect(JSON.stringify(seenRequests[1].messages)).toContain('对接接口人是我，接口鉴权使用内部 JWT');

    // Non-owner in a channel with 0 visible entries gets kb_search/kb_get filtered out of Core tools.
    const emptyScope = { source: 'plugin:live2d.feishu', channelKey: 'feishu', conversationId: 'group-empty', senderId: 'u-3' };
    const emptyCtx: CommandContext = {
      local: false, source: emptyScope.source, channelKey: emptyScope.channelKey,
      conversationId: emptyScope.conversationId, senderId: emptyScope.senderId, owner: 'member:u-3',
    };
    const emptyTools: string[][] = [];
    const emptyConversation = new PiConversation('test-kb-empty', fixtureStream(({ tools }) => {
      emptyTools.push(tools.map(t => t.function.name));
      return fixtureText('你好');
    }));
    await runCoreAgent({
      conversation: emptyConversation,
      config: { apiKey: 'test', baseURL: 'http://localhost', model: 'test-model' },
      text: '你好',
      requestId: 'req-empty',
      sender: { id: 'u-3' },
      sessionScope: emptyScope,
      openSession: async () => ({
        invoke: (req: CommandRequest) => cli.invoke(req, emptyCtx),
        close: async () => {},
        claim: async (requestId, text, kind, replyToRequestId) => cli.claim(emptyCtx, requestId, text, kind, replyToRequestId),
        finish: async (requestId, r) => cli.finish(emptyCtx, requestId, r),
        reply: async (requestId, text) => cli.reply(emptyCtx, requestId, text),
        compact: async input => cli.compact(emptyCtx, input),
      }),
      deliver: async () => {},
    });
    expect(emptyTools[0].some(name => name.startsWith('kb_'))).toBe(false);
  });
});
