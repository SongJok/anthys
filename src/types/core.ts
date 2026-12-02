import type {
  WatchdogAction,
  WatchdogCode,
  WatchdogOutcome,
} from './watchdog.js';

/**
 * 1. 统一入站消息契约
 */
export interface QuotedMessageContext {
  messageId?: string;
  senderStaffId?: string;
  senderNick?: string;
  text?: string;
  msgtype?: string;
}

export interface InboundDocumentReference {
  url: string;
  title?: string;
}

export interface InboundAttachment {
  type: 'image' | 'file' | 'audio' | 'video';
  /** 钉钉机器人消息附件下载码，需换取 downloadUrl 后才能下载 */
  downloadCode: string;
  fileName?: string;
  fileSize?: number;
  durationMs?: number;
  /** 钉钉语音消息原生附带的语音识别文本（若存在） */
  nativeRecognition?: string;
}

export interface InboundMessage {
  messageId: string;
  conversationId: string;
  conversationType: '1' | '2';
  senderStaffId: string;
  senderNick: string;
  isAtBot: boolean;
  text: string;
  /** 正文只有 @ 前缀、没有任何内容；交由调用方合并上文或兜底回应 */
  mentionOnly?: boolean;
  /** 仅 @ 消息经入站层补齐后的作答依据；补齐正文是系统生成的指引，不是用户原话 */
  mentionOnlySource?: 'quoted' | 'merged' | 'transcript' | 'history';
  /**
   * 卡片投递使用的 staffId；缺省回退 senderStaffId。
   * DWS 群消息只有 openDingTalkId，不能投递卡片，置空后走群维度投递。
   */
  cardDeliverUserId?: string;
  /** 群名称；仅机器人回调携带，DWS 个人事件没有该字段 */
  conversationTitle?: string;
  attachments?: InboundAttachment[];
  /** 用户在群聊或单聊中引用回复的历史消息上下文 */
  quotedMessage?: QuotedMessageContext;
  /** 消息、引用或卡片/转发内容中携带的钉钉官方文档链接 */
  documentReferences?: InboundDocumentReference[];
  rawPayload: Record<string, unknown>;
  timestamp: number;
}

/** 原生思维链强度；off 表示尽量关闭，auto 表示沿用供应商默认 */
export type ThinkingMode = 'off' | 'auto' | 'low' | 'high' | 'max';

/** OpenAI 兼容接口的供应商方言，用于决定 thinking / temperature / 字段名 */
export type LlmDialect =
  | 'openai'
  | 'deepseek'
  | 'moonshot'
  | 'zhipu'
  | 'dashscope'
  | 'volcengine'
  | 'gemini'
  | 'ollama';

/** 按角色选择模型：默认、管理员单聊、旁听与主动回复 */
export type ModelRole = 'default' | 'admin' | 'proactive';

export interface ModelProfile {
  provider: 'openai-compatible' | 'anthropic';
  dialect: LlmDialect;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  thinking: ThinkingMode;
  maxTokens?: number;
}

export interface ModelProfiles {
  default: ModelProfile;
  admin: ModelProfile;
  proactive: ModelProfile;
  /** 角色回退原因，启动日志与控制台展示 */
  fallbacks: Partial<Record<ModelRole, string>>;
}

/** 模型配置来源：env 时 .env 角色配置优先，database 时兼容旧版数据库覆盖 */
export type ModelConfigSource = 'env' | 'database';

/**
 * 2. 人设与大模型配置契约
 */
export interface LLMAndPersonaConfig {
  provider: 'openai-compatible' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  model: string;
  enableNativeReasoning: boolean;
  temperature: number;
  thinking?: ThinkingMode;
  maxTokens?: number;
  persona: {
    name: string;
    rolePrompt: string;
    speakingStyle: string;
  };
}

/**
 * 3. 动态循环控制策略（非固定查询限制）
 */
