import { checkImageCount, imageFromBase64, MAX_IMAGE_BYTES } from '../../shared/ai/turnImages.js';
import { createHash } from 'node:crypto';
import { LarkChannel } from '@larksuiteoapi/node-sdk';

async function messageFile(channel, messageId, resource) {
  const name = resource.fileName ?? '';
  try {
    const response = await channel.rawClient.im.messageResource.get({
      path: { message_id: messageId, file_key: resource.fileKey }, params: { type: 'file' },
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.getReadableStream()) {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) return { name, bytes: new Uint8Array(20 * 1024 * 1024 + 1) };
      chunks.push(chunk);
    }
    return { name, bytes: new Uint8Array(Buffer.concat(chunks)) };
  } catch { return { name, error: 'io' }; }
}

async function messageImages(channel, messageId, resources) {
  checkImageCount(resources.length);
  const images = [];
  for (const resource of resources) {
    const response = await channel.rawClient.im.messageResource.get({
      path: { message_id: messageId, file_key: resource.fileKey }, params: { type: 'image' },
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.getReadableStream()) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw new Error('单张图片不能超过 5 MB');
      chunks.push(chunk);
    }
    images.push(imageFromBase64(Buffer.concat(chunks).toString('base64'), response.headers?.['content-type']?.split(';')[0]));
  }
  return images;
}

const createTransport = (emit, report) => {
  let channel;
  let state = 'idle';
  async function collaborators(client, appId) {
    try {
      const result = await client.rawClient.application.applicationCollaborators.get({
        path: { app_id: appId }, params: { user_id_type: 'open_id' },
      });
      if (result.code === 0) return result.data?.collaborators ?? [];
    } catch { /* Unverified roles use ordinary member permissions. */ }
    return [];
  }
  function status(next) {
    state = next;
    emit('status', { state });
  }
  async function stop() {
    const previous = channel;
    channel = undefined;
    status('idle');
    if (previous) await previous.disconnect();
  }
  return {
    async start(config) {
      const appId = config?.appId?.trim();
      const appSecret = config?.appSecret?.trim();
      if (!appId || !appSecret) throw new Error('飞书 App ID 和 App Secret 不能为空');
      const next = new LarkChannel({
        appId, appSecret, transport: 'websocket', loggerLevel: 2, includeRawEvent: true,
        safety: { batch: { text: { maxMessages: 1 }, media: { maxItems: 1 } } },
      });
      const previous = channel;
      channel = next;
      status('connecting');
      if (previous) await previous.disconnect();
      if (channel !== next) return;
      next.on('message', async message => {
        const receivedAt = Date.now();
        const resources = (message.resources ?? []).filter(item => item.type === 'image');
        const documents = new Map((message.resources ?? []).filter(item => item.type === 'file')
          .map(item => [item.fileKey, item]));
        // 富文本的附件与正文并列，SDK 只提取正文内的资源。
        if (message.rawContentType === 'post') {
          const content = message.raw?.message?.content;
          let post;
          try { post = typeof content === 'string' ? JSON.parse(content) : content; }
          catch { post = undefined; }
          for (const file of Array.isArray(post?.files) ? post.files : []) {
            if (!file?.file_key || file.is_folder) continue;
            documents.set(file.file_key, { fileKey: file.file_key,
              fileName: file.file_name || documents.get(file.file_key)?.fileName });
          }
        }
        const attachments = [...documents.values()];
        const text = message.rawContentType === 'file' ? '' : message.content?.trim() || (resources.length ? `[附有 ${resources.length} 张图片]` : '');
        if (channel !== next || (!text && !attachments.length) || !message.chatId || !message.messageId || !message.senderId) return;
        if (message.chatType !== 'p2p' && !message.mentionedBot) return;
        const members = message.senderId.startsWith('ou_') ? await collaborators(next, appId) : [];
        const role = members.find(member => member.user_id === message.senderId)?.type;
        if (channel !== next) return;
        let images, imageError;
        const files = await Promise.all(attachments.map(resource => messageFile(next, message.messageId, resource)));
        if (resources.length) {
          try { images = await messageImages(next, message.messageId, resources); }
          catch { imageError = '图片读取失败。本轮最多 4 张，每张不超过 5 MB，请重新发送。'; }
        }
        if (channel !== next) return;
        const isOwner = role === 'owner';
        emit('message', {
          receivedAt, occurredAt: message.createTime > 0 ? message.createTime : undefined,
          images, imageError, files, isOwner,
          ...(isOwner && message.rawContentType === 'text' ? { userText: text } : {}),
          messageId: message.messageId,
          replyToMessageId: message.replyToMessageId,
          conversationId: message.chatId,
          conversationType: message.chatType === 'p2p' ? 'private' : 'group',
          senderId: message.senderId,
          senderName: message.senderName,
          text: /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\/(?:wiki|docx)\/[a-z0-9]+\/?(?:[?#][^\s]*)?$/i.test(text)
            ? `请使用飞书文档工具查看该链接，确认能否读取：${text}` : text,
          mentionsBot: message.mentionedBot,
        });
      });
      next.on('reconnecting', () => {
        if (channel !== next) return;
        status('reconnecting');
        report('connection.reconnecting', {}, false);
      });
      async function connected() {
        const members = await collaborators(next, appId);
        if (channel !== next) return;
        emit('members', members.map(({ user_id, type }) => ({ id: user_id, role: type })));
        status('connected');
      }
      next.on('reconnected', () => {
        if (channel !== next) return;
        status('connected');
        report('connection.reconnected', {}, false);
      });
      try {
        await next.connect();
        if (channel === next) await connected();
        else await next.disconnect();
      } catch (error) {
        if (channel === next) { channel = undefined; status('error'); }
        await next.disconnect();
        throw error;
      }
    },
    stop,
    async send({ replyTo, chatId, text, deliveryId }) {
      if (!channel || state !== 'connected') throw new Error('飞书长连接未连接');
      const uuid = createHash('sha256').update(deliveryId ?? replyTo).digest('hex').slice(0, 32);
      const result = chatId ? await channel.rawClient.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }), uuid },
      }) : await channel.rawClient.im.message.reply({
        path: { message_id: replyTo },
        data: { msg_type: 'text', content: JSON.stringify({ text }), uuid },
      });
      if (result.code !== 0 || !result.data?.message_id) throw Object.assign(new Error(result.msg || '飞书未返回回复回执'), { rejected: Boolean(result.code), code: result.code });
      return { messageId: result.data.message_id };
    },
  };
};

