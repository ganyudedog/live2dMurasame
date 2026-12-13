import { z } from 'zod';
import { parseWorkflow } from '../../modules/cli/infrastructure/commands/registerWorkflowCommands.js';
import { isFlow, type SkillDirectory } from '../../modules/cli/infrastructure/SkillDirectory.js';
import { parseFlow } from '../../modules/cli/infrastructure/commands/registerSkillCommands.js';
import type { CliService } from '../../modules/cli/service/CliService.js';

const key = z.string().min(1).max(80);
const source = z.string().refine(text => Buffer.byteLength(text) <= 1024 * 1024, '工作流超过 1 MiB');
const kind = z.enum(['workflow', 'flow']).optional();
type Kind = z.infer<typeof kind>;
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('capabilities'), kind }),
  z.strictObject({ action: z.literal('read'), key }),
  z.strictObject({ action: z.literal('inspect'), kind, key: key.optional(), source }),
  z.strictObject({ action: z.literal('save'), kind, key, source, previous: source.nullable() }),
  z.strictObject({ action: z.literal('delete'), kind, key, previous: source }),
]);

const MISMATCH = {
  workflow: '内容包含 mount，属于流程 Skill，请在「流程 Skill」中编辑或去掉 mount',
  flow: '内容不是流程 Skill，请在「工作流」中编辑',
} as const;

function inspect(cli: CliService, text: string, name?: string, expected?: Kind) {
  if (expected === 'workflow' && isFlow(text)) return { flow: false, issue: MISMATCH.workflow, body: text };
  const flow = expected === 'flow' || isFlow(text);
  try {
    if (flow) {
      const item = parseFlow(text, name);
      return { flow, ...item, missing: cli.missingMounts(item.mount) };
    }
    const item = parseWorkflow(text);
    if (name && item.name !== name) throw Error('前言中的 name 必须与工作流名称一致');
    const details = { name: item.name, description: item.description, channels: item.scope.channels,
      commands: item.commands, constraints: item.constraints, body: item.body };
    try {
      cli.validateWorkflow(item);
      return details;
    } catch (error) {
      return { ...details, issue: (error as Error).message };
    }
  } catch (error) {
    const issue = error instanceof z.ZodError ? '请检查前言或正文中的 ' + error.issues.map(i => i.path.join('.') || i.message).join('、') : (error as Error).message;
    return { flow, issue, body: text };
  }
}

function summaryOf(check: ReturnType<typeof inspect>) {
  if ('mount' in check && check.mount) return check.mount.map(item => item.command).join('、');
  return 'description' in check ? check.description : undefined;
}

/** 声明了类型的写入必须与内容一致，界面不能把一种 SKILL.md 存成另一种。 */
function assertKind(text: string, expected: Kind) {
  if (expected && isFlow(text) !== (expected === 'flow')) throw Error(MISMATCH[expected]);
}

export function editWorkflow(directory: SkillDirectory, cli: CliService, input: unknown) {
  const op = request.parse(input);
  switch (op.action) {
    case 'capabilities': return op.kind === 'flow' ? cli.mountCapabilities() : cli.workflowCapabilities();
    case 'inspect': return inspect(cli, op.source, op.key, op.kind);
    case 'list': return directory.keys().flatMap(key => {
      try {
        const check = inspect(cli, directory.source(key), key);
        const summary = summaryOf(check);
        return [{ key, ...('flow' in check && check.flow ? { flow: true } : {}), issue: 'issue' in check ? check.issue : undefined,
          ...(summary ? { summary } : {}) }];
      } catch { return []; }
    });
    case 'read': return directory.source(op.key);
    case 'save':
    case 'delete': {
      if (op.previous !== null && directory.source(op.key) !== op.previous) throw Error('文件已更改，请重新打开');
      if (op.action === 'delete') {
        assertKind(op.previous, op.kind);
        const flow = isFlow(op.previous);
        const result = directory.delete(op.key, flow ? 'flow' : 'workflow');
        if (flow) cli.reloadSkills();
        return result;
      }
      assertKind(op.source, op.kind);
      const flow = isFlow(op.source);
      if (flow) parseFlow(op.source, op.key);
      directory.write(op.key, op.source, op.previous !== null);
      if (flow) cli.reloadSkills();
      return inspect(cli, op.source, op.key);
    }
  }
}
