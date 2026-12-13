import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { editWorkflow } from '../../../interface/ipc/workflowEditor.js';
import { CliService } from '../service/CliService.js';
import { CallStore } from '../infrastructure/CallStore.js';
import { listWorkflows } from '../infrastructure/commands/registerWorkflowCommands.js';
import { SkillDirectory } from '../infrastructure/SkillDirectory.js';
import { registerSkillCommands } from '../infrastructure/commands/registerSkillCommands.js';

const owner = { owner: 'local', source: 'local', conversationId: 'desktop', local: true };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function setup(root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-test-'))) {
  if (!roots.includes(root)) roots.push(root);
  const directory = new SkillDirectory(root);
  const cli = new CliService(new CallStore(path.join(root, 'ledger.json')), undefined, undefined, undefined, directory);
  registerSkillCommands(cli, directory);
  const execute = vi.fn(() => ({ ok: true }));
  const plugin = { skill: 'ignored', description: 'write', schema: z.strictObject({}), execute };
  cli.registerExternal('notes', 'notes.add', plugin);
  const call = (command: string, args = {}, requestId?: string, invocationId: string = crypto.randomUUID()) =>
    cli.invoke({ command, args, requestId, invocationId, issuedAt: Date.now() }, owner);
  const run = (ticket?: string, id?: string) => call('notes.add', {}, ticket, id);
  const catalog = () => cli.list(owner);
  return { cli, directory, root, execute, plugin, call, run, catalog };
}
const flow = (name: string, execute: boolean) => ({ name, body: 'Read ' + name, mount: [{ command: 'notes.add', execute }] });

it('shares SKILL.md storage, reloads CRUD, and resolves late registrations without trusting plugin metadata', async () => {
  const { cli, directory, root, execute, plugin, call, run, catalog } = setup();
  const check = (skill: string[]) => expect(catalog()).toContainEqual(expect.objectContaining({ name: 'notes.add', skill }));
  check([]);
  expect(await run()).toEqual({ ok: true });
  execute.mockClear();
  const item = flow('review', true);
  item.mount.push({ command: 'notes.future', execute: false });
  expect(await call('skill.create', item)).toMatchObject({ missing: ['notes.future'] });
  expect(fs.readFileSync(path.join(root, 'skills/review/SKILL.md'), 'utf8')).toContain('mount:');
  expect(await call('skill.get', { name: item.name })).toEqual(item);
  expect(await call('skill.list')).toMatchObject([{ name: item.name, missing: ['notes.future'] }]);
  expect(listWorkflows(directory, owner, cli)).toEqual([]);
  expect(() => directory.delete(item.name, 'workflow')).toThrow('类型');
  check(['review']);
  cli.registerExternal('notes', 'notes.future', plugin);
  expect(catalog()).toContainEqual(expect.objectContaining({ name: 'notes.future', skill: ['review'] }));
  await call('skill.update', { ...item, mount: [] });
  check([]);
  const previous = directory.source(item.name);
  const source = '---\nname: review\nmount: [{command: notes.add, execute: false}]\n---\nReview';
  editWorkflow(directory, cli, { action: 'save', key: item.name, source, previous });
  check(['review']);
  expect(() => editWorkflow(directory, cli, { action: 'save', key: item.name, source: source.replace('false', '0'), previous: source })).toThrow();
  await call('skill.delete', { name: item.name });
  check([]);
  expect(execute).not.toHaveBeenCalled();
  expect(await run()).toEqual({ ok: true });
});

it('checks Chinese flow drafts against mount metadata and refreshes mounts without granting workflow access', () => {
  const { cli, directory, plugin, execute } = setup();
  const edit = (input: unknown) => editWorkflow(directory, cli, input);
  const key = '代码审查review';
  const source = '---\nname: 代码审查review\nmount: [{command: gh.pr.review, execute: false}]\n---\n审查代码';
  const invalid = edit({ action: 'inspect', kind: 'flow', key, source: '---\nname: 代码审查review\n---\n审查代码' });
  expect(invalid).toMatchObject({ flow: true, issue: expect.stringContaining('mount') });
  expect(JSON.stringify(invalid)).not.toContain('scope');
  expect(edit({ action: 'save', key, source, previous: null })).toMatchObject({ flow: true, missing: ['gh.pr.review'] });
  const remove = cli.registerExternal('git', 'gh.pr.review', { ...plugin, localOnly: true });
  const review = expect.objectContaining({ name: 'gh.pr.review' });
  expect(edit({ action: 'capabilities', kind: 'flow' })).toContainEqual(review);
  expect(edit({ action: 'capabilities', kind: 'workflow' })).not.toContainEqual(review);
  expect(cli.list(owner)).toContainEqual(expect.objectContaining({ name: 'gh.pr.review', skill: [key] }));
  expect(edit({ action: 'read', key })).toBe(source);
  expect(edit({ action: 'list' })).toMatchObject([{ key, flow: true }]);
  remove();
  expect(edit({ action: 'capabilities', kind: 'flow' })).not.toContainEqual(review);
  expect(execute).not.toHaveBeenCalled();
});

