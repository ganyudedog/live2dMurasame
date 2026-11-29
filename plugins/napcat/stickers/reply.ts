export interface StickerChoice { id: string; description: string; sendWhen?: string }
/** Per-request mapping only. Unknown brackets remain ordinary text. */
export const mapStickerReply = (text: string, choices: readonly StickerChoice[]): string => {
  const labels = new Map<string, string>();
  for (const item of choices) {
    const label = item.description.trim();
    if (label && !labels.has(label)) labels.set(label, item.id);
  }
  const ids = new Set(choices.map((item) => item.id));
  let selected: string | undefined;
  const clean = text.replace(/\[\[sticker:([^\]\r\n]*)\]\]|\[([^\][\r\n]+)\]/g, (marker, id: string | undefined, label: string | undefined) => {
    const match = id !== undefined ? (ids.has(id) ? id : undefined) : labels.get(label?.trim() ?? '');
    if (!match) return id !== undefined ? '' : marker;
    selected ??= match;
    return '';
  }).trim();
  return selected ? `${clean}[[sticker:${selected}]]` : clean;
};

/** The text is sent as written. A matching word is removed and its image follows. */
export const stickerMessage = (text: string, choices: readonly (StickerChoice & { url?: string })[]): Array<{ type: string; data: Record<string, unknown> }> => {
  const mapped = mapStickerReply(text, choices);
  const marker = /\[\[sticker:([a-f0-9]{16})\]\]$/.exec(mapped);
  const body = marker ? mapped.slice(0, marker.index).trim() : mapped;
  const image = marker ? choices.find((item) => item.id === marker[1] && item.url) : undefined;
  const message: Array<{ type: string; data: Record<string, unknown> }> = [];
  if (body) message.push({ type: 'text', data: { text: body } });
  if (image?.url) message.push({ type: 'image', data: { file: image.url } });
  return message;
};