export function startService(storage, report = () => {}) {
  const sending = new Set();
  const attempts = new Map();
  const transientImages = new Set();
  function clearImages() {
    for (const key of transientImages) storage.deleteTransient(key);
    transientImages.clear();
  }
  let disposed = false;
  let connectionGeneration = 0;
  let retryTimer;
  let retryDelay = 1000;
  function resetRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDelay = 1000;
  }
  function scheduleRetry() {
    if (retryTimer || storage.get('connection') !== 'connected') return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      flush();
    }, retryDelay);
    retryDelay = Math.min(60000, retryDelay * 2);
  }
  const transport = createTransport((event, payload) => {
    if (disposed) return;
    if (event === 'members') {
      storage.setTransient?.('members', payload);
    } else if (event === 'message') {
      if (payload.conversationType === 'group' && !payload.mentionsBot) return;
      const key = `message.${payload.messageId}`;
      if (storage.get(key) !== undefined || (storage.get('seenMessages') ?? []).includes(payload.messageId)) return;
      const { images, files, ...message } = payload;
      if (files?.length) {
        const fileKey = `files.${message.messageId}`;
        transientImages.add(fileKey);
        storage.setTransient(fileKey, files);
        message.fileCount = files.length;
      }
      if (images?.length) {
        const imageKey = `images.${message.messageId}`;
        transientImages.add(imageKey);
        storage.setTransient(imageKey, images);
        message.imageCount = images.length;
      }
      storage.set('pendingMessages', [...new Set([...(storage.get('pendingMessages') ?? []), key])]);
      storage.set(key, message);
    } else {
      resetRetry();
      storage.set('connection', payload.state);
      if (payload.state === 'connected') {
        connectionGeneration++;
        flush();
      }
    }
  }, report);
  const deliveryKey = reply => reply.deliveryId ?? reply.messageId;
  async function deliver(reply) {
    const id = deliveryKey(reply);
    const startedOn = connectionGeneration;
    try {
      const key = reply.deliveryId ? `delivery.${id}` : `message.${reply.messageId}`;
      const previous = storage.get(key);
      if (reply.deliveryId && (previous?.submitting || previous?.unknown)) {
        storage.set(key, { unknown: true });
        storage.set('pendingReplies', (storage.get('pendingReplies') ?? []).filter(item => deliveryKey(item) !== id));
        return;
      }
      if (!previous?.replyMessageId) {
        if (reply.deliveryId) storage.set(key, { submitting: true });
        const target = reply.chatId ? { chatId: reply.chatId } : { replyTo: reply.messageId };
        const receipt = await transport.send({ ...target, text: reply.text, ...(reply.deliveryId ? { deliveryId: id } : {}) });
        if (reply.messageId && receipt.messageId) storage.set('replyOrigin.' + receipt.messageId, reply.deliveryId ?? 'feishu:' + reply.messageId);
        storage.set(key, { replyMessageId: receipt.messageId });
        if (!reply.deliveryId) storage.set('pendingMessages', (storage.get('pendingMessages') ?? []).filter(pending => pending !== key));
        const attempt = attempts.get(id) ?? 0;
        attempts.delete(id);
        report('delivery.succeeded', { messageId: reply.messageId, attempt }, false);
      }
      const remaining = (storage.get('pendingReplies') ?? []).filter(item => deliveryKey(item) !== id);
      storage.set('pendingReplies', remaining);
      if (!remaining.length) {
        resetRetry();
        if (storage.get('deliveryError')) storage.delete('deliveryError');
      }
    } catch (error) {
      const detail = error.response?.data;
      if (Number(detail?.code ?? error.code) === 99992354) {
        const key = reply.deliveryId ? `delivery.${id}` : `message.${reply.messageId}`;
        storage.set(key, { rejected: true, permanent: true });
        storage.set('pendingReplies', (storage.get('pendingReplies') ?? []).filter(item => deliveryKey(item) !== id));
        if (!reply.deliveryId) storage.set('pendingMessages', (storage.get('pendingMessages') ?? []).filter(item => item !== key));
        attempts.delete(id);
        storage.set('deliveryError', '飞书拒绝无效消息 ID，已停止重试');
        report('delivery.failed', { messageId: reply.messageId, reason: 'invalid open_message_id', code: 99992354 }, true);
        return;
      }
      if (reply.deliveryId) {
        const knownRejected = detail?.code || error.rejected;
        storage.set(`delivery.${id}`, knownRejected ? { rejected: true } : { unknown: true });
      }
      const reason = detail?.code && detail?.msg ? `飞书 ${detail.code} · ${detail.msg}` : error.message;
      if (!disposed) {
        storage.set('deliveryError', reason);
        const attempt = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, attempt);
        report(attempt === 1 ? 'delivery.failed' : 'delivery.retry', { messageId: reply.messageId, reason, attempt }, true);
        if (startedOn === connectionGeneration) scheduleRetry();
      }
    } finally {
      sending.delete(id);
      // A reconnect may have occurred while the old request still awaited its receipt.
      if (!disposed && startedOn !== connectionGeneration) flush();
    }
  }
  function flush() {
    if (storage.get('connection') !== 'connected') return;
    for (const reply of storage.get('pendingReplies') ?? []) {
      if (sending.has(deliveryKey(reply))) continue;
      sending.add(deliveryKey(reply));
      void deliver(reply);
    }
  }
  function configure() {
    const config = storage.get('settings');
    const changing = config?.enabled && storage.get('petActive') ? transport.start(config) : transport.stop();
    void changing.catch(error => {
      if (disposed) return;
      storage.set('connection', error.message);
      report('connection.failed', { reason: error.message }, true);
    });
  }
  storage.set('petActive', false);
  const unsubscribe = storage.subscribe(key => {
    if (key === 'petActive' && !storage.get(key)) clearImages();
    if (key === 'settings' || key === 'petActive') configure();
    if (key === 'petActive' && storage.get(key)) {
      for (const pending of storage.get('pendingMessages') ?? []) {
        const message = storage.get(pending);
        if (message?.messageId) storage.set(pending, message);
      }
    }
    if (key.startsWith('reply.')) {
      const reply = storage.get(key);
      if (!reply) return;
      const queued = storage.get('pendingReplies') ?? [];
      if (!queued.some(item => deliveryKey(item) === deliveryKey(reply))) storage.set('pendingReplies', [...queued, reply]);
      storage.delete(key);
      flush();
    }
  });
  return () => { disposed = true; resetRetry(); unsubscribe(); clearImages(); void transport.stop(); };
}
