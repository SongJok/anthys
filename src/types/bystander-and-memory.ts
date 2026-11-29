/**
 * 阶段三：群聊旁听、非 @ 自主回复与三层记忆的公共契约。
 */

/** 1. 群聊旁听策略配置契约 */
export interface GroupBystanderPolicy {
  conversationId: string;
  bystanderEnabled: boolean;
  proactiveReplyEnabled: boolean;
  /** 是否允许对 SILENT 消息做只读后台调查（证据足够才可能浮出） */
  silentInvestigationEnabled: boolean;
  slidingWindowSize: number;
  cooldownSeconds: number;
  confidenceThreshold: number;
  triggerTopics: string[];
  /** 答疑模式：群成员授权后，对非 @ 的一般提问也自主判断并回答 */
  qaModeEnabled?: boolean;
  /** 答疑模式到期时间（epoch ms）；0 或缺省表示不限时 */
  qaModeExpiresAt?: number;
  /** 激活态：@ 或机器人回复后进入滑动窗口，LLM 自主判定非 @ 定向消息 */
  activationEnabled?: boolean;
  activationTtlSeconds?: number;
  activationConfidence?: number;
  activationDebounceMs?: number;
  activationJudgeTimeoutMs?: number;
  activationModelRole?: 'proactive' | 'default';
  activationMaxReplies?: number;
  activationReplyWindowSeconds?: number;
  activationReplyLockSeconds?: number;
  activationRefreshOnScheduled?: boolean;
  /** 影子模式：只记录判官结果，不新增回复，保持现有旁听行为 */
  activationShadowMode?: boolean;
}

/** 答疑模式默认时长：2 小时 */
export const DEFAULT_QA_MODE_TTL_SECONDS = 7_200;

/** 群聊 @ 激活默认开启 */
export const DEFAULT_ACTIVATION_ENABLED = true;

export const DEFAULT_ACTIVATION_TTL_SECONDS = 300;
export const DEFAULT_ACTIVATION_CONFIDENCE = 0.7;
export const DEFAULT_ACTIVATION_DEBOUNCE_MS = 1_500;
export const DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS = 8_000;
export const DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS = 600;
export const DEFAULT_ACTIVATION_REPLY_LOCK_SECONDS = 180;

export type ActivationPolicyConfig = Required<
  Pick<
    GroupBystanderPolicy,
    | 'activationEnabled'
    | 'activationTtlSeconds'
    | 'activationConfidence'
    | 'activationDebounceMs'
    | 'activationJudgeTimeoutMs'
    | 'activationModelRole'
    | 'activationMaxReplies'
    | 'activationReplyWindowSeconds'
    | 'activationReplyLockSeconds'
    | 'activationRefreshOnScheduled'
    | 'activationShadowMode'
  >
>;

type ActivationPolicyInput = Partial<
  Omit<GroupBystanderPolicy, 'activationModelRole'>
> & { activationModelRole?: string };

function boundedActivationNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = true,
): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const normalized = integer ? Math.trunc(numeric) : numeric;
  return Math.min(max, Math.max(min, normalized));
}

export function normalizeActivationPolicy(
  input: ActivationPolicyInput,
  fallback: ActivationPolicyInput = {},
): ActivationPolicyConfig {
  const value = (key: keyof ActivationPolicyConfig): unknown =>
    input[key] ?? fallback[key];
  const rawEnabled = value('activationEnabled');
  return {
    activationEnabled:
      rawEnabled === undefined
        ? DEFAULT_ACTIVATION_ENABLED
        : rawEnabled === true,
    activationTtlSeconds: boundedActivationNumber(
      value('activationTtlSeconds'),
      DEFAULT_ACTIVATION_TTL_SECONDS,
      1,
      86_400,
    ),
    activationConfidence: boundedActivationNumber(
      value('activationConfidence'),
      DEFAULT_ACTIVATION_CONFIDENCE,
      0,
      1,
      false,
    ),
    activationDebounceMs: boundedActivationNumber(
      value('activationDebounceMs'),
      DEFAULT_ACTIVATION_DEBOUNCE_MS,
      0,
      60_000,
    ),
    activationJudgeTimeoutMs: boundedActivationNumber(
      value('activationJudgeTimeoutMs'),
      DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS,
      1,
      60_000,
    ),
    activationModelRole:
      value('activationModelRole') === 'default' ? 'default' : 'proactive',
    activationMaxReplies: boundedActivationNumber(
      value('activationMaxReplies'),
      0,
      0,
      10_000,
    ),
    activationReplyWindowSeconds: boundedActivationNumber(
      value('activationReplyWindowSeconds'),
      DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
      1,
      86_400,
    ),
    activationReplyLockSeconds: boundedActivationNumber(
      value('activationReplyLockSeconds'),
      DEFAULT_ACTIVATION_REPLY_LOCK_SECONDS,
      1,
      3_600,
    ),
    activationRefreshOnScheduled: value('activationRefreshOnScheduled') === true,
    activationShadowMode: value('activationShadowMode') === true,
  };
}

