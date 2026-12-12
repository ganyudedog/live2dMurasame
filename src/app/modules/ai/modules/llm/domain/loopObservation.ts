import { boundedToolText, toolOutcomeFacts } from './toolContext';

export const observation = (value: unknown, max = 6000): string => {
  const serialized = JSON.stringify(value) ?? 'null';
  return serialized.length <= max ? serialized : JSON.stringify({ ...toolOutcomeFacts(value), truncated: true, preview: serialized.slice(0, max), note: 'Use an available command to query additional details if needed.' });
};
export interface LoopObservation { omitFromEpisode?: boolean; command: string; args?: unknown; result?: string; error?: string; facts?: Record<string, string | number | boolean> }
/** Preserve every operation's identity and the final error before shortening verbose output. */
export const resultContext = (results: LoopObservation[], outcome: { error?: string; note?: string } = {}): string => {
  const boundedOutcome = Object.fromEntries(Object.entries(outcome).map(([key, text]) => [key, boundedToolText(text, 2000)]));
  for (const budget of [6000, 1500, 512, 128, 64]) {
    const context = JSON.stringify({
      ...boundedOutcome,
      results: results.map((item) => ({ command: boundedToolText(item.command, 200),
        ...item.facts, ...(item.omitFromEpisode ? { omitFromEpisode: true } : {}),
        ...(item.args === undefined ? {} : { args: boundedToolText(JSON.stringify(item.args), budget) }),
        ...(item.result === undefined ? {} : { result: boundedToolText(item.result, budget) }),
        ...(item.error === undefined ? {} : { error: boundedToolText(item.error, budget) }),
      })),
    });
    if (new TextEncoder().encode(context).length <= 20 * 1024) return context;
  }
  return JSON.stringify({ ...boundedOutcome, note: '输出过长，明细已记录；请按需查询，不要推断执行结果。',
    results: results.map((item) => ({ command: boundedToolText(item.command, 100),
      ...item.facts, ...(item.omitFromEpisode ? { omitFromEpisode: true } : {}),
      ...(item.error ? { error: boundedToolText(item.error, 100) } : { outputOmitted: true }) })),
  });
};
