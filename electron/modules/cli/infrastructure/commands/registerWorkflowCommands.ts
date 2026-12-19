import { z } from 'zod';
import type { CliService } from '../../service/CliService.js';
import { isOwner, type CommandContext } from '../../service/commandTypes.js';
import type { PiFileAccess } from '../PiFileAccess.js';
import { parseFrontMatter, readSource, skillName, type SkillDirectory } from '../SkillDirectory.js';

const command = z.string().max(100).regex(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/)
  .refine(value => !value.startsWith('workflow.') && value !== 'commands.list');
const text = z.string().trim().min(1);
const bindings = z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const workflow = z.strictObject({
  name: skillName, description: text,
  scope: z.strictObject({ channels: z.array(text.max(200)).min(1) }),
  commands: z.array(command).min(1),
  constraints: z.record(command, bindings).default({}).describe('按命令名、参数名绑定固定值，例如 {"example.write":{"target":"fixed-id"}}'),
  body: text,
}).refine(value => Object.keys(value.constraints).every(key => value.commands.includes(key)), '约束必须属于已授权命令');
type Workflow = z.infer<typeof workflow>;

function matchesChannel({ scope }: Workflow, context: CommandContext) {
  return scope.channels.some(channel => channel === '*' || channel === context.conversationId);
}

export function parseWorkflow(source: string) {
  return workflow.parse(parseFrontMatter(source));
}

function readWorkflow(directory: SkillDirectory, key: string) {
  const item = parseWorkflow(directory.source(key));
  if (item.name !== key) throw Error('工作流名称与目录不符');
  return item;
}

export function loadWorkflow(directory: SkillDirectory, key: string, context: CommandContext) {
  const item = readWorkflow(directory, key);
  if (!matchesChannel(item, context)) throw Error('当前会话未授权');
  return item;
}

export function listWorkflows(directory: SkillDirectory, context: CommandContext, cli: CliService) {
  return directory.keys().flatMap(key => {
    try {
      const item = readWorkflow(directory, key);
      cli.validateWorkflow(item);
      const { name, description, scope, commands, constraints } = item;
      if (isOwner(context)) return [{ name, description, scope, commands, constraints }];
      return matchesChannel(item, context) ? [{ name, description }] : [];
    } catch {
      // An incomplete or invalid entry grants nothing and cannot hide other workflows.
      return [];
    }
  });
}

export function registerWorkflowCommands(cli: CliService, directory: SkillDirectory, access: PiFileAccess) {
  cli.register('workflow.list', {
    audience: 'core', skill: 'workflow', persist: false, schema: z.strictObject({}), description: '查询可用工作流，主人可查看渠道、命令和约束。',
    execute: (_, context) => cli.isAvailable(context) || isOwner(context) ? listWorkflows(directory, context, cli) : [],
  });
  const management = { skill: 'workflow', audience: 'skill', executionMode: 'sequential', workflowEligible: false } as const;
  const save = (input: Workflow, replace: boolean) => {
    cli.validateWorkflow(input);
    return directory.save(input, replace);
  };
  for (const action of ['create', 'update']) {
    cli.register('workflow.' + action, {
      ...management, schema: workflow, parameters: z.toJSONSchema(workflow, { io: 'input' }),
      description: (action === 'create' ? '新建' : '整份替换') + '成员工作流。scope.channels 当前会话或本群填 ["current"]，由主进程绑定，无需查找群号。其他会话必须明确指定精确 conversationId；仅当主人明确要求所有已授权渠道时填 ["*"]。将任务需要的检索、读取和写入命令及各自约束一起列出。body 是子 agent 的工作说明。',
      execute: (input, context) => {
        const channels = input.scope.channels.map(channel => {
          if (channel !== 'current') return channel;
          const id = context.conversationId;
          if (!id?.trim() || id !== id.trim() || id === '*' || id === 'current') throw Error('当前会话标识无效，请明确指定 conversationId');
          return id;
        });
        return save({ ...input, scope: { channels: [...new Set(channels)] } }, action === 'update');
      },
    });
  }
  cli.register('workflow.import', {
    ...management, schema: z.strictObject({ path: text }), description: '从 shellReadRoots 导入带 YAML 前言的 SKILL.md 副本。',
    execute: input => save(parseWorkflow(readSource(access.check(input.path))), false),
  });
  cli.register('workflow.delete', {
    ...management, schema: z.strictObject({ name: skillName }), description: '按名称删除工作流目录并撤销授权。',
    execute: input => directory.delete(input.name, 'workflow'),
  });
}
