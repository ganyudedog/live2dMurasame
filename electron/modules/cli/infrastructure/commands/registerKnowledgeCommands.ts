import path from 'node:path';
import { z } from 'zod';
import { canonicalCommandSource } from '../../../../../shared/cli/sourceIdentity.js';
import { prepareKnowledge, queryKnowledge, type PreparedKnowledge } from '../../domain/knowledgeSearch.js';
import type { CliService } from '../../service/CliService.js';
import { isOwner, type CommandContext } from '../../service/commandTypes.js';
import type { PiFileAccess } from '../PiFileAccess.js';
import { parseFrontMatter, readSource, skillKindOf, skillName, type SkillDirectory } from '../SkillDirectory.js';

const text = z.string().trim().min(1);
const SOURCE_CHANNEL = /^(?:plugin:[^:\s]+|local):.+$/;

export function canonicalKnowledgeChannel(channel: string): string | null {
  const trimmed = channel.trim();
  if (trimmed === '*') return '*';
  return SOURCE_CHANNEL.test(trimmed) ? trimmed : null;
}

const persistedChannel = text.max(200).refine(
  v => canonicalKnowledgeChannel(v) !== null,
  'scope.channels 项必须为 "*" 或带来源前缀的 "<source>:<conversationId>"（如 plugin:<pluginId>:<conversationId>）',
);
const inputChannel = text.max(200).refine(
  v => v === 'current' || canonicalKnowledgeChannel(v) !== null,
  'scope.channels 项必须为 "current"、"*" 或带来源前缀的 "<source>:<conversationId>"（如 plugin:<pluginId>:<conversationId>）',
);
const aliasesSchema = z.array(text.max(80)).max(30).default([]);
const inputScope = z.strictObject({ channels: z.array(inputChannel).default([]) }).default({ channels: [] });

const knowledgeSchema = z.strictObject({
  kind: z.literal('knowledge'),
  name: skillName,
  description: text.max(500),
  aliases: aliasesSchema,
  scope: z.strictObject({ channels: z.array(persistedChannel).default([]) }).default({ channels: [] }),
  body: text,
});

const writeSchema = z.strictObject({
  name: skillName,
  description: text.max(500),
  aliases: aliasesSchema,
  scope: inputScope,
  body: text,
});

const importSchema = z.strictObject({
  path: text,
  name: skillName.optional(),
  description: text.max(500).optional(),
  aliases: aliasesSchema.optional(),
  scope: inputScope.optional(),
});

export type KnowledgeEntry = z.infer<typeof knowledgeSchema>;

export function parseKnowledge(source: string, expected?: string): KnowledgeEntry {
  const item = knowledgeSchema.parse(parseFrontMatter(source));
  if (expected && item.name !== expected) throw Error('知识库名称与目录不符');
  return { ...item, scope: { channels: [...new Set(item.scope.channels.map(ch => canonicalKnowledgeChannel(ch)!))] } };
}

function canRead(item: KnowledgeEntry, context: CommandContext, available: boolean): boolean {
  if (isOwner(context)) return true;
  if (!available) return false;
  const bound = `${canonicalCommandSource(context.source)}:${context.conversationId}`;
  return item.scope.channels.some(ch => ch === '*' || canonicalKnowledgeChannel(ch) === bound);
}

function resolveChannels(channels: readonly string[], context: CommandContext): string[] {
  const source = canonicalCommandSource(context.source);
  return [...new Set(channels.map(channel => {
    if (channel !== 'current') return canonicalKnowledgeChannel(channel)!;
    const id = context.conversationId;
    const bound = `${source}:${id}`;
    if (!id?.trim() || id !== id.trim() || id === '*' || id === 'current' || !canonicalKnowledgeChannel(bound)) {
      throw Error('当前会话标识无效，请明确指定 "<source>:<conversationId>"');
    }
    return bound;
  }))];
}

function loadPrepared(directory: SkillDirectory): PreparedKnowledge<KnowledgeEntry>[] {
  return directory.keys().sort().flatMap(key => {
    try {
      const source = directory.source(key);
      return skillKindOf(source) === 'knowledge' ? [prepareKnowledge(parseKnowledge(source, key))] : [];
    } catch { return []; }
  });
}

