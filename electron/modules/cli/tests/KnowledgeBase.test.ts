import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { editWorkflow } from '../../../interface/ipc/workflowEditor.js';
import { chunkMarkdown, prepareKnowledge, queryKnowledge, tokenize } from '../domain/knowledgeSearch.js';
import { CallStore } from '../infrastructure/CallStore.js';
import { PiFileAccess } from '../infrastructure/PiFileAccess.js';
import { SkillDirectory } from '../infrastructure/SkillDirectory.js';
import { parseKnowledge, registerKnowledgeCommands } from '../infrastructure/commands/registerKnowledgeCommands.js';
import { registerConfigCommands } from '../infrastructure/commands/registerConfigCommands.js';
import { registerSkillCommands } from '../infrastructure/commands/registerSkillCommands.js';
import { registerWorkflowCommands } from '../infrastructure/commands/registerWorkflowCommands.js';
import { CliService } from '../service/CliService.js';
import type { CommandContext } from '../service/commandTypes.js';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const root = makeTempDir('kb-cli-');
  const docsRoot = makeTempDir('kb-docs-');
  const directory = new SkillDirectory(root);
  const store = new CallStore(path.join(root, 'tasks.json'));
  const grants = { read: () => ['plugin:live2d.feishu', 'plugin:live2d.napcat-bridge'] } as never;
  const cli = new CliService(store, grants, undefined, undefined, directory);
  const access = new PiFileAccess(() => ({ roots: [docsRoot], denied: [root] }));
  registerWorkflowCommands(cli, directory, access);
  registerSkillCommands(cli, directory);
  registerKnowledgeCommands(cli, directory, access);
  return { root, docsRoot, directory, store, cli };
}

const invoke = (cli: CliService, command: string, args: Record<string, unknown>, context: CommandContext) =>
  cli.invoke({ command, args, invocationId: crypto.randomUUID(), issuedAt: Date.now() }, context);

describe('BM25 knowledgeSearch', () => {
  it('tokenizes mixed Chinese and English terms and splits Markdown by headings', () => {
    expect(tokenize('Alpha-API 订单中台架构')).toEqual(expect.arrayContaining(['alpha-api', 'alpha', 'api', '订单', '单中', '中台', '台架', '架构']));
    expect(chunkMarkdown('# 架构\n采用事件驱动。\n\n## 接口规范\n统一返回 JSON。')).toEqual([
      { heading: '架构', excerpt: '采用事件驱动。' },
      { heading: '架构 > 接口规范', excerpt: '统一返回 JSON。' },
    ]);
  });

  it('ranks relevant project sections first, suppresses casual chat noise, and avoids short-alias false recalls', () => {
    const items = [
      prepareKnowledge({
        name: 'project-alpha',
        description: 'Alpha 订单中台架构与对外对接说明',
        aliases: ['Alpha', '订单中台', 'go'],
        body: '# 职责\n我负责 Alpha 订单中台的整体架构和外部接口评审。\n\n## 接口规范\n所有下游调用统一通过 GraphQL 网关鉴权。',
      }),
      prepareKnowledge({
        name: 'personal-contact',
        description: '个人对外联系方式与值班时间',
        aliases: ['联系方式', '值班'],
        body: '# 联系窗口\n工作日上午 10 点到下午 6 点在飞书响应。',
      }),
    ];

    const hit = queryKnowledge(items, 'Alpha 订单中台的接口规范是什么？');
    expect(hit.totalVisible).toBe(2);
    expect(hit.index.map(item => item.name)).toEqual(['personal-contact', 'project-alpha']);
    expect(hit.matches[0]?.name).toBe('project-alpha');
    expect(hit.matches[0]?.excerpt).toContain('GraphQL');

    expect(queryKnowledge(items, '今天中午吃什么呀？').matches).toEqual([]);
    expect(queryKnowledge(items, "Let's go home now").matches).toEqual([]);
  });
});

