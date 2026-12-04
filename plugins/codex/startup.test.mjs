import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createService, openServer } from './service.mjs';

it('initializes the installed app-server without a global CLI or login', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'codex-plugin-startup-'));
  let server, timer;
  try {
    vi.stubEnv('PATH', '');
    vi.stubEnv('CODEX_HOME', cwd);
    server = openServer(cwd, () => {}, () => {});
    const result = await Promise.race([
      server.request('initialize', { clientInfo: { name: 'live2d_test', version: '1' } }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('app-server initialize timed out')), 10000); }),
    ]);
    expect(result.userAgent).toEqual(expect.any(String));
  } finally {
    clearTimeout(timer);
    server?.close();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 15000);

it('reports a real writer rejection before submitting work and can resume the same thread after release', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'codex-writer-'));
  let writer, reader, service;
  try {
    vi.stubEnv('CODEX_HOME', cwd);
    writer = openServer(cwd, () => {}, () => {});
    const hello = { clientInfo: { name: 'writer_fixture', version: '1' }, capabilities: { experimentalApi: true } };
    await writer.request('initialize', hello);
    writer.send({ method: 'initialized' });
    const { thread } = await writer.request('thread/start', { cwd });
    await writer.request('thread/inject_items', { threadId: thread.id, items: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'local fixture' }] },
    ] });
    await vi.waitFor(async () => expect((await stat(thread.path)).size).toBeGreaterThan(0));

    const task = { id: 'existing', status: 'completed', owner: 'user', threadId: thread.id, cwd, requests: [], route: 'original' };
    const host = { storage: new Map([['tasks', [task]], ['directories', [cwd]]]), publishResult: vi.fn() };
    const methods = [];
    service = createService((...args) => {
      const server = openServer(...args);
      return { ...server, request: (method, params) => {
        methods.push(method);
        return server.request(method, params);
      } };
    });
    const call = (action, id) => service.execute({ action, cwd, task: 'read', taskId: task.id }, { owner: 'user' }, id, host);
    call('continue', 'retry');
    await vi.waitFor(() => expect(call('status', 'query')).toMatchObject({
      status: 'failed', phase: 'thread/resume', threadId: thread.id, final: expect.stringContaining('本次任务未启动'),
    }), { timeout: 5000 });
    expect(call('continue', 'retry').status).toBe('failed');
    expect(methods).toEqual(['initialize', 'thread/resume']);
    expect(host.publishResult).toHaveBeenCalledTimes(1);
    expect(host.publishResult).toHaveBeenCalledWith('original', expect.any(String), task.id, 'failed', expect.stringContaining(thread.id));

    writer.close();
    reader = openServer(cwd, () => {}, () => {});
    await reader.request('initialize', hello);
    reader.send({ method: 'initialized' });
    await vi.waitFor(async () => expect((await reader.request('thread/resume', { cwd, threadId: thread.id })).thread.id).toBe(thread.id),
      { timeout: 5000 });
  } finally {
    service?.dispose();
    writer?.close();
    reader?.close();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}, 20000);