it('keeps the editor kind explicit for inspect, save, delete and list summaries', () => {
  const { cli, directory } = setup();
  const edit = (input: unknown) => editWorkflow(directory, cli, input);
  const flowSource = '---\nname: review\nmount: [{command: notes.add, execute: false}]\n---\nReview';
  expect(edit({ action: 'inspect', kind: 'workflow', source: flowSource })).toMatchObject({ flow: false, issue: expect.stringContaining('流程 Skill') });
  expect(() => edit({ action: 'save', kind: 'workflow', key: 'review', source: flowSource, previous: null })).toThrow('流程 Skill');
  expect(() => edit({ action: 'save', kind: 'flow', key: 'draft', source: '收集反馈', previous: null })).toThrow('工作流');
  expect(directory.keys()).toEqual([]);
  edit({ action: 'save', kind: 'flow', key: 'review', source: flowSource, previous: null });
  edit({ action: 'save', kind: 'workflow', key: 'draft', source: '收集反馈', previous: null });
  expect(edit({ action: 'list' })).toEqual(expect.arrayContaining([
    { key: 'review', flow: true, summary: 'notes.add' },
    expect.objectContaining({ key: 'draft', issue: expect.any(String) }),
  ]));
  expect(() => edit({ action: 'delete', kind: 'workflow', key: 'review', previous: flowSource })).toThrow('流程 Skill');
  edit({ action: 'delete', kind: 'flow', key: 'review', previous: flowSource });
  expect(directory.keys()).toEqual(['draft']);
});

it('gates fresh flows per ticket, replays skipped calls and resets memory on restart', async () => {
  const { cli, root, execute, call, run } = setup();
  await call('skill.create', flow('a', true));
  const missing = { executed: false, error: expect.stringContaining('requestId') };
  expect(await run()).toMatchObject(missing);
  expect(await run('unknown')).toMatchObject(missing);
  cli.claim(owner, 'parent', 'write', 'user');
  expect(await run('parent')).toMatchObject(missing);
  cli.claim(owner, 'closed', 'write', 'child');
  cli.finish(owner, 'closed', {});
  expect(await run('closed')).toMatchObject(missing);
  cli.claim(owner, 'one', 'write', 'child');
  cli.claim(owner, 'two', 'write', 'child');
  expect(execute).not.toHaveBeenCalled();
  const a = { name: 'a', body: 'Read a' };
  expect(await run('one')).toEqual({ executed: true, result: { ok: true }, skills: [a] });
  await call('skill.create', flow('b', false));
  const b = { name: 'b', body: 'Read b' };
  expect(await run('one')).toEqual({ executed: false, skills: [b] });
  const skipped = { executed: false, skills: [a, b] };
  expect(await run('two', 'first')).toEqual(skipped);
  expect(await run('two', 'first')).toEqual(skipped);
  expect(execute).toHaveBeenCalledOnce();
  expect(await run('two', 'second')).toEqual({ ok: true });
  expect(await run('two', 'first')).toEqual(skipped);
  expect(execute).toHaveBeenCalledTimes(2);
  const restarted = setup(root);
  expect(await restarted.run('two')).toEqual(skipped);
  expect(restarted.execute).not.toHaveBeenCalled();
});

it('delivers new skills with a thrown error and replays that receipt only for the same invocation', async () => {
  const { cli, run, call, execute } = setup();
  cli.claim(owner, 'one', 'write', 'child');
  await call('skill.create', flow('review', true));
  execute.mockImplementationOnce(() => { throw Error('offline'); });
  const failure = { executed: true, result: { ok: false, error: 'offline' }, skills: [{ name: 'review', body: 'Read review' }] };
  expect(await run('one', 'first')).toEqual(failure);
  expect(await run('one', 'first')).toEqual(failure);
  expect(execute).toHaveBeenCalledOnce();
  expect(await run('one', 'retry')).toEqual({ ok: true });
  expect(execute).toHaveBeenCalledTimes(2);
  execute.mockImplementationOnce(() => { throw Error('offline'); });
  await expect(run('one', 'later')).rejects.toThrow('offline');
});