export function registerKnowledgeCommands(cli: CliService, directory: SkillDirectory, access: PiFileAccess): void {
  let cached: PreparedKnowledge<KnowledgeEntry>[] | null = null;
  const reload = () => { cached = loadPrepared(directory); };
  const visible = (context: CommandContext) => {
    const available = cli.isAvailable(context);
    if (!isOwner(context) && !available) return [];
    cached ??= loadPrepared(directory);
    return cached.filter(item => canRead(item.entry, context, available));
  };
  cli.onReloadSkills(reload);

  const read = { audience: 'all', skill: 'knowledge', executionMode: 'parallel', omitFromEpisode: true, persist: false } as const;
  const write = { audience: 'skill', skill: 'knowledge', executionMode: 'sequential', workflowEligible: false } as const;

  cli.register('kb.search', {
    ...read,
    description: '查询当前会话可见的个人知识库目录；传 query 时按 BM25 检索相关片段。涉及个人项目、职责背景、对接口径时优先使用，不要用公网搜索替代。',
    schema: z.strictObject({
      query: z.string().max(4000).optional(),
      limit: z.number().int().min(1).max(10).optional(),
      maxIndex: z.number().int().min(1).max(100).optional(),
      maxChars: z.number().int().min(200).max(20000).optional(),
    }),
    execute: (input, context) => queryKnowledge(visible(context), input.query ?? '', input),
  });

  cli.register('kb.get', {
    ...read,
    description: '按名称读取指定个人知识库条目的完整正文。',
    schema: z.strictObject({ name: skillName }),
    execute: ({ name }, context) => {
      const entry = visible(context).find(item => item.entry.name === name)?.entry;
      if (!entry) throw Error('知识库条目不可用或无权查看');
      return {
        name: entry.name,
        description: entry.description,
        ...(entry.aliases.length ? { aliases: entry.aliases } : {}),
        ...(isOwner(context) ? { scope: entry.scope } : {}),
        body: entry.body,
      };
    },
  });

  const save = (input: z.infer<typeof writeSchema>, context: CommandContext, replace: boolean) => {
    const result = directory.save({
      kind: 'knowledge' as const,
      name: input.name,
      description: input.description,
      aliases: [...new Set(input.aliases)],
      scope: { channels: resolveChannels(input.scope.channels, context) },
      body: input.body,
    }, replace);
    reload();
    return result;
  };

  for (const action of ['create', 'update'] as const) {
    cli.register(`kb.${action}`, {
      ...write,
      schema: writeSchema,
      parameters: z.toJSONSchema(writeSchema, { io: 'input' }),
      description: (action === 'create' ? '新建' : '整份替换')
        + '个人知识库条目。scope.channels 留空 [] 仅主人可见；["current"] 自动绑定当前来源与会话；其他会话填 "<source>:<conversationId>"；["*"] 对所有已授权渠道开放。',
      execute: (input, context) => save(input, context, action === 'update'),
    });
  }

  cli.register('kb.delete', {
    ...write,
    schema: z.strictObject({ name: skillName }),
    description: '按名称删除个人知识库条目。',
    execute: ({ name }) => {
      const result = directory.delete(name, 'knowledge');
      reload();
      return result;
    },
  });

  cli.register('kb.import', {
    ...write,
    schema: importSchema,
    parameters: z.toJSONSchema(importSchema, { io: 'input' }),
    description: '从 shellReadRoots 导入本地 Markdown 文件到个人知识库（支持已有 knowledge 前言或纯 Markdown 正文）。',
    execute: (input, context) => {
      const file = access.check(input.path);
      const raw = readSource(file);
      if (skillKindOf(raw) === 'knowledge') {
        const parsed = parseKnowledge(raw);
        return save({
          name: input.name ?? parsed.name,
          description: input.description ?? parsed.description,
          aliases: input.aliases ?? parsed.aliases,
          scope: input.scope ?? parsed.scope,
          body: parsed.body,
        }, context, false);
      }
      const body = raw.trim();
      if (!body) throw Error('导入文件内容为空');
      const derived = path.basename(file, path.extname(file)).trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80);
      const name = input.name ?? (skillName.safeParse(derived).success ? derived : '');
      if (!name) throw Error('无法从文件名推导合法知识库名称，请显式指定 name');
      const firstLine = body.split(/\r?\n/).map(l => l.replace(/^#{1,6}\s*/, '').trim()).find(Boolean);
      return save({
        name,
        description: input.description ?? firstLine?.slice(0, 200) ?? name,
        aliases: input.aliases ?? [],
        scope: input.scope ?? { channels: [] },
        body,
      }, context, false);
    },
  });
}
