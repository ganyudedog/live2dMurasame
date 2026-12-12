import { describe, expect, it, vi } from 'vitest';
import { createService } from './service.mjs';

function harness() {
  const servers = [], storage = new Map(), sleep = vi.fn(async () => {});
  const cwd = process.cwd();
  const service = createService((_, message, disconnect) => {
    const threadId = `thread-${servers.length + 1}`;
    const server = { message, disconnect, send: vi.fn(), close: vi.fn(() => disconnect(new Error('disconnected'))),
      request: vi.fn(async (_method, params) => ({ thread: { id: params.threadId ?? threadId } })),
      done() {
        message({ method: 'item/completed', params: { item: { type: 'fileChange', changes: [{ path: 'note.txt' }] } } });
        message({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Finished the note.' } } });
        message({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
      } };
    servers.push(server);
    return server;
  }, sleep);
  let seq = 0;
  const invoke = (conversationId, args = {}, requestId = `turn-${++seq}`) => service.execute({ cwd, task: 'inspect', ...args },
    { source: 'any-kernel-approved-source', conversationId, senderId: 'user', requestId }, String(++seq), { storage });
  return { servers, invoke, sleep, service, storage };
}

describe('Codex command', () => {
  it('queries a task id within the bound conversation owner scope', () => {
    const { service, storage } = harness();
    storage.set('tasks', [
      { id: 'group-task', owner: 'group-sender', cwd: process.cwd(), requests: [], status: 'completed', task: 'group work' },
      { id: 'private-task', owner: 'private-owner', cwd: process.cwd(), requests: [], status: 'completed', task: 'private work' },
    ]);
    service.activate({ storage });
    expect(service.list({ principalId: 'group-sender' }, 'group-task').map(row => row.id)).toEqual(['group-task']);
    expect(service.list({ principalId: 'group-sender' }, 'private-task')).toEqual([]);
    service.dispose();
  });
  it('rejects invalid work before launching a process', () => {
    const { invoke, servers } = harness();
    expect(() => invoke('a')).toThrow(/CODEX_CWD_NOT_TRUSTED/);
    invoke('a', { action: 'trust' });
    expect(() => invoke('a', { task: ' ' })).toThrow(/non-empty/);
    expect(() => invoke('a', { cwd: 'not-absolute' })).toThrow(/absolute/);
    expect(() => invoke('a', { images: Array(5).fill('data:image/png;base64,AQID') })).toThrow(/4/);
    expect(() => invoke('a', { images: ['data:image/png;base64,' + Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64')] })).toThrow(/5 MB/);
    expect(servers).toHaveLength(0);
  });

  it('accepts before completion, queues a fourth task and resumes the stored thread', async () => {
    const { servers, invoke } = harness();
    invoke('a', { action: 'trust' });
    const tasks = ['a', 'b', 'c', 'd'].map(id => invoke(id));
    expect(tasks.map(result => result.status)).toEqual(['running','running','running','queued']);
    await vi.waitFor(() => expect(servers[0].request).toHaveBeenCalledWith('turn/start', expect.anything()));
    servers[0].done();
    await vi.waitFor(() => expect(servers).toHaveLength(4));
    for (const server of servers.slice(1)) server.done();
    await vi.waitFor(() => expect(invoke('a', { action: 'status' })).toMatchObject({ status: 'completed', final: 'Finished the note.' }));
    expect(invoke('a', { task: '刚才的任务如何了' })).toMatchObject({ id: tasks[0].id, status: 'completed' });
    expect(servers).toHaveLength(4);
    const next = invoke('a', { action: 'continue', taskId: tasks[0].id });
    expect(next.id).toBe(tasks[0].id);
    await vi.waitFor(() => expect(servers.at(-1).request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 'thread-1' })));
    servers.at(-1).done();
    const other = invoke('a', { action: 'new' });
    expect(other.id).not.toBe(next.id);
    expect(invoke('a')).toMatchObject({ status: 'choose_task' });
    await vi.waitFor(() => expect(servers.at(-1).request).toHaveBeenCalledWith('turn/start', expect.anything()));
    servers.at(-1).done();
  });
  it('does not create a new row when a delegated continuation has an explicit task id', () => {
    const { service, storage } = harness();
    const cwd = process.cwd();
    storage.set('directories', [cwd]);
    const existing = { id: 'known-task', owner: 'user', cwd, requests: [], status: 'completed', task: 'original' };
    storage.set('tasks', [existing]);
    expect(() => service.execute({ action: 'new', taskId: 'known-task', cwd, task: 'another task' },
      { owner: 'user' }, 'delegated', { storage })).toThrow(/taskId must use action="continue"/);
    expect(storage.get('tasks')).toEqual([existing]);
  });
  it('returns a receipt for approvals and can only answer from a subsequent authorized turn', async () => {
    const { servers, invoke } = harness();
    invoke('a', { action: 'trust' });
    const task = invoke('a', {}, 'original');
    const server = servers[0];
    await vi.waitFor(() => expect(server.request).toHaveBeenCalledWith('turn/start', expect.anything()));
    server.message({ id: 42, method: 'item/commandExecution/requestApproval', params: { command: 'test' } });
    const pending = invoke('a', { action: 'status' });
    expect(pending).toMatchObject({ id: task.id, status: 'needs_approval' });
    const answer = { action: 'answer', decision: 'decline', approvalId: pending.approvalId };
    expect(() => invoke('a', answer, 'original')).toThrow();
    expect(() => invoke('b', answer)).toThrow();
    expect(invoke('a', answer).status).toBe('running');
    expect(server.send).toHaveBeenCalledWith({ id: 42, result: { decision: 'decline' } });
    server.done();
  });
  it('keeps a task alive for 19 minutes and reports once to the originating route across owner channels', async () => {
    vi.useFakeTimers();
    const { servers, service, storage } = harness();
    const publishResult = vi.fn();
    const host = { storage, publishResult, captureReturnRoute: () => 'original-qq-message' };
    const ctx = { source: 'qq', conversationId: 'private', senderId: '123', principalId: 'local-owner' };
    const call = (args, id, scope = ctx) => service.execute({ cwd: process.cwd(), ...args }, scope, id, host);
    try {
      call({ action: 'trust' }, 'trust');
      const accepted = call({ task: 'work' }, 'submit');
      await vi.advanceTimersByTimeAsync(19 * 60000);
      expect(call({ task: 'work' }, 'submit').id).toBe(accepted.id);
      const other = { ...ctx, source: 'another-channel', senderId: '456' };
      expect(call({ action: 'status' }, 'check', other)).toMatchObject({ id: accepted.id, status: 'running' });
      expect(call({ action: 'status' }, 'group', { ...other, principalId: 'group-sender' })).toEqual({ tasks: [] });
      expect(servers).toHaveLength(1);
      servers[0].done();
      await vi.advanceTimersByTimeAsync(0);
      expect(publishResult).toHaveBeenCalledTimes(1);
      expect(publishResult).toHaveBeenCalledWith('original-qq-message', expect.any(String), accepted.id, 'completed', 'Finished the note.');
    } finally { service.dispose(); vi.useRealTimers(); }
  });
  it('reconciles an interrupted turn on activation and retries a failed result publication without running it again', async () => {
    vi.useFakeTimers();
    const methods = [];
    const connect = vi.fn(() => ({
      request: async method => {
        methods.push(method);
        return method === 'thread/read' ? { thread: { turns: [
          { id: 'other', status: 'completed', items: [{ type: 'agentMessage', text: 'unrelated' }] },
          { id: 'original', status: 'completed', items: [{ type: 'agentMessage', text: 'confirmed' }] },
        ] } } : {};
      }, close() {}, send() {},
    }));
    const storage = new Map([['tasks', [{ id: 't', owner: 'owner', cwd: process.cwd(), status: 'running',
      route: 'route1', requestKey: 'req', threadId: 'thread1', turnId: 'original', requests: ['req'] }]]]);
    const delivered = [];
    let online = false;
    const service = createService(connect);
    try {
      service.activate({ storage, publishResult: (...args) => {
        if (!online) throw Error('store unavailable');
        delivered.push(args);
      } });
      await vi.advanceTimersByTimeAsync(0);
      expect(storage.get('tasks')[0].status).toBe('completed');
      expect(delivered).toHaveLength(0);
      online = true;
      await vi.advanceTimersByTimeAsync(6000);
      expect(delivered.map(([, , , status]) => status)).toEqual(['unknown','completed']);
      expect(delivered.at(-1)).toEqual(['route1','req-resolved','t','completed','confirmed']);
      expect(methods).toEqual(['initialize', 'thread/read']);
      expect(storage.get('tasks')[0].reports).toEqual([]);
    } finally { service.dispose(); vi.useRealTimers(); }
  });

  it('does not charge a long approval wait against the execution deadline', async () => {
    vi.useFakeTimers();
    const { servers, service, invoke } = harness();
    try {
      invoke('a', { action: 'trust' });
      invoke('a');
      await vi.advanceTimersByTimeAsync(10 * 60000);
      servers[0].message({ id: 7, method: 'item/commandExecution/requestApproval', params: { command: 'test' } });
      await vi.advanceTimersByTimeAsync(60 * 60000);
      const pending = invoke('a', { action: 'status' });
      expect(pending.status).toBe('needs_approval');
      invoke('a', { action: 'answer', decision: 'accept', approvalId: pending.approvalId });
      await vi.advanceTimersByTimeAsync(9 * 60000);
      expect(invoke('a', { action: 'status' }).status).toBe('running');
      servers[0].done();
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke('a', { action: 'status' }).status).toBe('completed');
    } finally { service.dispose(); vi.useRealTimers(); }
  });
  it('repairs a legacy writer rejection without replaying a confirmed delivery or assuming an ambiguous disconnect failed', () => {
    const { service, storage, servers } = harness();
    const row = { id: 't', owner: 'user', cwd: process.cwd(), route: 'r', requestKey: 'q', requests: ['q'],
      status: 'unknown', threadId: 'old', final: 'thread old already has an active writer', progress: '' };
    storage.set('tasks', [row, { ...row, id: 'ambiguous', final: 'disconnected' }]);
    const publishResult = vi.fn();
    const host = { storage, publishResult };
    service.activate(host);
    expect(service.execute({ action: 'status', taskId: 't' }, { owner: 'user' }, 'q2', host)).toMatchObject({
      status: 'failed', phase: 'thread/resume', final: expect.stringContaining('本次任务未启动'),
    });
    expect(service.execute({ action: 'status', taskId: 'ambiguous' }, { owner: 'user' }, 'q3', host).status).toBe('unknown');
    expect(servers).toHaveLength(0);
    expect(publishResult).not.toHaveBeenCalled();
    service.dispose();
  });
  it('uses the original instructions and thread when the owner explicitly retries an unstarted turn', async () => {
    const { service, storage, servers } = harness();
    const cwd = process.cwd();
    storage.set('directories', [cwd]);
    storage.set('tasks', [{ id: 'old', owner: 'user', cwd, requests: [], status: 'failed', phase: 'thread/resume',
      threadId: 'one', task: 'read package.json and reply yes' }]);
    try {
      const host = { storage };
      const call = (args, id) => service.execute({ ...args, taskId: 'old' }, { owner: 'user' }, id, host);
      expect(call({ action: 'status' }, 'check').status).toBe('failed');
      expect(servers).toHaveLength(0);
      call({ action: 'continue' }, 'explicit');
      servers[0].message({ method: 'turn/completed', params: { turn: { id: 'previous', status: 'completed' } } });
      await vi.waitFor(() => expect(servers[0].request).toHaveBeenCalledWith('turn/start', {
        threadId: 'one', input: [{ type: 'text', text: 'read package.json and reply yes' }],
      }));
      expect(call({ action: 'status' }, 'check2').status).toBe('running');
      servers[0].done();
      await vi.waitFor(() => expect(call({ action: 'status' }, 'check3').status).toBe('completed'));
      expect(servers).toHaveLength(1);
    } finally { service.dispose(); }
  });
  it('bounds 429 retries and keeps an interrupted outcome distinguishable', async () => {
    const { servers, invoke, sleep, service } = harness();
    invoke('a', { action: 'trust' });
    invoke('a');
    for (let n = 0; n < 3; n++) {
      await vi.waitFor(() => expect(servers[n]?.request).toHaveBeenCalledWith('turn/start', expect.anything()));
      servers[n].message({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'HTTP 429' } } } });
    }
    await vi.waitFor(() => expect(invoke('a', { action: 'status' })).toMatchObject({ status: 'failed', final: 'HTTP 429' }));
    expect(sleep.mock.calls).toEqual([[500], [1000]]);
    invoke('b');
    await vi.waitFor(() => expect(servers.at(-1).request).toHaveBeenCalledWith('turn/start', expect.anything()));
    servers.at(-1).disconnect(new Error('disconnected'));
    await vi.waitFor(() => expect(invoke('b', { action: 'status' }).status).toBe('unknown'));
    service.dispose();
    expect(() => invoke('c')).toThrow('Plugin stopped');
  });
});
