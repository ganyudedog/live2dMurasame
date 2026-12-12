import { z } from 'zod';
import { sentenceSchema } from './schema';

export const delegationSchema = z.strictObject({ task: z.string().trim().min(1), taskId: z.string().min(1).optional() });
export const coreQuerySchema = z.strictObject({ command: z.string().min(1), args: z.record(z.string(), z.unknown()).default({}) });
export const coreOutputSchema = z.strictObject({
  sentences: z.array(sentenceSchema).optional(),
  delegate: z.union([delegationSchema, z.array(delegationSchema).max(4)]).optional(),
  queries: z.array(coreQuerySchema).max(4).optional(),
}).refine(value => Boolean(value.sentences?.length || value.queries?.length
  || (Array.isArray(value.delegate) ? value.delegate.length : value.delegate)), 'Empty core response');

type Field = 'sentences' | 'delegate' | 'queries';

/** Incrementally separates root fields. Nested JSON and quoted delimiters stay inside their item. */
export class CoreOutputStreamParser {
  private state: 'start' | 'key' | 'colon' | 'value' | 'item' | 'array-separator' | 'root-separator' | 'closed' = 'start';
  private field: Field = 'sentences';
  private readonly fields = new Set<string>();
  private key = '';
  private keyOpen = false;
  private escaped = false;
  private inString = false;
  private depth = 0;
  private item = '';
  private index = 0;
  private single = false;
  private afterComma = false;

  constructor(privateCallbacks: {
    delta: (field: Field, index: number, text: string, first: boolean) => void;
    item: (field: Field, index: number, value: unknown) => void;
  }) { this.callbacks = privateCallbacks; }
  private readonly callbacks: {
    delta: (field: Field, index: number, text: string, first: boolean) => void;
    item: (field: Field, index: number, value: unknown) => void;
  };

  push(text: string): void {
    for (const char of text) {
      if (this.depth) {
        this.item += char;
        this.callbacks.delta(this.field, this.index, char, false);
        if (this.inString) {
          if (this.escaped) this.escaped = false;
          else if (char === '\\') this.escaped = true;
          else if (char === '"') this.inString = false;
        } else if (char === '"') this.inString = true;
        else if (char === '{' || char === '[') this.depth++;
        else if (char === '}' || char === ']') {
          if (--this.depth === 0) {
            this.callbacks.item(this.field, this.index++, JSON.parse(this.item));
            this.item = '';
            this.state = this.single ? 'root-separator' : 'array-separator';
          }
        }
        continue;
      }
      if (this.keyOpen) {
        this.key += char;
        if (this.escaped) this.escaped = false;
        else if (char === '\\') this.escaped = true;
        else if (char === '"') {
          const name = JSON.parse(this.key) as string;
          if (!['sentences', 'delegate', 'queries'].includes(name) || this.fields.has(name)) throw Error('Invalid or duplicate core field');
          this.fields.add(name);
          this.field = name as Field;
          this.keyOpen = false;
          this.state = 'colon';
        }
        continue;
      }
      if (/\s/.test(char)) continue;
      switch (this.state) {
        case 'start':
          if (char !== '{') throw Error('Core response must be a JSON object');
          this.state = 'key'; break;
        case 'key':
          if (char === '}' && !this.afterComma) { this.state = 'closed'; break; }
          if (char !== '"') throw Error('Expected core field name');
          this.key = '"'; this.keyOpen = true; this.afterComma = false; break;
        case 'colon':
          if (char !== ':') throw Error('Expected colon after core field');
          this.state = 'value'; this.index = 0; break;
        case 'value':
          this.single = char === '{' && this.field === 'delegate';
          if (char === '[') { this.state = 'item'; this.afterComma = false; break; }
          if (!this.single) throw Error('Expected core field array');
          this.beginItem(char); break;
        case 'item':
          if (char === ']' && !this.afterComma) { this.state = 'root-separator'; break; }
          this.beginItem(char); this.afterComma = false; break;
        case 'array-separator':
          if (char === ',') { this.state = 'item'; this.afterComma = true; }
          else if (char === ']') this.state = 'root-separator';
          else throw Error('Expected array separator');
          break;
        case 'root-separator':
          if (char === ',') { this.state = 'key'; this.afterComma = true; }
          else if (char === '}') this.state = 'closed';
          else throw Error('Expected root separator');
          break;
        case 'closed': throw Error('Trailing data after core response');
      }
    }
  }

  finish(): void {
    if (this.state !== 'closed' || this.depth || this.keyOpen) throw Error('Incomplete core JSON');
  }

  private beginItem(char: string): void {
    if (char !== '{') throw Error('Core field items must be objects');
    if (this.field !== 'sentences' && this.index >= 4) throw Error('Too many core operations');
    this.item = '{'; this.depth = 1; this.inString = false; this.escaped = false;
    this.callbacks.delta(this.field, this.index, char, true);
  }
}
