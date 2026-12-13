import { SENSITIVE_KEY } from './spanContext.js';

const limit = 32 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const image = (data = '') => ({ imageCount: 1, imageBytes: Math.floor(data.replace(/=+$/, '').length * 3 / 4) });

function clean(value) {
  if (typeof value === 'string') {
    if (/^\s*[[{]/.test(value)) {
      try { return JSON.stringify(clean(JSON.parse(value))); } catch { /* Unstructured text. */ }
    }
    return value.replace(/data:image\/[^;,\s]+;base64,([\w+/=]*)/gi, (_, data) => JSON.stringify(image(data)))
      .replace(/\bBearer\s+[^\s"',]+/gi, 'Bearer [redacted]')
      .replace(/\b(api[-_]?key|token|password|secret|authorization|cookie)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[redacted]');
  }
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== 'object') return value;
  if (value.type === 'image' || value.type === 'image_url' || value.type === 'input_image') {
    const raw = value.data ?? value.source?.data ?? value.image_url?.url ?? value.image_url;
    return image(typeof raw === 'string' && !/^https?:/.test(raw) ? raw.split(',').at(-1) : '');
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SENSITIVE_KEY.test(key) && !/private.?key|credential/i.test(key))
    .map(([key, item]) => [key, clean(item)]));
}

function text(value) {
  try {
    const safe = clean(value);
    return typeof safe === 'string' ? safe : JSON.stringify(safe) ?? '';
  } catch { return '[unavailable]'; }
}

function prefix(value, budget) {
  const bytes = new Uint8Array(budget);
  const { written } = encoder.encodeInto(value, bytes);
  return decoder.decode(bytes.subarray(0, written));
}

export function callBody(input, output, at) {
  const a = text(input);
  const b = text(output);
  const inputBytes = encoder.encode(a).length;
  const outputBytes = encoder.encode(b).length;
  const truncated = inputBytes + outputBytes > limit;
  const first = truncated ? prefix(a, Math.max(limit / 2, limit - outputBytes)) : a;
  const second = truncated ? prefix(b, limit - encoder.encode(first).length) : b;
  return { attributes: { inputBytes, outputBytes, truncated },
    events: [{ name: 'call.body', at, attributes: { input: first, output: second } }] };
}
