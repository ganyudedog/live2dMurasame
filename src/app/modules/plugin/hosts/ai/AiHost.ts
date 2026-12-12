import type { ConversationInbox } from '@app/modules/ai/modules/llm/infrastructure/ConversationInbox';
import type { AiHostApi, ConversationChannel, ConversationChannelOptions } from '../../types';
import { ConversationScheduler, type PluginConversationExecutor } from './ConversationScheduler';

/** Conversations and the model catalog. */
export class AiHost implements AiHostApi {
  private readonly conversations: ConversationScheduler;
  private readonly readModels: AiHostApi['getModels'];
  private readonly listen: AiHostApi['subscribe'];
  private readonly readRelationship?: AiHostApi['getRelationship'];

  constructor(
    execute: PluginConversationExecutor,
    readModels: AiHostApi['getModels'],
    listen: AiHostApi['subscribe'],
    readRelationship?: AiHostApi['getRelationship'],
    inbox?: ConversationInbox,
  ) {
    this.conversations = new ConversationScheduler(execute, 4, inbox);
    this.readModels = readModels;
    this.listen = listen;
    this.readRelationship = readRelationship;
  }

  deliverReport(...args: Parameters<ConversationScheduler['deliverReport']>) {
    return this.conversations.deliverReport(...args);
  }

  openChannel(options: ConversationChannelOptions): ConversationChannel {
    return this.conversations.openChannel(options);
  }

  async getRelationship(): ReturnType<NonNullable<AiHostApi['getRelationship']>> {
    return await this.readRelationship?.() ?? null;
  }

  getModels(): ReturnType<AiHostApi['getModels']> {
    return this.readModels();
  }

  subscribe(listener: () => void): ReturnType<AiHostApi['subscribe']> {
    return this.listen(listener);
  }

  dispose(): void {
    this.conversations.dispose();
  }
}
