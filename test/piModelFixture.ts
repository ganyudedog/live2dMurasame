import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { getCurrentTools, type AssistantMessage, type JsonObject } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
export const fixtureText = (text: string): AssistantMessage['content'] => [{ type: 'text', text }];
export const fixtureCall = (name: string, args: Record<string, unknown>, id = name): AssistantMessage['content'] => [{ type: 'toolCall', name, arguments: args as JsonObject, id }];
export interface FixtureRequest {
  messages: Parameters<StreamFn>[1]['messages'];
  tools: Array<{ function: { name: string } }>;
}
/** Replaces only provider responses. Pi still schedules and executes every tool call. */
export const fixtureStream = (complete: (request: FixtureRequest) => Promise<AssistantMessage['content']> | AssistantMessage['content']): StreamFn => (model, context) => {
  const stream = new AssistantMessageEventStream();
  void (async () => {
    let message: AssistantMessage;
    try {
      const content = await complete({ messages: context.messages, tools: getCurrentTools(context.messages).map(tool => ({ function: { name: tool.name } })) });
      message = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, usage,
        stopReason: content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop', timestamp: Date.now() };
      stream.push({ type: 'done', reason: message.stopReason as 'stop', message });
    } catch (error) {
      message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage,
        stopReason: 'error', errorMessage: String(error), timestamp: Date.now() };
      stream.push({ type: 'error', reason: 'error', error: message });
    }
  })();
  return stream;
};
