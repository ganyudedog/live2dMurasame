// The provider resolves this module to the single case being evaluated.
declare module 'registered-case' {
  type Command = { name: string; args: Record<string, unknown>; result: unknown; audience?: 'core' | 'skill' };
  type Dialogue = { text: string; room: string };
  type Fixture =
    | { entry: 'cli.invoke'; input: Pick<Command, 'name' | 'args'>; doubles: { command: Command } }
    | {
        entry: 'task-report';
        input: { room: string; requestId: string; taskId: string; reportId: string; detail: string };
        doubles: { commands: Command[]; modelCalls: ({ name: string; args: Record<string, unknown> } | null)[]; reply: string; send: boolean };
      }
    | {
        entry: 'channel.turn';
        input: Dialogue;
        doubles: {
          command?: Command;
          initialReply: string;
          reply: string;
          send: boolean;
          modelCalls: ({ name: string; args: Record<string, unknown> } | null)[];
        };
      }
    | { entry: 'conversation.turn'; input: { text: string }; doubles: { reply: string } }
    | {
        entry: 'reminder.deliver';
        input: Dialogue & {
          afterMs: number;
          countdown: { sentence: string; date: string };
          report: { task: string; reply: string; failTask: string };
          recurring: { sentence: string };
        };
        doubles: { send: boolean | 'submitted'; acknowledge: boolean };
      };
  const fixture: Fixture & {
    accept(result: import('./observations').Observations): void | boolean | Promise<void | boolean>;
  };
  export = fixture;
}
