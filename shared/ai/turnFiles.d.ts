export type TurnFile = { name: string; bytes: Uint8Array } | { name: string; error: 'io' | 'tooLarge' } | { path: string };
export interface FileResult {
  text: string;
  truncated: boolean;
  error?: 'tooLarge' | 'denied' | 'unsupported' | 'empty' | 'needsOcr' | 'conversion' | 'io';
}
