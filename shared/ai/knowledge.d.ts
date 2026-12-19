/** Wire contracts for host-recalled personal knowledge. No renderer service or Node dependencies. */
export interface KnowledgeIndexItem {
  readonly name: string;
  readonly description: string;
  readonly aliases?: readonly string[];
}

export interface KnowledgeMatch {
  readonly name: string;
  readonly heading?: string;
  readonly excerpt: string;
  readonly score: number;
}

export interface KnowledgeRecallResult {
  readonly totalVisible: number;
  readonly index: readonly KnowledgeIndexItem[];
  readonly matches: readonly KnowledgeMatch[];
}
