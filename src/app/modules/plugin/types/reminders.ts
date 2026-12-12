import type { Disposable } from './common';

export interface ReminderRecord {
  readonly id: string;
  readonly dueAt: number;
  readonly sentence: string;
  readonly speakText?: string;
  readonly task?: string;
  readonly submittedAt?: number;
  readonly history?: {
    readonly modelPath: string;
    readonly archive?: import('./ai').ConversationMemoryArchive;
    readonly sender?: { readonly id: string; readonly displayName?: string };
  };
  readonly channel: { readonly kind: 'desktop' } | { readonly kind: 'channel'; readonly channelId: string; readonly source: string; readonly conversationId: string; readonly requestId?: string; readonly isOwner?: boolean };
}

/** 成品句返回 true 或 submitted。到点任务由持有方生成并投递后，返回实际正文。false 表示这次没有收下。 */
export type ReminderDeliveryResult =
  | boolean
  | 'submitted'
  | { readonly sentence: string; readonly speakText?: string };

export interface ReminderHostApi {
  add(dueAt: number, sentence: string, channel?: { readonly kind: 'desktop' } | { readonly kind: 'channel'; readonly channelId: string; readonly source: string; readonly conversationId: string }): { id: string; dueAt: number; sentence: string };
  registerChannel(channelId: string, deliver: (record: ReminderRecord, signal?: AbortSignal) => ReminderDeliveryResult | Promise<ReminderDeliveryResult>, channelKey?: string): Disposable;
  pendingChannels?(): readonly { channelId: string; conversationId: string; id: string; sentence: string; submittedAt?: number }[];
  confirmDelivery(reminderId: string, delivered: boolean): void;
  retryDue(): void;
}