export function activationPolicyPatch(
  input: Partial<GroupBystanderPolicy>,
): Partial<ActivationPolicyConfig> {
  const normalized = normalizeActivationPolicy(input);
  const patch: Partial<ActivationPolicyConfig> = {};
  if (input.activationEnabled !== undefined) {
    patch.activationEnabled = input.activationEnabled === true;
  }
  if (input.activationTtlSeconds !== undefined) {
    patch.activationTtlSeconds = normalized.activationTtlSeconds;
  }
  if (input.activationConfidence !== undefined) {
    patch.activationConfidence = normalized.activationConfidence;
  }
  if (input.activationDebounceMs !== undefined) {
    patch.activationDebounceMs = normalized.activationDebounceMs;
  }
  if (input.activationJudgeTimeoutMs !== undefined) {
    patch.activationJudgeTimeoutMs = normalized.activationJudgeTimeoutMs;
  }
  if (input.activationModelRole !== undefined) {
    patch.activationModelRole = normalized.activationModelRole;
  }
  if (input.activationMaxReplies !== undefined) {
    patch.activationMaxReplies = normalized.activationMaxReplies;
  }
  if (input.activationReplyWindowSeconds !== undefined) {
    patch.activationReplyWindowSeconds = normalized.activationReplyWindowSeconds;
  }
  if (input.activationReplyLockSeconds !== undefined) {
    patch.activationReplyLockSeconds = normalized.activationReplyLockSeconds;
  }
  if (input.activationRefreshOnScheduled !== undefined) {
    patch.activationRefreshOnScheduled =
      input.activationRefreshOnScheduled === true;
  }
  if (input.activationShadowMode !== undefined) {
    patch.activationShadowMode = input.activationShadowMode === true;
  }
  return patch;
}

export function isActivationEnabled(
  policy: Pick<GroupBystanderPolicy, 'activationEnabled'>,
): boolean {
  return policy.activationEnabled === true;
}

/** 答疑模式是否生效：开关开启且未到期（旁听/主动回复总开关仍需另行满足） */
export function isQaModeActive(
  policy: Pick<GroupBystanderPolicy, 'qaModeEnabled' | 'qaModeExpiresAt'>,
  now: number,
): boolean {
  if (policy.qaModeEnabled !== true) return false;
  const expiresAt = policy.qaModeExpiresAt ?? 0;
  return expiresAt <= 0 || now < expiresAt;
}

/** 2. 旁听意图评估输出契约 */
export interface BystanderEvaluationResult {
  action: 'SILENT' | 'PROACTIVE_REPLY';
  confidence: number;
  triggerReason: 'PROD_INCIDENT' | 'UNANSWERED_QUESTION' | 'FACT_CHECK' | 'NONE';
  extractedQuery: string;
  rationale: string;
  /** 激活态判官已确认消息直接指向机器人，使用独立置信阈值与对话框定 */
  activation?: boolean;
  /** 群成员发出明确的开启/关闭答疑模式非 @ 指令 */
  qaModeDirective?: boolean;
}

export type BystanderDecision = BystanderEvaluationResult;
export type BystanderAction = BystanderEvaluationResult['action'];
export type BystanderTriggerReason =
  BystanderEvaluationResult['triggerReason'];

/** 3. 三层记忆组装快照契约 */
export interface AssembledMemoryContext {
  personaSystemPrompt: string;
  userSemanticProfile: string;
  groupRecentTranscript: string;
  episodicSummary: string;
  activeTurnMessages: Array<{ role: 'user' | 'assistant'; content: string }>;
}

/** 旁听滚动窗口中的一条群消息 */
export interface TranscriptEntry {
  conversationId: string;
  messageId: string;
  senderStaffId: string;
  senderNick: string;
  text: string;
  isAtBot: boolean;
  /** epoch ms */
  timestamp: number;
}

/** 情景记忆：一段被压缩归档的历史对话 */
export interface EpisodicSummaryRecord {
  id: string;
  conversationId: string;
  summary: string;
  coveredMessageIds: string[];
  tokenCount: number;
  createdAt: number;
}

export type SemanticMemoryScope = 'global' | 'group' | 'group_member' | 'user';
export type SemanticMemoryKind = 'terminology' | 'profile';
export type SemanticMemoryStatus = 'active' | 'retired' | 'superseded';
export type SemanticMemorySensitivity = 'normal' | 'private' | 'sensitive';
/** 审核状态：只有 approved 的记忆会被召回；pending/rejected 对模型不可见 */
export type SemanticMemoryReviewStatus = 'approved' | 'pending' | 'rejected';

/** 群内成员专属记忆的主体键：`<groupConversationId>::<personKey>`，严格按群与成员双重隔离 */
export function groupMemberSubjectKey(
  conversationId: string,
  personKey: string,
): string {
  return `${conversationId.trim()}::${personKey.trim()}`;
}

export function parseGroupMemberSubjectKey(
  subjectKey: string,
): { conversationId: string; personKey: string } | null {
  const separator = subjectKey.indexOf('::');
  if (separator <= 0 || separator >= subjectKey.length - 2) return null;
  const conversationId = subjectKey.slice(0, separator).trim();
  const personKey = subjectKey.slice(separator + 2).trim();
  if (!conversationId || !personKey) return null;
  return { conversationId, personKey };
}

