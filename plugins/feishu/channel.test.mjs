import { describe, it, expect, vi } from 'vitest';
import { startService } from './main.mjs';
import { feishuPlugin } from './index.tsx';
import { ReminderRuntime } from '../../src/app/modules/ai/modules/reminders/ReminderRuntime';


const sdk = vi.hoisted(() => ({ handlers: new Map(), resource: vi.fn(), reply: vi.fn(), create: vi.fn() }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ LarkChannel: class {
  rawClient = { im: { messageResource: { get: sdk.resource }, message: { reply: sdk.reply, create: sdk.create } }, application: { applicationCollaborators: {
    get: async () => ({ code: 0, data: { collaborators: [{ user_id: 'ou_owner', type: 'owner' }] } }),
  } } };
  on(name, listener) { sdk.handlers.set(name, listener); }
  async connect() {}
  async disconnect() {}
} }));

describe('Feishu channel', () => {
  it('routes allowed messages once and keeps a disconnected reply until acknowledgement', async () => {
    const listeners = new Set();
    const values = new Map();
    const storage = {
      get: key => values.get(key),
      getTransient: key => values.get(`transient:${key}`),
      setTransient(key, value) { values.set(`transient:${key}`, value); listeners.forEach(fn => fn(key)); },
      set(key, value) { values.set(key, value); listeners.forEach(fn => fn(key)); },
      delete(key) { values.delete(key); listeners.forEach(fn => fn(key)); },
      deleteTransient(key) { const deleted = values.delete(`transient:${key}`); if (deleted) listeners.forEach(fn => fn(key)); return deleted; },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
    const report = vi.fn();
    const stopService = startService(storage, report);
    storage.set('settings', { enabled: true, appId: 'demo', appSecret: 'example' });
    const sendText = vi.fn(() => ({ accepted: true }));
    let respond, deliverReport;
    const channel = { sendText, onResponse: fn => { respond = fn; return () => {}; }, dispose: vi.fn() };
    const disposers = [];
    const context = { manifest: feishuPlugin.manifest, windowKind: 'pet', host: { ai: { openChannel: options => { deliverReport = options.deliverReport; return channel; } } }, storage, subscriptions: { add: fn => disposers.push(fn) }, logger: { warn: vi.fn() } };
    try {
      await feishuPlugin.activate(context);
      const message = { messageId: 'om_in', chatId: 'oc_chat', senderId: 'owner', content: 'hello', chatType: 'group', mentionedBot: false };
      sdk.handlers.get('message')(message);

      expect(sendText).not.toHaveBeenCalled();
      const dm = { ...message, chatType: 'p2p' };
      sdk.handlers.get('message')(dm);
      sdk.handlers.get('message')(dm);
      await vi.waitFor(() => expect(sendText).toHaveBeenCalledTimes(1));
      expect(sendText.mock.calls[0][0]).toMatchObject({ text: 'hello', conversationId: 'oc_chat', sender: { id: 'owner' } });
      sdk.handlers.get('reconnecting')();
      expect(report).toHaveBeenCalledWith('connection.reconnecting', {}, false);
      respond({ requestId: 'feishu:om_in', status: 'done', text: 'done' });
      await vi.waitFor(async () => expect(await storage.get('pendingReplies')).toHaveLength(1));
      expect(sdk.reply).not.toHaveBeenCalled();
      let rejectFirst;
      sdk.reply.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
      let accept;
      sdk.reply.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
      sdk.handlers.get('reconnected')();
      sdk.handlers.get('reconnected')();
      expect(report).toHaveBeenCalledWith('connection.reconnected', {}, false);
      expect(sdk.reply).toHaveBeenCalledTimes(1);
      expect(sdk.reply.mock.calls[0][0]).toMatchObject({ path: { message_id: 'om_in' }, data: { content: JSON.stringify({ text: 'done' }) } });
      rejectFirst(new Error('connection lost'));
      await vi.waitFor(() => expect(sdk.reply).toHaveBeenCalledTimes(2));
      expect(report).toHaveBeenCalledWith('delivery.failed', expect.objectContaining({ messageId: 'om_in', reason: 'connection lost', attempt: 1 }), true);
      expect(sdk.reply.mock.calls[1][0].data.uuid).toBe(sdk.reply.mock.calls[0][0].data.uuid);
      accept({ code: 0, data: { message_id: 'om_out' } });
      await vi.waitFor(async () => expect(await storage.get('pendingReplies')).toEqual([]));
      expect(report).toHaveBeenCalledWith('delivery.succeeded', expect.objectContaining({ messageId: 'om_in', attempt: 1 }), false);
      expect(storage.get('message.om_in')).toEqual({ replyMessageId: 'om_out' });
      storage.set('reply.om_in', { messageId: 'om_in', text: 'done' });
      sdk.handlers.get('reconnected')();
      expect(sdk.reply).toHaveBeenCalledTimes(2);
      const taskReport = { id: 'result_one', requestId: 'feishu:om_in', conversationId: 'oc_chat', text: '任务已完成' };
      sdk.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_report' } });
      await deliverReport(taskReport);
      await vi.waitFor(() => expect(storage.get('delivery.result_one')).toEqual({ replyMessageId: 'om_report' }));
      expect(await deliverReport(taskReport)).toEqual({ accepted: true, receiptId: 'om_report' });
      expect(sdk.reply.mock.calls[2][0].path).toEqual({ message_id: 'om_in' });
      expect(sdk.reply.mock.calls[2][0].data.uuid).not.toBe(sdk.reply.mock.calls[0][0].data.uuid);
      expect(sdk.reply).toHaveBeenCalledTimes(3);
      respond({ requestId: 'child:internal', status: 'done', text: '内部回执' });
      expect(storage.get('pendingReplies')).toEqual([]);
      sdk.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_nested' } });
      await deliverReport({ ...taskReport, id: 'nested', requestId: 'child:internal' });
      await vi.waitFor(() => expect(storage.get('delivery.nested')).toEqual({ replyMessageId: 'om_nested' }));
      expect(sdk.create.mock.lastCall[0].data.receive_id).toBe('oc_chat');
      sdk.create.mockClear();
      sdk.reply.mockResolvedValueOnce({ code: 99992354, msg: 'invalid open_message_id' });
      await deliverReport({ ...taskReport, id: 'invalid' });
      await vi.waitFor(() => expect(storage.get('delivery.invalid')).toMatchObject({ permanent: true }));
      expect(storage.get('pendingReplies')).toEqual([]);
      expect(await deliverReport({ ...taskReport, id: 'invalid' })).toBe('rejected');
      for (const [status, text, expected] of [
        ['error', '', '这轮对话处理失败。'],
        ['cancelled', '', '这轮对话已取消。'],
        ['done', '   ', '这轮对话没有生成文字回复。'],
      ]) {
        const messageId = `om_${status}`;
        sdk.handlers.get('message')({ ...dm, messageId, replyToMessageId: status === 'error' ? 'om_out' : 'om_report' });
        await vi.waitFor(() => expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ requestId: `feishu:${messageId}` })));
        expect(sendText.mock.lastCall[0].replyToRequestId).toBe(status === 'error' ? 'feishu:om_in' : 'result_one');
        expect(storage.get(`message.${messageId}`).text).toBe('hello');
        sdk.reply.mockRejectedValueOnce(new Error('temporary failure'));
        sdk.reply.mockResolvedValueOnce({ code: 0, data: { message_id: `receipt_${status}` } });
        respond({ requestId: `feishu:${messageId}`, status, text });
        await vi.waitFor(() => expect(storage.get('deliveryError')).toBe('temporary failure'));
        expect(storage.get(`message.${messageId}`).text).toBe('hello');
        expect(storage.get('pendingReplies')[0].text).toBe(expected);
        await vi.waitFor(() => expect(storage.get(`message.${messageId}`)).toEqual({ replyMessageId: `receipt_${status}` }), { timeout: 2000 });
      }
      disposers.splice(0).forEach(dispose => dispose());
      await feishuPlugin.activate(context);
      sdk.handlers.get('message')(dm);
      expect(sendText).toHaveBeenCalledTimes(4);
      disposers.splice(0).forEach(dispose => dispose());
      const source = 'plugin:live2d.feishu';
      const dueAt = Date.now() - 1000;
      let stored = JSON.stringify([{ id: 'reminder_feishu:om_in:7:0', dueAt, sentence: '', task: '调研', cron: '0 16 * * *', timezone: 'Asia/Shanghai',
        channel: { kind: 'channel', channelId: 'old', source, conversationId: 'oc_chat', requestId: 'feishu:om_in' },
        history: { sender: { id: 'ou_owner' }, archive: { platform: 'feishu', scope: 'private', id: 'oc_chat' } } }]);
      vi.stubGlobal('localStorage', { getItem: () => stored, setItem: (_, value) => { stored = value; } });
      const runtime = new ReminderRuntime({ desktopDeliver: vi.fn() });
      try {
        channel.id = 'current';
        channel.options = { conversationId: 'feishu' };
        context.host.reminders = { pendingChannels: () => runtime.pendingChannels(source), registerChannel: runtime.registerChannel.bind(runtime),
          confirmDelivery: (id, ok) => runtime.confirmDelivery(id, ok, source) };
        await feishuPlugin.activate(context);
        await vi.waitFor(() => expect(storage.get('connection')).toBe('connected'));
        await vi.waitFor(() => expect(sendText).toHaveBeenCalledTimes(5));
        const request = sendText.mock.calls.at(-1)[0];
        expect(request).toMatchObject({ inboxKind: 'reminder', isOwner: true, conversationId: 'oc_chat', text: '调研' });
        let acknowledge;
        sdk.create.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
        respond({ requestId: request.requestId, status: 'done', text: '处理中' });
        await vi.waitFor(() => expect(sdk.create).toHaveBeenCalledOnce());
        expect(JSON.parse(stored)[0].submittedText).toBe('处理中');
        acknowledge({ code: 0, data: { message_id: 'om_sent' } });
        await vi.waitFor(() => expect(JSON.parse(stored)[0].dueAt).toBeGreaterThan(dueAt));
        sdk.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_result' } });
        await deliverReport({ id: 'result_two', requestId: request.requestId, conversationId: 'oc_chat', text: '调研结果' });
        await vi.waitFor(() => expect(sdk.create).toHaveBeenCalledTimes(2));
        for (const [body] of sdk.create.mock.calls) expect(body.data.receive_id).toBe('oc_chat');
      } finally { runtime.dispose(); vi.unstubAllGlobals(); }
    } finally {
      disposers.forEach(dispose => dispose());
      stopService();
    }
  });
});

