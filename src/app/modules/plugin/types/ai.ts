import type { Disposable } from './common';
import type { ConversationErrorCode } from '../publicError';

export type InteractionPolicy =
  | { readonly mode: 'interrupt'; readonly maxConcurrent?: number; readonly maxQueued?: number }
  | { readonly mode: 'queue'; readonly maxConcurrent?: 1; readonly maxQueued?: number }
  | { readonly mode: 'concurrent'; readonly maxConcurrent?: number; readonly maxQueued?: number };

export type DisplayLanguage = 'zh' | 'en' | 'ja' | 'ko';
export type SpeakLanguage = 'all_zh' | 'all_en' | 'all_ja' | 'all_ko' | 'all_yue' | 'auto';

export interface ChannelReport {
  trace?: { traceId: string; spanId: string };
  id: string;
  requestId: string;
  conversationId: string;
  text: string;
  taskId?: string;
  dispatchId?: string;
  status?: string;
  sender?: { id: string; displayName?: string };
  isOwner?: boolean;
  memoryArchive?: { platform: string; scope: 'group' | 'private'; id: string };
}

export interface ConversationChannelOptions {
  /** Called again with the same ID until the adapter confirms a platform receipt. */
  readonly deliverReport?: (report: ChannelReport) => Promise<{ accepted: true; receiptId?: string } | 'pending' | 'unknown'>;
  readonly source: string;
  readonly conversationId: string;
  readonly interaction: InteractionPolicy;
  /** Plugin instructions for this channel. The host adds the character's own persona and the output protocol. */
  readonly systemPrompt?: string;
  readonly displayLang?: DisplayLanguage;
  /** Omit for a text-only response. Supplying a language enables speech text generation. */
  readonly speakLang?: SpeakLanguage | null;
  /** Optional renderer-owned route for reminders or other unsolicited channel messages. */
  readonly proactiveSender?: (text: string, requestId: string, conversationId: string) => boolean;
}

/** Logical archive identity, never a filesystem path. Omit to disable archival. */
export interface ConversationMemoryArchive {
  readonly platform: string;
  readonly scope: 'group' | 'private';
  readonly id: string;
}

export interface ConversationRequest {
  /** Renderer-internal marker for reminder generation requests. */
  readonly inboxKind?: 'reminder';
  readonly reminderId?: string;
  readonly occurredAt?: number;
  readonly receivedAt?: number;
  /** Current-message image data URLs. Up to four images, each at most 5 MiB decoded. */
  readonly images?: readonly string[];
  readonly files?: readonly import('../../../../../shared/ai/turnFiles').TurnFile[];
  readonly isOwner?: boolean;
  /** Source plugin commands this turn may offer to a non-owner. */
  readonly memberCommands?: readonly string[];
  /** A supported effort for this turn only. Omit to inherit the current chat selection. */
  readonly reasoningEffort?: string;
  readonly sender?: { readonly id: string; readonly displayName?: string };
  readonly memoryArchive?: ConversationMemoryArchive;
  /** Opt into the ordinary personal-memory flow for a successful reply. The caller decides
   * eligibility and supplies the user's own text, without quoted messages or profile context.
   * Omit to keep the conversation out of personal memory and relationship growth.
   */
  readonly personalMemory?: { readonly userText: string };
  readonly text: string;
  readonly requestId?: string;
  readonly conversationId?: string;
  /** Requests with the same key supersede each other in interrupt mode. */
  readonly interactionKey?: string;
  /** Relationship, address, and scene instructions. The host does not add a desktop relationship. */
  readonly systemPrompt?: string;
  readonly displayLang?: DisplayLanguage;
  readonly speakLang?: SpeakLanguage | null;
}

export type ConversationResponseStatus = 'streaming' | 'done' | 'error' | 'cancelled';

export interface ConversationResponse {
  readonly trace?: { readonly traceId: string; readonly spanId: string };
  readonly channelId: string;
  readonly requestId: string;
  readonly conversationId: string;
  /** Display text. Speech text, when present, is the spoken form of the same reply. */
  readonly text: string;
  readonly speakText?: string;
  readonly status: ConversationResponseStatus;
  /** Stable code. Upstream bodies stay in sanitized local logs. */
  readonly error?: ConversationErrorCode;
  readonly diagnosticId?: string;
}

export interface ConversationRequestResult {
  readonly requestId: string;
  readonly accepted: boolean;
  readonly reason?: 'queued' | 'invalid' | 'disposed' | 'duplicate' | 'unavailable' | 'queue-full';
}

export interface ConversationChannel {
  readonly id: string;
  readonly options: ConversationChannelOptions;
  sendText(request: ConversationRequest): ConversationRequestResult;
  sendProactive?(text: string, requestId?: string, conversationId?: string): boolean;
  cancel(requestId?: string): void;
  onResponse(listener: (response: ConversationResponse) => void): Disposable;
  dispose(): void;
}

/** Character conversation and the model catalog exposed to plugins. */
export interface AiHostApi {
  openChannel(options: ConversationChannelOptions): ConversationChannel;
  getRelationship?(): Promise<{ line: string; userAddress?: string } | null>;
  /** chatEffort is present only on the current chat model (empty when unsupported). */
  getModels(): readonly { readonly id: string; readonly efforts: readonly string[]; readonly chatEffort?: string }[];
  subscribe(listener: () => void): Disposable;
}
