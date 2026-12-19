import type { MessageDecisions } from '../../service/MessageDecisions.js';
import { z } from 'zod';
import type { ModelCommandDependencies } from '../../../modelenv/application/updateModelConfiguration.js';
import type { CliService } from '../../service/CliService.js';
import type { CommandContext } from '../../service/commandTypes.js';
import type { ToolConversationService } from '../../service/ToolConversationService.js';

const historyQuery = z.object({
  query: z.string().max(2000).optional(),
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(30).optional(),
}).strict();

export const registerCoreQueryCommands = (
  cli: CliService,
  dependencies: ModelCommandDependencies,
  conversations: ToolConversationService,
  messages: MessageDecisions,
): void => {
  cli.register('decision.resolve', {
    audience: 'core', skill: 'decision', executionMode: 'sequential',
    description: '只根据提出者本人或主人在本条消息明确表达的同意或拒绝，选择 decisions 中对应的 pending 项。引用只定位目标。多项时若目标不明确先询问。每项只能抉择一次，按执行结果回复。',
    schema: z.strictObject({ id: z.string().uuid(), approved: z.boolean() }),
    execute: ({ id, approved }, context) => {
      const path = dependencies.live2dEnvironmentService.snapshot().activeModelPath;
      if (typeof path !== 'string' || !path) throw Error('未选择模型');
      return messages.resolve(cli, context, path, id, approved);
    },
  });
  const recall = (args: z.infer<typeof historyQuery>, context: CommandContext, modelPath: string) => {
    const ownerLookup = context.local || (context.verifiedPrivateOwner === true && !!context.senderId);
    const cache = new Map<string, ReturnType<ToolConversationService['read']>>();
    let eligible: Set<string> | undefined;
    const settlementContext = (archive: typeof context.memoryArchive | null, conversationId: unknown, senderId: string | undefined, requestId: string) => {
      if (!ownerLookup || archive?.scope === 'group') return;
      const source = !archive ? 'local' : archive.platform === 'feishu' ? 'plugin:live2d.feishu'
        : archive.platform === 'qq' ? 'plugin:live2d.napcat-bridge' : undefined;
      if (!source || (archive && (typeof conversationId !== 'string' || !senderId))) return;
      const scope = { source, conversationId: typeof conversationId === 'string' ? conversationId : 'desktop', senderId };
      const key = JSON.stringify(scope);
      if (!cache.has(key)) cache.set(key, conversations.read(scope));
      const turn = cache.get(key)?.turns.find(item => item.requestId === requestId);
      if (!turn) return;
      eligible ??= new Set(cli.list(context).filter(item => item.audience !== 'core' && !item.omitFromEpisode).map(item => item.name));
      const results = turn.operations.filter(op => eligible?.has(op.command))
        .map(({ command, args, status, result }) => ({ command, args, status, result: result?.slice(0, 256) }));
      if (results.length) return JSON.stringify({ results });
    };
    return dependencies.modelEnvironmentService.recallMemoryEpisodes(modelPath, {
      archive: context.memoryArchive, includePersonal: ownerLookup, ownerLookup, settlementContext,
      dates: args.dates, query: args.query, maxChars: 12000,
    });
  };
  cli.register('memory.history', {
    audience: 'core',
    skill: 'memory',
    description: '无参数读取最近十轮。用户主动追问历史时传 query 或 dates，可检索任务结算和工具记录，已验证主人在群聊也可查跨端个人归档。',
    omitFromEpisode: true,
    persist: false,
    schema: historyQuery,
    execute: (args, context) => {
      const modelPath = dependencies.live2dEnvironmentService.snapshot().activeModelPath;
      if (typeof modelPath !== 'string' || !modelPath) return { status: 'empty', turns: [] };
      const archive = context.memoryArchive;
      if (!context.local && !archive) return { status: 'empty', turns: [] };
      const includePersonal = context.local || (context.verifiedPrivateOwner === true && archive?.scope === 'private');
      if (args.query || args.dates?.length) {
        return recall(args, context, modelPath);
      }
      const history = dependencies.modelEnvironmentService.loadRecentMemoryTurns(modelPath, {
        archive,
        includePersonal,
        limit: 10,
      });
      if (!history || typeof history !== 'object' || !('turns' in history) || !Array.isArray(history.turns)) return history;
      const decisions = cli.isAvailable(context) ? messages.view(context, modelPath, history.turns) : [];
      return decisions.length ? { ...history, decisions } : history;
    },
  });

  cli.register('memory.core', {
    audience: 'core',
    skill: 'memory',
    persist: false,
    description: '读取角色核心记忆正文。',
    schema: z.object({}).strict(),
    execute: (_args, context) => {
      if (!context.local && !context.verifiedPrivateOwner) throw new Error('核心记忆仅对桌面和已验证主人开放');
      const modelPath = dependencies.live2dEnvironmentService.snapshot().activeModelPath;
      if (typeof modelPath !== 'string' || !modelPath) return { coreText: '' };
      const memory = dependencies.modelEnvironmentService.getMemory(modelPath);
      return memory && typeof memory === 'object' ? { coreText: (memory as { coreText?: string }).coreText ?? '' } : { coreText: '' };
    },
  });

  cli.register('tools.history', {
    audience: 'core',
    skill: 'memory',
    description: '无参数读取当前会话命令账本。传 query 或 dates 检索归档中的工具记录，已验证主人可跨端查找。',
    omitFromEpisode: true,
    persist: false,
    schema: historyQuery,
    execute: (args, context) => {
      if (!args.query && !args.dates?.length) return conversations.read(context);
      const path = dependencies.live2dEnvironmentService.snapshot().activeModelPath;
      if (typeof path !== 'string' || !path || (!context.local && !context.memoryArchive)) return { status: 'empty', matches: [] };
      return recall(args, context, path);
    },
  });
};
