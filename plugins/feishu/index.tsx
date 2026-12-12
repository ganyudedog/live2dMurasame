import { Cable, MessagesSquare } from 'lucide-react';
import type { PluginDefinition } from '../../src/app/modules/plugin';
import { ConnectionPage } from './pages/ConnectionPage';
import { MessagingPage } from './pages/MessagingPage';
import type { ReminderRecord } from '../../src/app/modules/plugin/types/reminders';

export const feishuPlugin: PluginDefinition = {
  manifest: { id: 'live2d.feishu', name: '飞书', version: '0.1.0', apiVersion: '1.0.0', hosts: ['desktop'], permissions: ['ai', 'control-panel.navigation', 'settings.storage'], activationEvents: ['onRendererReady'] },
  activate: async (context) => {
    if (context.windowKind === 'control-panel') {
      context.ui.register({ id: 'feishu.settings', slot: 'control-panel', placement: 'page', group: '飞书', title: '连接设置',
        description: '飞书机器人的凭据、长连接状态和开发者平台准备项。', icon: Cable, order: 40, render: ConnectionPage });
      context.ui.register({ id: 'feishu.messaging', slot: 'control-panel', placement: 'page', group: '飞书', title: '消息与文档',
        description: '回复怎么发回飞书、谁算主人，以及云文档工具的前提。', icon: MessagesSquare, order: 41, render: MessagingPage });
      return;
    }
    if (context.windowKind !== 'pet' || !context.host.ai) return;
    const { storage } = context;
    const reminders = context.host.reminders;
    const reminderPrefix = 'feishu-reminder:';
    const channel = context.host.ai.openChannel({
      deliverReport: async report => {
        const key = 'delivery.' + report.id;
        const receipt = await storage.get<{ replyMessageId?: string; unknown?: boolean }>(key);
        if (receipt?.replyMessageId) return { accepted: true, receiptId: receipt.replyMessageId };
        if (receipt?.unknown) return 'unknown';
        const target = report.requestId.startsWith(reminderPrefix)
          ? { chatId: report.conversationId } : { messageId: report.requestId.slice('feishu:'.length) };
        await storage.set('reply.' + report.id, { ...target,
          deliveryId: report.id, conversationId: report.conversationId, text: report.text });
        return 'pending';
      },
      source: `plugin:${context.manifest.id}`, conversationId: 'feishu', interaction: { mode: 'concurrent', maxConcurrent: 4, maxQueued: 8 }, speakLang: 'auto' });
    type Message = { receivedAt?: number; occurredAt?: number; messageId: string; conversationId: string; conversationType: 'private' | 'group'; senderId: string; senderName?: string; text: string; isOwner?: boolean; isDeveloper?: boolean; userText?: string; fileCount?: number; imageCount?: number; imageError?: string };
    let active = true;
    const documentCommands = ['feishu.docx.read', 'feishu.docx.update', 'feishu.docx.create', 'feishu.docx.applyMarkdown', 'feishu.board.create', 'feishu.bitable.create'];
    const waiting = new Map<string, (text?: string) => void>();
    const occurrences = new Map<string, string>();
    const deliveryKey = async (id: string) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
      const key = 'reminder_' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      occurrences.set(key, id);
      return key;
    };
    const confirm = async (key: string) => {
      const receipt = await storage.get<{ replyMessageId?: string }>('delivery.' + key);
      const id = occurrences.get(key);
      if (active && id && receipt?.replyMessageId && reminders?.pendingChannels?.().some(row => row.id === id && row.submittedAt !== undefined)) {
        occurrences.delete(key);
        reminders.confirmDelivery(id, true);
      }
    };
    const deliverReminder = async (record: ReminderRecord, signal?: AbortSignal) => {
      if (record.channel.kind !== 'channel' || record.channel.source !== `plugin:${context.manifest.id}`) return false;
      const { conversationId } = record.channel;
      const { id, task } = record;
      if (await storage.get('connection') !== 'connected') return false;
      const members = await storage.getTransient<{ id: string; role: string }[]>('members');
      const sender = record.history?.sender;
      const role = members?.find(member => member.id === sender?.id)?.role;
      if (!active || signal?.aborted) return false;
      let sentence = record.sentence;
      if (task) {
        const requestId = reminderPrefix + crypto.randomUUID();
        sentence = await new Promise<string>(resolve => {
          const abort = () => {
            channel.cancel(requestId);
            finish();
          };
          const finish = (text = '') => {
            signal?.removeEventListener('abort', abort);
            waiting.delete(requestId);
            resolve(text);
          };
          waiting.set(requestId, finish);
          signal?.addEventListener('abort', abort, { once: true });
          const result = channel.sendText({ requestId, conversationId, text: task, sender, inboxKind: 'reminder', reminderId: id,
            memoryArchive: record.history?.archive, isOwner: role === 'owner',
            memberCommands: role === 'developer' ? [...documentCommands, 'feishu.app.create'] : documentCommands });
          if (!result.accepted) finish();
        });
      }
      if (!active || signal?.aborted || !sentence.trim()) return false;
      const deliveryId = await deliveryKey(id);
      await storage.set('reply.' + deliveryId, { chatId: conversationId, conversationId, deliveryId, text: sentence });
      // A synchronous receipt can precede ReminderRuntime recording the generated text.
      setTimeout(() => void confirm(deliveryId), 0);
      return task ? { sentence } : true;
    };
    const consume = async (key: string) => {
      const message = await storage.get<Message | true | { replyMessageId: string } | { rejected: string }>(key);
      if (!active || !message || message === true || !('messageId' in message)) return;
      const fileKey = `files.${message.messageId}`;
      const files = message.fileCount ? await storage.getTransient<import('../../shared/ai/turnFiles').TurnFile[]>(fileKey) : undefined;
      if (!active) return;
      if (message.fileCount && files?.length !== message.fileCount) {
        await storage.set(`reply.${message.messageId}`, { messageId: message.messageId, conversationId: message.conversationId,
          text: '本轮文件已失效，请重新发送。' });
        return;
      }
      const imageKey = `images.${message.messageId}`;
      const images = message.imageCount ? await storage.getTransient<string[]>(imageKey) : undefined;
      if (!active) return;
      if (message.imageError || (message.imageCount && images?.length !== message.imageCount)) {
        await storage.set(`reply.${message.messageId}`, { messageId: message.messageId, conversationId: message.conversationId,
          text: message.imageError ?? '本轮图片已失效，请重新发送。' });
        return;
      }
      const relationship = message.isOwner ? await context.host.ai?.getRelationship?.().catch(() => null) : null;
      if (!active) return;
      const result = channel.sendText({ ...(images ? { images } : {}), files, isOwner: message.isOwner === true,
        memberCommands: message.isDeveloper ? [...documentCommands, 'feishu.app.create'] : documentCommands, text: message.text, requestId: `feishu:${message.messageId}`, conversationId: message.conversationId,
        ...(message.isOwner && message.userText ? { personalMemory: { userText: message.userText } } : {}),
        ...(relationship?.line ? { systemPrompt: relationship.line } : {}),
        occurredAt: message.occurredAt, receivedAt: message.receivedAt,
        sender: { id: message.senderId, displayName: message.senderName }, memoryArchive: { platform: 'feishu', scope: message.conversationType, id: message.conversationId } });
      if (images) await storage.deleteTransient(imageKey);
      if (files) await storage.deleteTransient(fileKey);
      if (!result.accepted && result.reason !== 'duplicate') {
        context.logger?.error('message.rejected', { reason: result.reason ?? 'unavailable', conversationId: message.conversationId });
        await storage.set(`reply.${message.messageId}`, { messageId: message.messageId, conversationId: message.conversationId, text: '当前无法接收这轮对话，请稍后重试。' });
      }
    };
    context.subscriptions.add(storage.subscribe(key => { if (key.startsWith('message.')) void consume(key); }));
    const unsubscribeResponse = channel.onResponse(response => {
      if (response.status === 'streaming') return;
      if (response.requestId.startsWith(reminderPrefix)) {
        waiting.get(response.requestId)?.(response.status === 'done' ? response.text : undefined);
        return;
      }
      const text = response.status === 'done' ? response.text?.trim() || '这轮对话没有生成文字回复。'
        : response.status === 'cancelled' ? '这轮对话已取消。' : '这轮对话处理失败。';
      const messageId = response.requestId.slice('feishu:'.length);
      void storage.set(`reply.${messageId}`, { messageId, conversationId: response.conversationId, text });
    });
    context.subscriptions.add(() => {
      active = false;
      for (const finish of waiting.values()) finish();
      channel.dispose(); unsubscribeResponse(); void storage.set('petActive', false);
    });
    if (reminders) {
      const registered = new Set<string>();
      const register = async () => {
        if (await storage.get('connection') !== 'connected' || !active) return;
        const pending = reminders.pendingChannels?.() ?? [];
        for (const id of [channel.id, ...pending.map(row => row.channelId)]) {
          if (registered.has(id)) continue;
          registered.add(id);
          context.subscriptions.add(reminders.registerChannel(id, deliverReminder, channel.options.conversationId));
        }
      };
      context.subscriptions.add(storage.subscribe(key => {
        if (key === 'connection') void register();
        if (key.startsWith('delivery.reminder_')) void confirm(key.slice('delivery.'.length));
      }));
      const pending = reminders.pendingChannels?.() ?? [];
      for (const row of pending) if (row.submittedAt !== undefined) await confirm(await deliveryKey(row.id));
      await register();
    }
    await storage.set('petActive', true);
  },
};
export default feishuPlugin;
