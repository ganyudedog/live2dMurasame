import { z } from 'zod';
import type { CliService } from '../../service/CliService.js';
import { skillName, parseFrontMatter, type SkillDirectory } from '../SkillDirectory.js';

const key = z.strictObject({ name: skillName });
const flow = key.extend({
  mount: z.array(z.strictObject({ command: z.string().trim().min(1).max(100), execute: z.boolean() }))
    .refine(items => new Set(items.map(item => item.command)).size === items.length, '同一命令不能重复挂载'),
  body: z.string().trim().min(1),
});
export type Flow = z.infer<typeof flow>;

export function parseFlow(source: string, expected?: string) {
  const item = flow.parse(parseFrontMatter(source));
  if (expected && item.name !== expected) throw Error('流程名称与目录不符');
  return item;
}

export function readFlows(files: SkillDirectory) {
  return files.keys().sort().flatMap(key => {
    try { return [parseFlow(files.source(key), key)]; }
    catch { return []; } // One invalid file must not hide unrelated flows.
  });
}

export function registerSkillCommands(cli: CliService, files: SkillDirectory) {
  const management = { audience: 'skill', executionMode: 'sequential', omitFromEpisode: true, workflowEligible: false } as const;
  cli.register('skill.list', { ...management, description: '列出流程及挂载状态', schema: z.strictObject({}),
    execute: () => readFlows(files).map(({ name, mount }) => ({ name, mount, missing: cli.missingMounts(mount) })) });
  cli.register('skill.get', { ...management, description: '读取指定流程的挂载与正文', schema: key,
    execute: ({ name }) => parseFlow(files.source(name), name) });
  for (const action of ['create', 'update']) {
    cli.register('skill.' + action, { ...management, schema: flow,
      description: (action === 'create' ? '新建' : '整份替换') + '流程。mount 中的 command 指定命令，execute 为 false 时首次只加载正文，不执行命令。',
      execute: ({ body, ...metadata }) => {
        files.save({ ...metadata, body }, action === 'update');
        cli.reloadSkills();
        return { name: metadata.name, missing: cli.missingMounts(metadata.mount) };
      },
    });
  }
  cli.register('skill.delete', { ...management, description: '删除流程并解除挂载', schema: key,
    execute: ({ name }) => {
      const result = files.delete(name, 'flow');
      cli.reloadSkills();
      return result;
    } });
}