export interface DynamicLoopPolicy {
  maxWallTimeMs: number;
  maxTotalTokens: number;
  maxConsecutiveSameTool: number;
  convergenceCheck: boolean;
  /** 单次运行最多模型轮数；缺省 40 */
  maxIterations?: number;
  /** 同一轮工具调用的最大并发数；缺省 4 */
  maxParallelTools?: number;
}

/** 流式引用（RAG / MCP 结果出处） */
export interface StreamCitation {
  index: number;
  title: string;
  url?: string;
  snippet?: string;
  source?: string;
}

export type PlanItemStatus = 'pending' | 'running' | 'done' | 'failed';

export interface PlanItem {
  id: string;
  text: string;
  status: PlanItemStatus;
}

/**
 * 4. 流式输出事件流契约 v2（驱动钉钉 AI 卡片实时刷新）
 *
 * 约定：
 * - 每轮模型调用以 turn_start 开始，turnId 贯穿该轮的 delta / tool 事件；
 * - 带工具调用的轮次中产出的正文是「过程说明」（narration），轮次结束时通过
 *   answer_reset 把它从正文区移到思考区，避免工具前的话术污染最终答案；
 * - 仅最后一轮（无工具调用）的正文进入 answer_delta 的最终答案。
 */
export type AgentStreamEvent =
  | { type: 'turn_start'; turnId: string; step: number }
  | { type: 'reasoning_delta'; content: string; turnId?: string }
  | { type: 'narration_delta'; content: string; turnId?: string }
  | {
      type: 'answer_delta';
      content: string;
      turnId?: string;
      /** true 表示该轮已被判定为最终回答 */
      final?: boolean;
    }
  | { type: 'answer_reset'; narration: string; turnId?: string }
  | {
      type: 'plan';
      items: PlanItem[];
      initial?: boolean;
      durationMs?: number;
      tokens?: number;
    }
  | { type: 'citation'; citations: StreamCitation[] }
  | { type: 'status'; message: string }
  | {
      type: 'tool_start';
      toolName: string;
      args: Record<string, unknown>;
      risk?: 'read' | 'write' | 'destructive';
      internalWrite?: boolean;
      stepId?: string;
      turnId?: string;
    }
  | {
      type: 'tool_progress';
      toolName: string;
      message: string;
      stepId?: string;
      elapsedMs?: number;
    }
  | {
      type: 'tool_end';
      toolName: string;
      summary: string;
      isError: boolean;
      stepId?: string;
      turnId?: string;
      durationMs?: number;
      truncated?: boolean;
      datasetKey?: string;
      traces?: ToolExecutionOutput['traces'];
    }
  | {
      type: 'completed';
      usage: {
        totalTokens: number;
        steps: number;
        durationMs: number;
        inputTokens?: number;
        outputTokens?: number;
        cachedTokens?: number;
        stopped?: boolean;
      };
    }
  | {
      type: 'watchdog';
      action: WatchdogAction;
      code: WatchdogCode;
      reason: string;
      step?: number;
    }
  | { type: 'error'; message: string; retryable?: boolean };

export interface TestcaseWorkspaceBinding {
  current: { workspaceId: string; baseRevision: number } | null;
  /** true 表示仅来自会话历史自动快照；允许后台任务为新需求创建新工作区 */
  autoSnapshotted?: boolean;
}

/**
 * 工具执行上下文
 */
