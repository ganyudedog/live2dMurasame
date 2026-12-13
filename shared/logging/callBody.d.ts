export function callBody(input: unknown, output: unknown, at: number): {
  attributes: { inputBytes: number; outputBytes: number; truncated: boolean };
  events: [{ name: 'call.body'; at: number; attributes: { input: string; output: string } }];
};
