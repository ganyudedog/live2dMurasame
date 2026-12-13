import { z } from 'zod';
import { parseWorkflow, type WorkflowDirectory } from '../../modules/cli/infrastructure/commands/registerWorkflowCommands.js';
import type { CliService } from '../../modules/cli/service/CliService.js';

const key = z.string().min(1).max(80);
const source = z.string().refine(text => Buffer.byteLength(text) <= 1024 * 1024, '工作流超过 1 MiB');
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('capabilities') }),
  z.strictObject({ action: z.literal('read'), key }),
  z.strictObject({ action: z.literal('inspect'), key: key.optional(), source }),
  z.strictObject({ action: z.literal('save'), key, source, previous: source.nullable() }),
  z.strictObject({ action: z.literal('delete'), key, previous: source }),
]);

function inspect(cli: CliService, text: string, name?: string) {
  try {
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
    return { issue, body: text };
  }
}

export function editWorkflow(directory: WorkflowDirectory, cli: CliService, input: unknown) {
  const op = request.parse(input);
  switch (op.action) {
    case 'capabilities': return cli.workflowCapabilities();
    case 'inspect': return inspect(cli, op.source, op.key);
    case 'list': return directory.keys().flatMap(key => {
      try {
        const check = inspect(cli, directory.source(key), key);
        return [{ key, issue: 'issue' in check ? check.issue : undefined }];
      } catch { return []; }
    });
    case 'read': return directory.source(op.key);
    case 'save':
    case 'delete': {
      if (op.previous !== null && directory.source(op.key) !== op.previous) throw Error('文件已更改，请重新打开');
      if (op.action === 'delete') return directory.delete(op.key);
      directory.write(op.key, op.source, op.previous !== null);
      return inspect(cli, op.source, op.key);
    }
  }
}