export interface ExecutionContext {
  conversationId: string;
  messageId: string;
  senderStaffId: string;
  senderNick: string;
  conversationType: '1' | '2';
  /** DWS 非 @ 群消息未能把 openDingTalkId 反查为企业员工 staffId 时为 true */
  senderIdentityUnresolved?: boolean;
  /** 归一后的员工身份，工具据此读写个人偏好与任务归属 */
  personKey?: string;
  /** epoch ms，超过该时间点即视为预算耗尽 */
  deadlineAt: number;
  now: () => number;
  /** 本次运行的中止信号（用户停止 / 超时 / 进程退出） */
  signal?: AbortSignal;
  /** 是否为群聊主动回复，供模型路由与用量归因使用 */
  proactive?: boolean;
  /** 群聊限时答疑模式生效：主动回复对齐正常@回复（default/admin 模型），不走便宜旁听模型 */
  qaMode?: boolean;
  /** 群成员明确发出非 @ 开启/关闭答疑模式指令的回合 */
  qaModeDirective?: boolean;
  /** 群聊 @ 激活定向回复：对齐正常对话（default/admin 模型），不走便宜旁听模型 */
  activation?: boolean;
  /** 后台任务执行上下文；普通消息不设置 */
  jobId?: string;
  jobKind?: string;
  worker?: string;
  /** 本次运行已鉴权的测试用例工作区快照；工具不得据此跳过归属校验 */
  workspaceId?: string;
  /** 前台显式选择或内部写入后共享给异步转交的最新工作区绑定 */
  testcaseWorkspaceBinding?: TestcaseWorkspaceBinding;
  /** 运行中向当前会话追加一条文本提醒（工具需要用户干预时使用） */
  notify?: (text: string) => Promise<void> | void;
}

/**
 * 受信任的指令正文：只能由技能 / 已启用插件技能返回。
 * ReActRunner 会把它作为 system message 注入，而不是混进不可信工具结果。
 */
export interface ToolInstruction {
  /** 指令正文（Markdown） */
  text: string;
  /** 来源类型，用于信任提示与审计 */
  source: 'skill' | 'plugin-skill';
  /** 技能 ID，例如 local:repo-review */
  id: string;
  /** admin：管理员维护；plugin：已安装第三方插件 */
  trust: 'admin' | 'plugin';
}

/** 工具的结构化返回值：文本 + 引用 / 卸载信息 */
export interface ToolExecutionOutput {
  text: string;
  citations?: StreamCitation[];
  datasetKey?: string;
  truncated?: boolean;
  /** 覆盖默认摘要（展示在卡片的工具轨迹里） */
  summary?: string;
  /** 仅受信任的 Provider 可以返回；ReActRunner 按来源白名单校验后注入 */
  instructions?: ToolInstruction[];
  /** 元工具请求按需激活的工具套件 ID；ReActRunner 据此在运行中追加套件 schema */
  activateTools?: string[];
  /** 复合工具 / 子代理汇总的内部 Token 用量，用于合并到主运行总用量 */
  usage?: {
    totalTokens: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    steps?: number;
    durationMs?: number;
  };
  /** 子代理或规划器耗时与步骤追踪，便于可观测性埋点 */
  traces?: Array<{
    kind: 'subagent' | 'planner';
    name: string;
    steps: number;
    tokens: number;
    durationMs: number;
  }>;
}

/** 写操作确认：调用方在工具执行前决定是否放行 */
export interface ToolApprovalRequest {
  toolName: string;
  args: Record<string, unknown>;
  /** 工具提供方声明的风险等级，未声明时由审批方按名称推断 */
  risk?: 'read' | 'write' | 'destructive';
  source?: string;
  conversationId: string;
  senderStaffId: string;
}

export interface ToolApprovalDecision {
  approved: boolean;
  /** 未放行时展示给用户的说明（含确认方式） */
  reason?: string;
}

/**
 * 5. 统一工具提供方契约（供阶段二、阶段四无缝扩展）
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
  /** 是否可能产生写操作（用于审批 / 二次确认） */
  risk?: 'read' | 'write' | 'destructive';
  /** 工具来源，例如 builtin / mcp:code / dws / sandbox */
  source?: string;
  /** 仅写入当前用户可控的草稿或内部记录，无外部副作用；仍按 write 审计 */
  internalWrite?: boolean;
  execute: (
    args: Record<string, unknown>,
    ctx: ExecutionContext,
  ) => Promise<string>;
  /** 需要回传引用 / 卸载数据集 / 自定义摘要时实现；优先于 execute */
  executeStructured?: (
    args: Record<string, unknown>,
    ctx: ExecutionContext,
  ) => Promise<ToolExecutionOutput>;
}

export interface IToolProvider {
  readonly providerName: string;
  getTools(ctx: ExecutionContext): Promise<ToolDefinition[]>;
}

