export interface Observations {
  questions: string[];
  toolContexts: string[];
  commands: { name: string; args: unknown }[];
  audiences: { name: string; audience: 'core' | 'skill' }[];
  toolCatalogs: string[][];
  inboxRecords: Array<{
    kind: string; requestId: string; source: string; channelKey?: string;
    conversationId: string; reportId?: string; taskId?: string; status?: string; detail?: string;
  }>;
  reports: Array<{ id: string; requestId: string; conversationId: string; text: string }>;
  responses: { text: string; status: string }[];
  sent: { room: string; text: string }[];
  result?: unknown;
  pendingBeforeAck?: boolean;
  pendingAfterAck?: boolean;
}
export const observed: Observations = {
  questions: [],
  toolContexts: [],
  commands: [],
  audiences: [],
  toolCatalogs: [],
  inboxRecords: [],
  reports: [],
  responses: [],
  sent: [],
};