describe('Knowledge Base CLI, source-bound scoping, memory cache and 3-in-1 editor', () => {
  it('enforces source-bound scope.channels, owner group visibility, audience split, and zero disk reads on cached queries', async () => {
    const { cli, directory } = setup();
    const localOwner: CommandContext = { local: true, source: 'local', conversationId: 'desktop', owner: 'local' };
    const ownerInFeishuGroup: CommandContext = {
      local: false, source: 'plugin:live2d.feishu', conversationId: 'group-alpha', senderId: 'owner-1',
      owner: 'owner-group', verifiedPrivateOwner: true,
    };
    const memberInFeishuAlpha: CommandContext = {
      local: false, source: 'plugin:live2d.feishu', conversationId: 'group-alpha', senderId: 'member-1',
      owner: 'member-feishu-alpha',
    };
    const memberInQqSameId: CommandContext = {
      local: false, source: 'plugin:live2d.napcat-bridge', conversationId: 'group-alpha', senderId: 'member-qq',
      owner: 'member-qq-alpha',
    };
    const ungrantedMember: CommandContext = {
      local: false, source: 'plugin:live2d.other', conversationId: 'group-alpha', senderId: 'member-3',
      owner: 'member-other',
    };

    // Bare conversationId without source prefix is rejected.
    await expect(invoke(cli, 'kb.create', {
      name: 'bad-scope', description: '缺少来源前缀', scope: { channels: ['group-alpha'] }, body: 'invalid',
    }, localOwner)).rejects.toThrow('来源前缀');

    await invoke(cli, 'kb.create', {
      name: 'private-plan',
      description: '个人私密季度目标与内部复盘',
      aliases: ['季度目标'],
      scope: { channels: [] },
      body: '# 内部规划\n仅主人可见的内部绩效与排期评估。',
    }, localOwner);

    await invoke(cli, 'kb.create', {
      name: 'alpha-doc',
      description: 'Alpha 项目对外架构说明',
      aliases: ['Alpha'],
      scope: { channels: ['current'] },
      body: '# 对接说明\nAlpha 接口需要携带 X-Tenant-Id 请求头。',
    }, ownerInFeishuGroup);

    expect(parseKnowledge(directory.source('alpha-doc'), 'alpha-doc').scope.channels).toEqual(['plugin:live2d.feishu:group-alpha']);

    // Same conversationId on NapCat QQ sees 0 entries (no cross-plugin bleed).
    expect(await invoke(cli, 'kb.search', { query: 'Alpha' }, memberInQqSameId)).toEqual({ totalVisible: 0, index: [], matches: [] });

    await invoke(cli, 'kb.create', {
      name: 'public-profile',
      description: '个人对外名片与负责领域',
      aliases: ['个人名片'],
      scope: { channels: ['*'] },
      body: '# 个人简介\n负责中台研发与跨团队技术对接。',
    }, localOwner);

    // Owner in group chat sees all entries including owner-only private-plan.
    const ownerGroup = await invoke(cli, 'kb.search', { query: '内部绩效与季度目标' }, ownerInFeishuGroup) as {
      totalVisible: number; index: Array<{ name: string }>; matches: Array<{ name: string }>;
    };
    expect(ownerGroup.totalVisible).toBe(3);
    expect(ownerGroup.index.map(item => item.name)).toContain('private-plan');
    expect(ownerGroup.matches[0]?.name).toBe('private-plan');

    // Non-owner in Feishu group-alpha sees alpha-doc + public-profile, never private-plan.
    const alphaSearch = await invoke(cli, 'kb.search', { query: '内部绩效 Alpha' }, memberInFeishuAlpha) as {
      totalVisible: number; index: Array<{ name: string }>; matches: Array<{ name: string }>;
    };
    expect(alphaSearch.totalVisible).toBe(2);
    expect(alphaSearch.index.map(item => item.name).sort()).toEqual(['alpha-doc', 'public-profile']);
    expect(alphaSearch.matches.every(item => item.name !== 'private-plan')).toBe(true);
    await expect(invoke(cli, 'kb.get', { name: 'private-plan' }, memberInFeishuAlpha)).rejects.toThrow('无权查看');
    await expect(invoke(cli, 'kb.search', { query: 'Alpha' }, ungrantedMember)).rejects.toThrow('Remote command capability');

    // Memory cache: hot queries do not touch disk via directory.source.
    const sourceSpy = vi.spyOn(directory, 'source');
    await invoke(cli, 'kb.search', { query: 'Alpha 架构' }, ownerInFeishuGroup);
    await invoke(cli, 'kb.search', {}, memberInFeishuAlpha);
    await invoke(cli, 'kb.get', { name: 'alpha-doc' }, memberInFeishuAlpha);
    expect(sourceSpy).not.toHaveBeenCalled();
    sourceSpy.mockRestore();

    // Audience & workflowCapabilities: read=all (workflowEligible), write=skill (not workflowEligible).
    const ownerCatalog = cli.list(localOwner);
    expect(ownerCatalog.find(item => item.name === 'kb.search')?.audience).toBe('all');
    expect(ownerCatalog.find(item => item.name === 'kb.get')?.audience).toBe('all');
    for (const writeCmd of ['kb.create', 'kb.update', 'kb.delete', 'kb.import']) {
      expect(ownerCatalog.find(item => item.name === writeCmd)?.audience).toBe('skill');
    }
    const wfCaps = cli.workflowCapabilities().map(item => item.name);
    expect(wfCaps).toEqual(expect.arrayContaining(['kb.search', 'kb.get']));
    expect(wfCaps).not.toContain('kb.create');
    expect(wfCaps).not.toContain('workflow.create');
    expect(wfCaps).not.toContain('skill.create');
  });

  it('supports kb.import, generic SkillDirectory errors, and 3-in-1 editWorkflow cache reload', async () => {
    const { cli, directory, docsRoot } = setup();
    const owner: CommandContext = { local: true, source: 'local', conversationId: 'desktop', owner: 'local' };

    const plainMd = path.join(docsRoot, 'release-guide.md');
    fs.writeFileSync(plainMd, '# 发布流程\n每周三下午 4 点封板。');
    await invoke(cli, 'kb.import', { path: plainMd, aliases: ['封板时间'], scope: { channels: ['*'] } }, owner);

    const fetched = await invoke(cli, 'kb.get', { name: 'release-guide' }, owner) as { name: string; description: string; body: string; scope: { channels: string[] } };
    expect(fetched.description).toBe('发布流程');
    expect(fetched.scope.channels).toEqual(['*']);

    await expect(invoke(cli, 'kb.create', { name: 'release-guide', description: 'dup', body: 'dup' }, owner)).rejects.toThrow('条目已存在');

    // Editing through Control Panel IPC reloads the in-memory knowledge cache immediately.
    const previous = directory.source('release-guide');
    const updated = previous.replace('每周三下午 4 点封板。', '改为每周四封板。');
    editWorkflow(directory, cli, { action: 'save', kind: 'knowledge', key: 'release-guide', source: updated, previous });
    const reloaded = await invoke(cli, 'kb.get', { name: 'release-guide' }, owner) as { body: string };
    expect(reloaded.body).toContain('每周四封板');

    expect(editWorkflow(directory, cli, { action: 'list' })).toContainEqual({ key: 'release-guide', kind: 'knowledge', issue: undefined, summary: '发布流程' });
    expect(editWorkflow(directory, cli, { action: 'inspect', kind: 'workflow', source: updated })).toMatchObject({ issue: expect.stringContaining('知识库') });
    expect(() => editWorkflow(directory, cli, { action: 'delete', kind: 'workflow', key: 'release-guide', previous: updated })).toThrow('知识库');

    await invoke(cli, 'kb.delete', { name: 'release-guide' }, owner);
    expect(directory.keys()).not.toContain('release-guide');
  });

  it('excludes config commands from workflowCapabilities, keeps kb reads out of CallStore, preserves idempotency, compacts by tiered byte size, and enforces plugin boundaries', async () => {
    const { cli, store } = setup();
    registerConfigCommands(cli, {
      live2dEnvironmentService: { root: { settings: {} }, snapshot: () => ({}), listModelPaths: () => [], updateSettings: () => {} },
      modelEnvironmentService: { getConfiguration: () => ({}), updateConfiguration: () => ({}) },
    } as never);
    const wfCaps = cli.workflowCapabilities().map(item => item.name);
    expect(wfCaps).not.toContain('config.get');
    expect(wfCaps).not.toContain('config.update');
    expect(() => cli.validateWorkflow({ commands: ['config.update'], constraints: {} })).toThrow('缺少可用能力');

    const owner: CommandContext = { local: true, source: 'local', conversationId: 'desktop', owner: 'local' };
    await invoke(cli, 'kb.create', {
      name: 'alpha-dedup', description: 'Alpha 持久化测试', scope: { channels: [] }, body: '# Alpha\n仅主人可见私密摘录。',
    }, owner);

    // P0: persist: false commands (kb.search / kb.get) never write KB excerpts into tasks.json.
    const callsBeforeRead = Object.keys(store.data.calls).length;
    await invoke(cli, 'kb.search', { query: 'Alpha' }, owner);
    await invoke(cli, 'kb.get', { name: 'alpha-dedup' }, owner);
    expect(Object.keys(store.data.calls).length).toBe(callsBeforeRead);
    expect(JSON.stringify(store.data)).not.toContain('仅主人可见私密摘录');

    // P0: side-effecting calls preserve every invocationId receipt so retrying an older invocationId replays instead of re-executing.
    let runs = 0;
    cli.register('demo.write', {
      audience: 'skill',
      description: 'Side-effect write',
      schema: z.strictObject({}),
      execute: () => ({ seq: ++runs }),
    });
    const first = await cli.invoke({ command: 'demo.write', args: {}, invocationId: 'id-1', issuedAt: Date.now() }, owner);
    const second = await cli.invoke({ command: 'demo.write', args: {}, invocationId: 'id-2', issuedAt: Date.now() + 1 }, owner);
    const replayFirst = await cli.invoke({ command: 'demo.write', args: {}, invocationId: 'id-1', issuedAt: Date.now() + 2 }, owner);
    expect(first).toEqual({ seq: 1 });
    expect(second).toEqual({ seq: 2 });
    expect(replayFirst).toEqual({ seq: 1 });
    expect(runs).toBe(2);

    // P1 + P2: ungranted remote channels always reject non-core commands (including audience='all' for both external plugins and kb.*), and workflowEligible: false is preserved while localOnly cannot be widened.
    cli.registerExternal('plugin.demo', 'ext.read', {
      audience: 'all',
      workflowEligible: false,
      description: 'External all-audience command',
      schema: z.strictObject({}),
      execute: () => ({ ok: true }),
    });
    cli.registerExternal('plugin.demo', 'ext.local', {
      audience: 'skill',
      localOnly: true,
      workflowEligible: true,
      description: 'External local-only command',
      schema: z.strictObject({}),
      execute: () => ({ ok: true }),
    });
    const ungrantedOwner: CommandContext = {
      local: false, source: 'plugin:live2d.ungranted', conversationId: 'dm', senderId: 'owner-1',
      owner: 'remote-owner', verifiedPrivateOwner: true,
    };
    await expect(invoke(cli, 'ext.read', {}, ungrantedOwner)).rejects.toThrow('Remote command capability');
    await expect(invoke(cli, 'kb.search', { query: 'Alpha' }, ungrantedOwner)).rejects.toThrow('Remote command capability');
    const extWfCaps = cli.workflowCapabilities().map(item => item.name);
    expect(extWfCaps).not.toContain('ext.read');
    expect(extWfCaps).not.toContain('ext.local');

    // P1: CallStore tiered byte-size compaction evicts Tier 1 (failed/not-executed/skills/done) then Tier 2 (completed workflow:), preserving reserved & decisionKeys without 24h expiry on save().
    const compactFile = path.join(makeTempDir('kb-compact-'), 'tasks.json');
    const bounded = new CallStore(compactFile, 750);
    const oldTime = Date.now() - 48 * 60 * 60 * 1000;
    bounded.data.calls['workflow:reserved'] = { hash: 'r', state: 'reserved', issuedAt: oldTime };
    bounded.data.calls['workflow:decision'] = { hash: 'd', state: 'done', issuedAt: oldTime, decisionKeys: ['decision-target'] };
    bounded.data.calls['decision-target'] = { hash: 'dt', state: 'done', issuedAt: oldTime, result: 'keep' };
    bounded.data.calls['workflow:old-done'] = { hash: 'w1', state: 'done', issuedAt: oldTime + 100, result: 'w'.repeat(500) };
    bounded.data.calls['failed-call'] = { hash: 'f1', state: 'failed', issuedAt: oldTime + 200, error: 'e'.repeat(220) };
    bounded.data.calls['skills-call'] = { hash: 's1', state: 'done', issuedAt: oldTime + 300, skills: [{ name: 'flow', body: 's'.repeat(220) }], result: 'ok' };
    bounded.save();
    expect(Buffer.byteLength(fs.readFileSync(compactFile, 'utf8'))).toBeLessThanOrEqual(750);
    expect(bounded.data.calls['workflow:reserved']).toBeDefined();
    expect(bounded.data.calls['workflow:decision']).toBeDefined();
    expect(bounded.data.calls['decision-target']).toBeDefined();
    // Both Tier 1 (failed/skills) and Tier 2 (completed non-decision workflow) were evicted to meet maxBytes.
    expect(bounded.data.calls['failed-call']).toBeUndefined();
    expect(bounded.data.calls['skills-call']).toBeUndefined();
    expect(bounded.data.calls['workflow:old-done']).toBeUndefined();
  });
});