/** OpenAI function-calling 兼容的工具声明 */
export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ChatToolCall[];
  toolCallId?: string;
  toolName?: string;
  /** 供应商要求多轮工具调用回传的思维链（DeepSeek / Kimi / Anthropic） */
  reasoning?: string;
  /** Anthropic Extended Thinking 块签名，多轮工具调用原样回传需要 */
  reasoningSignature?: string;
}

/**
 * 模型流式输出块（reasoning_content / thinking 与正文、工具调用增量的统一视图）
 */
export interface ChatStreamChunk {
  reasoningDelta?: string;
  reasoningSignatureDelta?: string;
  contentDelta?: string;
  toolCallDelta?: {
    index: number;
    id?: string;
    name?: string;
    argumentsDelta?: string;
  };
  finishReason?: string | null;
  usage?: {
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
  };
}

export interface ChatCompletionRequest {
  messages: ChatMessage[];
  tools: ToolSchema[];
  toolChoice: 'auto' | 'none';
  temperature: number;
  enableNativeReasoning: boolean;
  /** 单次调用覆盖角色默认的最大输出 token */
  maxTokens?: number;
}

export interface ChatModel {
  readonly modelName: string;
  streamChat(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ChatStreamChunk>;
}

export interface RunUsage {
  totalTokens: number;
  steps: number;
  durationMs: number;
  /** 供应商返回的输入/输出拆分；缺失时为本地估算值 */
  inputTokens?: number;
  outputTokens?: number;
  /** 命中提示缓存的输入 Token，用于单独计价 */
  cachedTokens?: number;
  stopped?: boolean;
}

export interface RunResult {
  answer: string;
  reasoning: string;
  /** 带工具轮次中的过程说明（已被 answer_reset 移出正文） */
  narration?: string;
  citations?: StreamCitation[];
  /** 实际执行本次推理的模型名（模型路由后可能不同于全局配置） */
  model?: string;
  usage: RunUsage;
  /** 看门狗最后采取的干预；暂停/取消时表示需要人工介入 */
  watchdog?: WatchdogOutcome;
  /**
   * 命中运行时硬上限被拒接（answer 是拒接文案而非执行结果）。
   * 后台任务应据此判失败，不能把拒接文案当交付结果投递。
   */
  refusal?: {
    code: 'tokens' | 'wall-time' | 'max-iterations';
    message: string;
  };
}

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string | null;
  createdAt: number;
  /** 群聊中该消息的发送者昵称（用于回放时保留说话人） */
  senderNick?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ConversationRecord {
  id: string;
  conversationKey: string;
  conversationType: '1' | '2';
  createdAt: number;
}

/** ReAct 步骤级检查点：仅在只读工具边界或看门狗暂停时落盘，用于 /job-resume 断点续跑 */
export interface ReActCheckpointState {
  stepIndex: number;
  messages: ChatMessage[];
  accumulatedTokens: number;
  accumulatedInputTokens: number;
  accumulatedOutputTokens: number;
  accumulatedCachedTokens: number;
  accumulatedWallMs: number;
  activatedSuites: string[];
  testcaseWorkspace?: { workspaceId: string; baseRevision: number } | null;
}

export interface ReActCheckpointHooks {
  /** 恢复执行时的起始检查点 */
  initial?: ReActCheckpointState;
  /** 人工恢复时追加的补充约束（拼接在检查点历史尾部） */
  resumeGuidance?: string;
  /** 每完成一个安全只读步骤或暂停前回调 */
  onCheckpoint?: (state: ReActCheckpointState) => Promise<void> | void;
}

export interface AgentEngine {
  run(input: {
    messages: ChatMessage[];
    context: ExecutionContext;
    emit: (event: AgentStreamEvent) => void;
    signal?: AbortSignal;
    checkpoint?: ReActCheckpointHooks;
    /** 本次运行的预算覆盖（如测试用例编写）；缺省沿用引擎自身策略 */
    policyOverride?: DynamicLoopPolicy;
  }): Promise<RunResult>;
}
