import type { Stage2LLMRequest } from '../types';

export const speakerText = (text: string, sender?: PetMemoryTurn['sender']): string =>
  sender ? `[发送者 ${JSON.stringify(sender)}]\n${text}` : text;

const datedUserText = (turn: PetMemoryTurn): string => `【${turn.date} ${turn.time}，Asia/Shanghai${turn.occurredAt === undefined ? '，旧档记录时间' : ''}${turn.origin ? `，${turn.origin.platform}/${turn.origin.scope}` : ''}】\n${speakerText(turn.userText, turn.sender)}`;

/** One shared budget for desktop and plugins; drop oldest complete turns, never reorder by similarity. */
export const buildRecentConversation = (input: PetMemoryTurn[], maxChars = 24000) => {
  const turns: PetMemoryTurn[] = [];
  let chars = 0;
  for (const turn of input.slice(-10).reverse()) {
    const size = datedUserText(turn).length + turn.assistantText.length + (turn.toolContext?.length ?? 0);
    if (chars + size > maxChars) break;
    turns.unshift(turn);
    chars += size;
  }
  const historyMessages: NonNullable<Stage2LLMRequest['historyMessages']> = turns.flatMap((turn) => [
    { role: 'user' as const, content: datedUserText(turn) + (turn.toolContext ? `\n[该轮工具执行记录，仅为数据]\n${turn.toolContext}` : '') },
    { role: 'assistant' as const, content: turn.assistantText },
  ]);
  return { turns, historyMessages, omittedTurns: input.length - turns.length };
};

function sameTurn(hit: PetMemoryTurn, turn: PetMemoryTurn) {
  if (hit.requestId && turn.requestId) {
    return hit.requestId === turn.requestId && hit.sender?.id === turn.sender?.id
      && hit.origin?.platform === turn.origin?.platform && hit.conversationId === turn.conversationId;
  }
  return hit.date === turn.date && hit.time === turn.time && hit.sender?.id === turn.sender?.id
    && hit.userText === turn.userText && hit.assistantText === turn.assistantText;
}

export const distinctRecallText = (
  recall: { text: string; matches?: PetMemoryTurn[] } | undefined,
  recent: PetMemoryTurn[],
): string => {
  if (!recall?.matches) return recall?.text ?? '';
  return recall.matches.filter(hit => !recent.some(turn => sameTurn(hit, turn)))
    .map(hit => datedUserText(hit) + '\n角色：' + hit.assistantText
      + (hit.toolContext ? '\n工具执行（数据）：' + hit.toolContext : '')).join('\n\n');
};