/** 语义记忆：企业黑话/项目代号映射或员工职责画像 */
export interface SemanticMemoryRecord {
  id: string;
  scope: SemanticMemoryScope;
  /** group 会话 ID、`groupConversationId::personKey`、canonical personKey 或 'global' */
  subjectKey: string;
  kind: SemanticMemoryKind;
  content: string;
  keywords: string[];
  embedding: number[] | null;
  /** 用户级记忆是否允许在该用户所在的群聊中召回 */
  shareableInGroup: boolean;
  sensitivity: SemanticMemorySensitivity;
  status: SemanticMemoryStatus;
  reviewStatus: SemanticMemoryReviewStatus;
  sourceConversationId: string | null;
  sourceConversationType: '1' | '2' | null;
  sourceMessageId: string | null;
  confidence: number;
  /** 被更新的新记忆 ID（status=superseded 时记录） */
  supersededBy?: string | null;
  /** 同一事实被重复抽取/强化的次数，用于术语自动晋升候选 */
  reinforcementCount?: number;
  /** epoch ms；null 表示长期有效 */
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SemanticMemoryUpsertInput {
  scope: SemanticMemoryScope;
  subjectKey: string;
  kind: SemanticMemoryKind;
  content: string;
  keywords: string[];
  embedding?: number[] | null;
  shareableInGroup?: boolean;
  sensitivity?: SemanticMemorySensitivity;
  status?: SemanticMemoryStatus;
  reviewStatus?: SemanticMemoryReviewStatus;
  sourceConversationId?: string | null;
  sourceConversationType?: '1' | '2' | null;
  sourceMessageId?: string | null;
  confidence?: number;
  expiresAt?: number | null;
}

export interface SemanticRecallQuery {
  query: string;
  scope?: SemanticMemoryScope;
  subjectKey?: string;
  limit?: number;
  /** 有值时按 pgvector 余弦距离排序 */
  embedding?: number[];
  /** 群聊召回用户级记忆时只取明确可共享的条目 */
  shareableOnly?: boolean;
  /** 排除敏感级记忆；群聊在任何授权档位下都不扩散敏感信息 */
  excludeSensitive?: boolean;
  /** 过期判断基准，默认当前时间 */
  now?: number;
}

export interface SemanticMemoryPatch {
  content?: string;
  keywords?: string[];
  shareableInGroup?: boolean;
  sensitivity?: SemanticMemorySensitivity;
  status?: SemanticMemoryStatus;
  reviewStatus?: SemanticMemoryReviewStatus;
  confidence?: number;
  expiresAt?: number | null;
}

export interface SemanticMemoryAdminFilter {
  scope?: SemanticMemoryScope;
  subjectKey?: string;
  kind?: SemanticMemoryKind;
  status?: SemanticMemoryStatus;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface SemanticMemoryAdminPort {
  list(
    filter: SemanticMemoryAdminFilter,
  ): Promise<{ total: number; items: SemanticMemoryRecord[] }>;
  get(id: string): Promise<SemanticMemoryRecord | null>;
  update(id: string, patch: SemanticMemoryPatch): Promise<SemanticMemoryRecord>;
  remove(id: string): Promise<boolean>;
  reassignSubjectKey(from: string, to: string): Promise<number>;
}

export interface SemanticRecallResult {
  profileLines: string[];
  glossaryLines: string[];
}

export const DEFAULT_SLIDING_WINDOW_SIZE = 20;
export const DEFAULT_COOLDOWN_SECONDS = 180;
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.82;
export const DEFAULT_TRIGGER_TOPICS = [
  '线上故障',
  'SQL查询',
  '接口报错',
  '发布排期',
];

export function createDefaultBystanderPolicy(
  conversationId: string,
  overrides: Partial<
    Omit<GroupBystanderPolicy, 'conversationId'>
  > = {},
): GroupBystanderPolicy {
  return {
    conversationId,
    bystanderEnabled: true,
    proactiveReplyEnabled: true,
    silentInvestigationEnabled: true,
    slidingWindowSize: DEFAULT_SLIDING_WINDOW_SIZE,
    cooldownSeconds: DEFAULT_COOLDOWN_SECONDS,
    confidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD,
    triggerTopics: [...DEFAULT_TRIGGER_TOPICS],
    activationEnabled: DEFAULT_ACTIVATION_ENABLED,
    activationTtlSeconds: DEFAULT_ACTIVATION_TTL_SECONDS,
    activationConfidence: DEFAULT_ACTIVATION_CONFIDENCE,
    activationDebounceMs: DEFAULT_ACTIVATION_DEBOUNCE_MS,
    activationJudgeTimeoutMs: DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS,
    activationModelRole: 'proactive',
    activationMaxReplies: 0,
    activationReplyWindowSeconds: DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
    activationReplyLockSeconds: DEFAULT_ACTIVATION_REPLY_LOCK_SECONDS,
    activationRefreshOnScheduled: false,
    activationShadowMode: false,
    ...overrides,
  };
}
