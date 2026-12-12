import { z } from 'zod';
import type { ModelCommandDependencies } from '../../../modelenv/application/updateModelConfiguration.js';
import type { CliService } from '../../service/CliService.js';
import type { ToolConversationService } from '../../service/ToolConversationService.js';

const historyQuery = z.object({
  query: z.string().max(2000).optional(),
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(30).optional(),
}).strict();

export const registerCoreQueryCommands = (
  cli: CliService,
  dependencies: ModelCommandDependencies,
  conversations: ToolConversationService,
): void => {
  cli.register('memory.history', {
    audience: 'core',
    skill: 'memory',
    description: '读取当前会话最近十轮。已验证主人还包含个人归档。可指定日期或查询词召回较早内容。',
    schema: historyQuery,
    execute: (args, context) => {
      const modelPath = dependencies.live2dEnvironmentService.snapshot().activeModelPath;
      if (typeof modelPath !== 'string' || !modelPath) return { status: 'empty', turns: [] };
      const archive = context.memoryArchive;
      if (!context.local && !archive) return { status: 'empty', turns: [] };
      const includePersonal = context.local || (context.verifiedPrivateOwner === true && archive?.scope === 'private');
      if (args.query || args.dates?.length) {
        return dependencies.modelEnvironmentService.recallMemoryEpisodes(modelPath, {
          archive,
          includePersonal,
          dates: args.dates,
          query: args.query,
          maxChars: 12000,
        });
      }
      return dependencies.modelEnvironmentService.loadRecentMemoryTurns(modelPath, {
        archive,
        includePersonal,
        limit: 10,
      });
    },
  });

  cli.register('memory.core', {
    audience: 'core',
    skill: 'memory',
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
    description: '读取当前会话已记录的命令调用和结果。',
    schema: z.object({}).strict(),
    execute: (_args, context) => conversations.read(context),
  });
};
