import { z } from 'zod';
import { parseKnowledge } from '../../modules/cli/infrastructure/commands/registerKnowledgeCommands.js';
import { parseWorkflow } from '../../modules/cli/infrastructure/commands/registerWorkflowCommands.js';
import { parseFrontMatter, skillKindOf, type SkillDirectory, type SkillKind } from '../../modules/cli/infrastructure/SkillDirectory.js';
import { parseFlow } from '../../modules/cli/infrastructure/commands/registerSkillCommands.js';
import type { CliService } from '../../modules/cli/service/CliService.js';

const key = z.string().min(1).max(80);
const source = z.string().refine(text => Buffer.byteLength(text) <= 1024 * 1024, '工作流超过 1 MiB');
const kind = z.enum(['workflow', 'flow', 'knowledge']).optional();
type Kind = z.infer<typeof kind>;
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('capabilities'), kind }),
  z.strictObject({ action: z.literal('read'), key }),
  z.strictObject({ action: z.literal('inspect'), kind, key: key.optional(), source }),
  z.strictObject({ action: z.literal('save'), kind, key, source, previous: source.nullable() }),
  z.strictObject({ action: z.literal('delete'), kind, key, previous: source }),
]);

const LABELS: Record<SkillKind, string> = {
  workflow: '工作流',
  flow: '流程 Skill',
  knowledge: '知识库',
};

function detectedFrontMatterKind(text: string): SkillKind | null {
  try {
    const frontMatter = parseFrontMatter(text) as Record<string, unknown>;
    if (Object.hasOwn(frontMatter, 'mount')) return 'flow';
    if (frontMatter.kind === 'knowledge') return 'knowledge';
    if (Object.hasOwn(frontMatter, 'commands')) return 'workflow';
    return null;
  } catch {
    return null;
  }
}

function mismatchMessage(expected: SkillKind, actual: SkillKind): string {
  if (expected === 'workflow' && actual === 'flow') {
    return '内容包含 mount，属于流程 Skill，请在「流程 Skill」中编辑或去掉 mount';
  }
  if (expected === 'workflow' && actual === 'knowledge') {
    return '内容包含 kind: knowledge，属于知识库，请在「知识库」中编辑';
  }
  if (expected === 'flow') {
    return `内容不是流程 Skill，请在「${LABELS[actual]}」中编辑`;
  }
  return `内容不是知识库，请在「${LABELS[actual]}」中编辑`;
}

function inspect(cli: CliService, text: string, name?: string, expected?: Kind) {
  const explicit = detectedFrontMatterKind(text);
  if (expected && explicit && explicit !== expected) {
    return { kind: expected, flow: expected === 'flow', issue: mismatchMessage(expected, explicit), body: text };
  }
  const resolved: SkillKind = expected ?? explicit ?? skillKindOf(text);
  const flow = resolved === 'flow';
  try {
    if (resolved === 'flow') {
      const item = parseFlow(text, name);
      return { kind: resolved, flow: true, ...item, missing: cli.missingMounts(item.mount) };
    }
    if (resolved === 'knowledge') {
      const item = parseKnowledge(text, name);
      return {
        kind: resolved,
        flow: false,
        name: item.name,
        description: item.description,
        aliases: item.aliases,
        channels: item.scope.channels,
        body: item.body,
      };
    }
    const item = parseWorkflow(text);
    if (name && item.name !== name) throw Error('前言中的 name 必须与工作流名称一致');
    const details = {
      kind: resolved,
      flow: false,
      name: item.name,
      description: item.description,
      channels: item.scope.channels,
      commands: item.commands,
      constraints: item.constraints,
      body: item.body,
    };
    try {
      cli.validateWorkflow(item);
      return details;
    } catch (error) {
      return { ...details, issue: (error as Error).message };
    }
  } catch (error) {
    const issue = error instanceof z.ZodError ? '请检查前言或正文中的 ' + error.issues.map(i => i.path.join('.') || i.message).join('、') : (error as Error).message;
    return { kind: resolved, flow, issue, body: text };
  }
}

function summaryOf(check: ReturnType<typeof inspect>) {
  if ('mount' in check && check.mount) return check.mount.map(item => item.command).join('、');
  return 'description' in check ? check.description : undefined;
}

/** 声明了类型的写入必须与内容一致，界面不能把一种 SKILL.md 存成另一种。 */
function assertKind(text: string, expected: Kind) {
  if (!expected) return;
  const actual = skillKindOf(text);
  if (actual !== expected) throw Error(mismatchMessage(expected, actual));
}

export function editWorkflow(directory: SkillDirectory, cli: CliService, input: unknown) {
  const op = request.parse(input);
  switch (op.action) {
    case 'capabilities':
      if (op.kind === 'knowledge') return [];
      return op.kind === 'flow' ? cli.mountCapabilities() : cli.workflowCapabilities();
    case 'inspect':
      return inspect(cli, op.source, op.key, op.kind);
    case 'list':
      return directory.keys().flatMap(key => {
        try {
          const check = inspect(cli, directory.source(key), key);
          const summary = summaryOf(check);
          return [{
            key,
            ...(check.kind === 'knowledge' ? { kind: 'knowledge' as const } : {}),
            ...(check.flow ? { flow: true } : {}),
            issue: 'issue' in check ? check.issue : undefined,
            ...(summary ? { summary } : {}),
          }];
        } catch { return []; }
      });
    case 'read':
      return directory.source(op.key);
    case 'save':
    case 'delete': {
      if (op.previous !== null && directory.source(op.key) !== op.previous) throw Error('文件已更改，请重新打开');
      if (op.action === 'delete') {
        assertKind(op.previous, op.kind);
        const actual = skillKindOf(op.previous);
        const result = directory.delete(op.key, actual);
        if (actual === 'flow' || actual === 'knowledge') cli.reloadSkills();
        return result;
      }
      assertKind(op.source, op.kind);
      const actual = skillKindOf(op.source);
      if (actual === 'flow') parseFlow(op.source, op.key);
      if (actual === 'knowledge') parseKnowledge(op.source, op.key);
      directory.write(op.key, op.source, op.previous !== null);
      if (actual === 'flow' || actual === 'knowledge') cli.reloadSkills();
      return inspect(cli, op.source, op.key);
    }
  }
}
