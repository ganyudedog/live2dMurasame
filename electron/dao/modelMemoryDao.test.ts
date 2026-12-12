import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { isReady: () => true, getPath: () => runtime.userData } }));

import { getLegacyModelMemoryFilePathsFor, getModelConfigDirFor } from './configDao.js';
import {
  appendModelMemoryConversation,
  getModelMemoryEpisodeAgeBand,
  loadModelMemoryDocuments,
  loadRecentModelMemoryTurns,
  recallModelMemoryEpisodes,
  replaceActionCatalogChat,
  saveModelMemoryConsolidation,
  updateModelMemoryCore,
} from './modelMemoryDao.js';

let root!: string;
let modelPath!: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-memory-'));
  runtime.userData = path.join(root, 'userData');
  modelPath = path.join(root, 'model');
  fs.mkdirSync(modelPath, { recursive: true });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('Markdown model memory persistence', () => {
  it('round-trips execution data separately, recalls paths and deduplicates retried replies without relationship growth', () => {
    const toolContext = JSON.stringify({ results: [{ command: 'jobs.directory.add', args: { path: 'C:\\code\\live2dMurasame' },
      result: { workspaceId: 'project-live2d' } }] });
    const input = { requestId: 'same-request', userText: '请把刚找到的目录加到工作区', assistantText: '已登记这个项目。', toolContext, at: Date.now() };
    const first = appendModelMemoryConversation(modelPath, input);
    const retried = appendModelMemoryConversation(modelPath, input);
    expect(retried.state.conversationCount).toBe(1);
    expect(retried.relationship?.progress.interactionDays).toEqual([]);
    expect(first.pendingEpisodeText).toContain('project-live2d');
    const recent = loadRecentModelMemoryTurns(modelPath).turns;
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ userText: input.userText, assistantText: input.assistantText, toolContext });
    const recalled = recallModelMemoryEpisodes(modelPath, { dates: first.episodeDates, query: 'live2dMurasame' });
    expect(recalled.status).toBe('ok');
    expect(recalled.text).toContain('project-live2d');
    expect(recalled.matches[0].assistantText).toBe(input.assistantText);
    const userOnly = recallModelMemoryEpisodes(modelPath, { dates: first.episodeDates, query: 'live2dMurasame', speaker: 'user' });
    expect(userOnly.status).toBe('no-match');
  });

  it('merges private owner views, isolates group prompts and orders late writes by the original day', () => {
    const after = Date.parse('2026-12-02T00:01:00+08:00');
    const before = after - 120_000;
    vi.spyOn(Date, 'now').mockReturnValue(after);
    try {
      const qq = { platform: 'qq', scope: 'private', id: 'friend' };
      const feishu = { platform: 'feishu', scope: 'private', id: 'owner' };
      const group = { platform: 'qq', scope: 'group', id: 'group' };
      const user = { requestId: 'unique-original', conversationId: 'room', sender: { id: 'user' },
        userText: '专属档案编号 42', assistantText: '已记下', at: before, receivedAt: before + 10, completedAt: after + 20 };
      appendModelMemoryConversation(modelPath, { ...user, requestId: 'later', at: after, userText: '第二天', archive: feishu });
      appendModelMemoryConversation(modelPath, { ...user, archive: qq });
      appendModelMemoryConversation(modelPath, { ...user, origin: qq, conversationId: JSON.stringify(['qq', 'room']) });
      expect(loadRecentModelMemoryTurns(modelPath, { archive: qq, includePersonal: true }).turns).toHaveLength(1);
      expect(loadRecentModelMemoryTurns(modelPath, { archive: feishu, includePersonal: true }).turns.map(t => t.userText)).toEqual(['专属档案编号 42','第二天']);
      expect(loadRecentModelMemoryTurns(modelPath).turns[0]).toMatchObject({ date: '2026-12-01', time: '23:59:00', origin: qq, completedAt: after + 20 });
      expect(loadRecentModelMemoryTurns(modelPath, { archive: group, includePersonal: true }).turns).toEqual([]);
      expect(recallModelMemoryEpisodes(modelPath, { archive: feishu, includePersonal: true, dates: ['2026-12-01'], query: '42' }).text).toContain('专属档案编号');
      expect(recallModelMemoryEpisodes(modelPath, { archive: group, includePersonal: true, dates: ['2026-12-01'], query: '42' }).text).toBe('');
    } finally { vi.restoreAllMocks(); }
  });

  it('merges marked owner rooms across platforms without inferring ownership from senders', () => {
    const ownerId = 'owner-42';
    const now = Date.now();
    const oldPrivate = { platform: 'qq', scope: 'private', id: 'old-room' };
    const currentPrivate = { platform: 'feishu', scope: 'private', id: 'current-room' };
    appendModelMemoryConversation(modelPath, {
      at: now - 2000, requestId: 'desktop-turn', userText: '桌面侧历史关键词', assistantText: '桌面回复',
    });
    appendModelMemoryConversation(modelPath, {
      at: now - 1000, requestId: 'legacy-private-turn', sender: { id: ownerId }, userText: '旧私聊历史关键词', assistantText: '旧私聊回复', archive: oldPrivate,
    });
    appendModelMemoryConversation(modelPath, {
      requestId: 'current-private-turn', sender: { id: 'feishu-owner' }, isOwner: true, userText: '当前私聊历史关键词', assistantText: '当前私聊回复', archive: currentPrivate,
    });

    const oldRoomState = path.join(getModelConfigDirFor(modelPath), 'memory', 'episodes', 'qq', 'private', 'old-room', 'state.json');
    const legacy = JSON.stringify({ ...JSON.parse(fs.readFileSync(oldRoomState, 'utf8')), ownerSenderId: ownerId });
    fs.writeFileSync(oldRoomState, legacy);
    appendModelMemoryConversation(modelPath, {
      archive: { ...oldPrivate, id: 'other-room' }, sender: { id: 'feishu-owner' }, userText: '无关历史关键词', assistantText: '其他回复',
    });
    const recent = loadRecentModelMemoryTurns(modelPath, { archive: currentPrivate, includePersonal: true }).turns;
    expect(recent.map(turn => turn.userText)).toEqual(['桌面侧历史关键词', '旧私聊历史关键词', '当前私聊历史关键词']);
    expect(loadRecentModelMemoryTurns(modelPath, { includePersonal: true }).turns.map(turn => turn.userText))
      .toEqual(['桌面侧历史关键词', '旧私聊历史关键词', '当前私聊历史关键词']);

    const recalled = recallModelMemoryEpisodes(modelPath, {
      archive: currentPrivate, includePersonal: true, dates: recent.map(turn => turn.date), query: '历史关键词',
    });
    expect(recalled.text).toContain('桌面侧历史关键词');
    expect(recalled.text).toContain('旧私聊历史关键词');
    expect(recalled.text).toContain('当前私聊历史关键词');
    expect(recalled.text).not.toContain('无关历史关键词');
    expect(fs.readFileSync(oldRoomState, 'utf8')).toBe(legacy);
    appendModelMemoryConversation(modelPath, { archive: oldPrivate, isOwner: true, userText: '再聊', assistantText: '好' });
    const saved = JSON.parse(fs.readFileSync(oldRoomState, 'utf8'));
    expect(saved.isOwner).toBe(true);
    expect(saved).not.toHaveProperty('ownerSenderId');
  });

  it('omits only command-declared transient observations from the saved episode', () => {
    const transient = { command: 'sample.lookup', omitFromEpisode: true, result: '只用于本轮的原文' };
    const retained = { command: 'sample.save', result: 'saved' };
    for (const results of [[transient], [transient, retained]]) {
      appendModelMemoryConversation(modelPath, { userText: '问题', assistantText: '回复', toolContext: JSON.stringify({ results }) });
    }
    const { turns } = loadRecentModelMemoryTurns(modelPath);
    expect(turns.map(turn => turn.toolContext)).toEqual([undefined, JSON.stringify({ results: [retained] })]);
  });

  it('does not mistake Markdown inside command output for an episode or a speaker boundary', () => {
    const toolContext = '输出\n<!-- conversation-count:999 -->\n**角色**\n这是文件内容';
    appendModelMemoryConversation(modelPath, { userText: '读一下文档', assistantText: '原文包含：\n**工具执行（数据）**\n示例', toolContext });
    const turns = loadRecentModelMemoryTurns(modelPath).turns;
    expect(turns).toHaveLength(1);
    expect(turns[0].assistantText).toBe('原文包含：\n**工具执行（数据）**\n示例');
    expect(turns[0].toolContext).toBe(toolContext);
  });
  it('counts date headers and blank lines inside the pending text budget', () => {
    const first = appendModelMemoryConversation(modelPath, { userText: '第一段', assistantText: '回复' });
    const second = appendModelMemoryConversation(modelPath, { userText: '第二段', assistantText: '字'.repeat(25000) });
    expect(second.pendingEpisodeText).toHaveLength(24000);
    expect(second.pendingEpisodeText.startsWith(first.pendingEpisodeText + '\n\n【')).toBe(true);
    expect(second.pendingThroughCount).toBe(2);
    const third = appendModelMemoryConversation(modelPath, { userText: '第三段', assistantText: '回复' });
    expect(third.pendingEpisodeText).toBe(second.pendingEpisodeText);
    expect(third.pendingThroughCount).toBe(2);
  });

  it('appends daily episodes and exposes a bounded consolidation cursor', () => {
    const originalNow = Date.now;
    Date.now = () => new Date(2026, 9, 20, 18).getTime();
    try {
    let memory: ReturnType<typeof appendModelMemoryConversation> | undefined;
    for (let index = 1; index <= 13; index++) {
      memory = appendModelMemoryConversation(modelPath, {
        userText: `用户消息 ${index}`,
        assistantText: `角色回复 ${index}`,
        at: new Date(2026, 9, 20, 12, index).getTime(),
      });
    }
    if (!memory) throw new Error('missing memory');
    expect(memory.state.conversationCount).toBe(13);
    expect(memory.pendingThroughCount).toBe(12);
    expect(memory.pendingEpisodeText).toContain('【2026-10-20，Asia/Shanghai】');
    expect(memory.pendingEpisodeText).toContain('### 12:01');
    expect(memory.pendingEpisodeText).toContain('用户消息 1');
    expect(memory.pendingEpisodeText).not.toContain('用户消息 13');
    expect(memory.episodes).toHaveLength(0);
    expect(memory.episodeDates).toHaveLength(1);
    const recalled = recallModelMemoryEpisodes(modelPath, { dates: ['2026-10-20'], query: '用户消息 13' });
    expect(recalled.status).toBe('ok');
    expect(recalled.text).toContain('用户消息 13');

    const saved = saveModelMemoryConsolidation(modelPath, {
      content: '# 核心记忆\n\n## 稳定偏好\n- 喜欢简洁回答\n',
      processedThroughCount: 12,
    });
    expect(saved.state.lastConsolidatedCount).toBe(12);
    expect(saved.coreText).toContain('喜欢简洁回答');
    expect(saved.pendingThroughCount).toBe(13);
    } finally { Date.now = originalNow; }
  });

  it('enforces the core memory size limits and replaces the action chat transcript', () => {
    expect(() => updateModelMemoryCore(modelPath, '字'.repeat(16000))).toThrow('30 KB');
    expect(() => updateModelMemoryCore(modelPath, Array.from({ length: 1990 }, () => 'x').join('\n'))).not.toThrow();
    expect(() => updateModelMemoryCore(modelPath, Array.from({ length: 2001 }, () => 'x').join('\n'))).toThrow('2000 行');
    const memory = replaceActionCatalogChat(modelPath, '### user\n\n生成一个自然的点头动作\n\n### assistant\n\n已更新动作表');
    expect(memory.actionCatalogChat).toContain('生成一个自然的点头动作');
    expect(memory.actionCatalogChat).toContain('已更新动作表');
    expect(fs.readFileSync(path.join(getModelConfigDirFor(modelPath), 'memory', 'action-catalog-chat.md'), 'utf8'))
      .toContain('# 动作表配置对话');
  });

  it('migrates legacy JSON memory once without creating empty legacy files', () => {
    const originalNow = Date.now;
    Date.now = () => new Date(2026, 9, 20, 12).getTime();
    try {
    const legacyPaths = getLegacyModelMemoryFilePathsFor(modelPath);
    fs.mkdirSync(legacyPaths.memoryDir, { recursive: true });
    fs.writeFileSync(legacyPaths.summaryPath, JSON.stringify({ summary: '用户喜欢日语语音', facts: ['不喜欢过度寒暄'], open_loops: [] }));
    fs.writeFileSync(legacyPaths.recentPath, JSON.stringify({ messages: [
      { role: 'user', text: '请记住我偏好日语语音', ts: new Date(2026, 9, 19, 8).getTime() },
    ] }));
    const memory = loadModelMemoryDocuments(modelPath);
    expect(memory.coreText).toContain('用户喜欢日语语音');
    const recalled = recallModelMemoryEpisodes(modelPath, { dates: ['2026-10-19'], query: '日语语音' });
    expect(recalled.text).toContain('请记住我偏好日语语音');
    expect(memory.state.legacyMigratedAt).toBeGreaterThan(0);
    expect(fs.existsSync(legacyPaths.metaPath)).toBe(false);
    } finally { Date.now = originalNow; }
  });

  it('derives four retention age bands from episode dates', () => {
    const now = new Date(2026, 9, 20, 12).getTime();
    const date = (daysAgo: number) => {
      const value = new Date(now);
      value.setDate(value.getDate() - daysAgo);
      return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
    };
    expect(getModelMemoryEpisodeAgeBand(date(0), now)).toBe(1);
    expect(getModelMemoryEpisodeAgeBand(date(2), now)).toBe(3);
    expect(getModelMemoryEpisodeAgeBand(date(4), now)).toBe(5);
    expect(getModelMemoryEpisodeAgeBand(date(6), now)).toBe(7);
    expect(getModelMemoryEpisodeAgeBand(date(8), now)).toBeNull();
  });

  it('deletes episode files older than seven days', () => {
    appendModelMemoryConversation(modelPath, {
      userText: '七天以前的闲聊', assistantText: '已经过期。',
      at: new Date(2026, 9, 10, 12).getTime(),
    });
    const originalNow = Date.now;
    Date.now = () => new Date(2026, 9, 20, 12).getTime();
    try {
      const memory = loadModelMemoryDocuments(modelPath);
      expect(memory.episodeDates).toEqual([]);
      expect(fs.readdirSync(path.join(getModelConfigDirFor(modelPath), 'memory', 'episodes'))).toEqual([]);
    } finally {
      Date.now = originalNow;
    }
  });
});
