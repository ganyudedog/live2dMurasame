import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import type { CliService } from '../../service/CliService.js';
import { isOwner, type CommandContext } from '../../service/commandTypes.js';
import type { PiFileAccess } from '../PiFileAccess.js';

const name = z.string().regex(/^[\p{L}\p{N}_-]{1,80}$/u).refine(value => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value));
const command = z.string().max(100).regex(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/)
  .refine(value => !value.startsWith('workflow.') && value !== 'commands.list');
const text = z.string().trim().min(1);
const bindings = z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const workflow = z.strictObject({
  name, description: text,
  scope: z.strictObject({ channels: z.array(text.max(200)).min(1) }),
  commands: z.array(command).min(1),
  constraints: z.record(command, bindings).default({}).describe('按命令名、参数名绑定固定值，例如 {"example.write":{"target":"fixed-id"}}'),
  body: text,
}).refine(value => Object.keys(value.constraints).every(key => value.commands.includes(key)), '约束必须属于已授权命令');
type Workflow = z.infer<typeof workflow>;

function matchesChannel({ scope }: Workflow, context: CommandContext) {
  return scope.channels.some(channel => channel === '*' || channel === context.conversationId);
}

function readSource(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('工作流必须是 1 MiB 以内的独立文件');
  return fs.readFileSync(file, 'utf8');
}

export function parseWorkflow(source: string) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
  if (!match) throw Error('需要 YAML 前言和工作流正文');
  const header = parse(match[1], { maxAliasCount: 0 });
  if (!header || typeof header !== 'object' || 'body' in header) throw Error('无效工作流前言');
  return workflow.parse({ ...header, body: match[2] });
}

export class WorkflowDirectory {
  private readonly root: string;
  constructor(userData: string) {
    this.root = path.join(userData, 'skills');
  }

  private directory(key: string) {
    const directory = path.join(this.root, name.parse(key));
    for (const target of [this.root, directory]) {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw Error('无效的工作流目录');
    }
    return directory;
  }

  source(key: string) {
    return readSource(path.join(this.directory(key), 'SKILL.md'));
  }

  keys() {
    if (!fs.lstatSync(this.root, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs.readdirSync(this.root).filter(key => name.safeParse(key).success);
  }

  private read(key: string) {
    const item = parseWorkflow(this.source(key));
    if (item.name !== key) throw Error('工作流名称与目录不符');
    return item;
  }

  load(key: string, context: CommandContext) {
    const item = this.read(key);
    if (!matchesChannel(item, context)) throw Error('当前会话未授权');
    return item;
  }

  list(context: CommandContext, cli: CliService) {
    return this.keys().flatMap(key => {
      try {
        const item = this.read(key);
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

  save({ body, ...metadata }: Workflow, replace: boolean) {
    this.write(metadata.name, '---\n' + stringify(metadata) + '---\n' + body + '\n', replace);
    return metadata;
  }

  write(key: string, source: string, replace: boolean) {
    if (!name.safeParse(key).success) throw Error('名称限 1 到 80 个文字、数字、下划线或短横线，请避开系统保留名');
    const directory = this.directory(key);
    const file = path.join(directory, 'SKILL.md');
    const exists = fs.lstatSync(file, { throwIfNoEntry: false });
    if (fs.existsSync(directory) && path.basename(fs.realpathSync(directory)) !== key) {
      throw Error('工作流名称大小写不匹配');
    }
    if (replace) {
      if (!exists?.isFile() || exists.nlink !== 1) throw Error('工作流不存在或文件无效');
    } else if (exists || this.keys().some(other => other.toLowerCase() === key.toLowerCase())) throw Error('工作流已存在，请更换名称');
    if (Buffer.byteLength(source) > 1024 * 1024) throw Error('工作流过大');
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(directory, randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temporary, source, { flag: 'wx', flush: true });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  delete(key: string) {
    const directory = this.directory(key);
    if (path.basename(fs.realpathSync(directory)) !== key) throw Error('工作流名称大小写不匹配');
    fs.unlinkSync(path.join(directory, 'SKILL.md'));
    if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
    return { deleted: key };
  }
}

export function registerWorkflowCommands(cli: CliService, directory: WorkflowDirectory, access: PiFileAccess) {
  cli.register('workflow.list', {
    audience: 'core', skill: 'workflow', schema: z.strictObject({}), description: '查询可用工作流，主人可查看渠道、命令和约束。',
    execute: (_, context) => cli.isAvailable(context) || isOwner(context) ? directory.list(context, cli) : [],
  });
  const management = { skill: 'workflow', audience: 'skill', executionMode: 'sequential' } as const;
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
    ...management, schema: z.strictObject({ name }), description: '按名称删除工作流目录并撤销授权。',
    execute: input => directory.delete(input.name),
  });
}