it.each(['file', 'post'])('hands a Feishu %s attachment to the inbox and replies to its original message', async type => {
    const listeners = new Set();
    const values = new Map();
    const storage = {
      get: key => values.get(key),
      getTransient: key => values.get(`transient:${key}`),
      setTransient(key, value) { values.set(`transient:${key}`, value); listeners.forEach(fn => fn(key)); },
      set(key, value) { values.set(key, value); listeners.forEach(fn => fn(key)); },
      delete(key) { values.delete(key); listeners.forEach(fn => fn(key)); },
      deleteTransient(key) { const deleted = values.delete(`transient:${key}`); if (deleted) listeners.forEach(fn => fn(key)); return deleted; },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
    const report = vi.fn();
    const stopService = startService(storage, report);
    storage.set('settings', { enabled: true, appId: 'demo', appSecret: 'example' });

    const { ConversationScheduler } = await import('../../src/app/modules/plugin/hosts/ai/ConversationScheduler');
    const { CliService } = await import('../../electron/modules/cli/service/CliService');
    const { CallStore } = await import('../../electron/modules/cli/infrastructure/CallStore');
    const { registerFileRead } = await import('../../electron/modules/cli/infrastructure/commands/registerFileRead');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-file-'));
    const cli = new CliService(new CallStore(path.join(root, 'calls.json')));
    registerFileRead(cli, () => ({ roots: [], denied: [] }), path.join(root, 'uploads'));
    const invoke = vi.fn(async (_id, input) => cli.invoke(input, { local: false, source: 'plugin:live2d.feishu', owner: 'member', conversationId: 'oc_doc' }));
    vi.stubGlobal('window', { CliAPI: { open: async () => 'session', invoke, close: async () => {} } });
    const execute = vi.fn(async (_options, request, turn) => {
      const code = request.text.match(/编号(\d+)/)?.[1];
      turn.emit({ status: 'done', text: '编号为' + code });
    });
    const scheduler = new ConversationScheduler(execute);
    const disposers = [];
    const context = { manifest: feishuPlugin.manifest, windowKind: 'pet', host: { ai: { openChannel: options => scheduler.openChannel(options) } }, storage, subscriptions: { add: fn => disposers.push(fn) } };
    try {
      sdk.resource.mockResolvedValueOnce({ getReadableStream: () => [Buffer.from('编号8692')] });
      sdk.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_answer' } });
      await feishuPlugin.activate(context);
      const attachment = type === 'post'
        ? { content: '这个能看吗', resources: [], raw: { message: { content: JSON.stringify({
          files: [{ file_key: 'key_doc', file_name: 'private.txt', is_folder: false }],
        }) } } }
        : { content: '<file name="private.txt"/>', resources: [{ type: 'file', fileKey: 'key_doc', fileName: 'private.txt' }] };
      await sdk.handlers.get('message')({ messageId: 'om_doc', chatId: 'oc_doc', senderId: 'ou_member',
        chatType: 'p2p', rawContentType: type, ...attachment });
      await vi.waitFor(() => expect(storage.get('message.om_doc')).toEqual({ replyMessageId: 'om_answer' }));
      expect(sdk.resource).toHaveBeenCalledWith({ path: { message_id: 'om_doc', file_key: 'key_doc' }, params: { type: 'file' } });
      expect(invoke).toHaveBeenCalledWith('session', expect.objectContaining({ command: 'files.read' }));
      const question = type === 'post' ? '这个能看吗\n\n' : '';
      expect(execute.mock.calls[0][1].text).toBe(question + '【文件内容】\n编号8692');
      expect(storage.getTransient('files.om_doc')).toBeUndefined();
      expect(sdk.reply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'om_doc' }, data: expect.objectContaining({ content: expect.stringContaining('编号为8692') }) }));
    } finally {
      for (const dispose of disposers.reverse()) await dispose();
      await stopService();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
});
