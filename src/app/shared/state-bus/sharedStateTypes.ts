/**
 * SharedWorker 全局状态类型定义。
 *
 * 所有跨窗口共享的状态字段均在此文件中声明，
 * 并由 sharedStore.worker.ts 作为唯一真值持有。
 */

/** LLM/TTS 对话请求（由 ASR 或手动输入触发） */
export interface ChatRequest {
  readonly files?: readonly import('../../../../shared/ai/turnFiles').TurnFile[];
  readonly images?: readonly string[];
  id: string;
  /** 用户输入文本（ASR 识别结果或手动输入） */
  text: string;
  /** 来源：手动输入、语音识别、摄像头主动开口。 */
  source: 'text' | 'asr' | 'presence';
  /** 处理状态 */
  status: 'pending' | 'processing' | 'done' | 'error' | 'cancelled';
  createdAt: number;
  /** 发起请求时的 Live2D 模型，用于隔离不同模型的实时消息。 */
  modelPath?: string;
}

/**
 * LLM 响应（仅共享 display_text）。
 * speak_text 仅在 PetCanvas 本地流转（LLM → TTS），无需跨窗口同步。
 */
export interface ChatResponse {
  id: string;
  /** 展示文本（流式更新） */
  displayText: string;
  /** 响应状态：streaming = 流式中, done = 完成, error = 出错 */
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  error: string | null;
  updatedAt: number;
}

/** 跨窗口 AI 配置快照，ControlPanel 修改后同步到 PetCanvas */
export interface ChatConfig {
  model: string;
  apiKey: string;
  baseURL: string;
  displayLang: 'zh' | 'en' | 'ja' | 'ko';
  /**
   * 当前对话模型的思考深度；空字符串表示该模型不接受 reasoning_effort，请求里不带该字段。
   * 深度是跨窗口的单点真值，语音与悬浮输入发起的请求也走这一份，不再各自携带。
   */
  reasoningEffort?: PetReasoningEffort | '';
}

export type SharedState = {
  rev: number;
  global: {
    scale: number;
  };
  composer?: { draft: string };
  asr: {
    enabled: boolean;
    state: 'off' | 'requesting' | 'active' | 'denied' | 'error';
    partialText: string;
    error: string | null;
    throttled: boolean;
    lastUpdatedAt: number;
  };
  /** 摄像头面部状态。关闭时不采集。 */
  presence: { enabled: boolean };
  /** AI 配置（跨窗口同步） */
  config: ChatConfig;
  /** Chat 管道 */
  chat: {
    request: ChatRequest | null;
    response: ChatResponse | null;
  };
};

/** Worker 状态增量补丁。chat.request / chat.response 走粗粒度路径，config.* 等标量走细粒度 */
export type PatchOp = {
  path:
    // global
    | 'global.scale' | 'composer.draft'
    // asr
    | 'asr.enabled' | 'asr.state' | 'asr.partialText'
    | 'asr.error' | 'asr.throttled' | 'asr.lastUpdatedAt'
    | 'presence.enabled'
    // config（标量独立字段）
    | 'config.model' | 'config.apiKey' | 'config.baseURL' | 'config.displayLang' | 'config.reasoningEffort'
    // chat 对象
    | 'chat.request' | 'chat.response';
  value: number | boolean | string | null | ChatRequest | ChatResponse;
};

// ─── Worker 消息协议 ──────────────────────────────────────────

export type HelloMsg = {
  type: 'hello';
  sourceId: string;
};

export type StateMsg = {
  type: 'state';
  state: SharedState;
};

export type PatchMsg = {
  type: 'patch';
  sourceId: string;
  ops: PatchOp[];
};

export type ByeMsg = {
  type: 'bye';
  sourceId: string;
};

export type PatchedMsg = {
  type: 'patched';
  rev: number;
  ops: PatchOp[];
};

/** 渲染进程 → Worker 消息 */
export type WorkerInboundMsg = HelloMsg | PatchMsg | ByeMsg;

/** Worker → 渲染进程消息 */
export type WorkerOutboundMsg = StateMsg | PatchedMsg;
