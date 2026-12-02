import {
  buildSystemPrompt,
  HISTORY_TRIM_SLACK,
  type ContextAssembler,
  type PersonaInput,
} from '../memory/ContextAssembler.js';
import type { ConversationRepository } from '../memory/ConversationRepository.js';
import type { HierarchicalMemoryManager } from '../memory/HierarchicalMemoryManager.js';
import {
  toTranscriptEntry,
  type GroupTranscriptBuffer,
} from '../bystander/GroupTranscriptBuffer.js';
import type { BystanderTriageEngine } from '../bystander/BystanderTriageEngine.js';
import type {
  AssembledMemoryContext,
  BystanderEvaluationResult,
  GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import { isQaModeActive } from '../types/bystander-and-memory.js';
import type { GlossaryContextProvider } from '../types/glossary.js';
import { isUnresolvedDwsEventSender } from '../dingtalk/userIds.js';
import type {
  AgentEngine,
  AgentStreamEvent,
  DynamicLoopPolicy,
  InboundMessage,
  ReActCheckpointHooks,
  RunResult,
  RunUsage,
  TestcaseWorkspaceBinding,
} from '../types/core.js';
import type { AgentJob, ScheduledRunDigest } from '../types/jobs.js';
import { formatShanghaiDateTime } from '../time/shanghaiTime.js';
import type { TestcaseWorkspaceSnapshot } from '../types/testcase-workspace.js';
import {
  isWorkerName,
  type WorkerName,
  type WorkerOutput,
} from '../types/workers.js';
import type { WorkerProfile } from '../workers/WorkerRegistry.js';
import {
  WORKER_OUTPUT_CONTRACT,
  parseWorkerOutput,
} from '../workers/WorkerOutput.js';
import { QuotaExceededError } from '../billing/UsageGuard.js';
import type { UsageReservation } from '../types/admin-and-console.js';
import { defaultPersonKeyFor } from '../identity/PersonIdentityService.js';
import type { PersonaResolver } from '../persona/PersonaResolver.js';
import type { PersonIdentityResolver } from '../types/persona-and-identity.js';
import {
  assessRequestAdmission,
  formatAdmissionRefusal,
} from './RequestAdmission.js';

export interface HarnessLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface HarnessBystanderOptions {
  buffer: GroupTranscriptBuffer;
  triage: BystanderTriageEngine;
  policyProvider: (
    conversationId: string,
  ) => Promise<GroupBystanderPolicy> | GroupBystanderPolicy;
}

export interface ExtensionPromptInput {
  message: InboundMessage;
  text: string;
  proactive: boolean;
  testcaseWorkspace?: TestcaseWorkspaceSnapshot;
}

/** 技能目录、项目简报等随会话动态生成的系统提示词片段 */
export interface ExtensionPromptProvider {
  build(
    input: ExtensionPromptInput,
  ): Promise<string | undefined> | string | undefined;
}

export interface AgentHarnessOptions {
  engine: AgentEngine;
  /** 只读调查引擎（工具白名单在执行层过滤）；缺省回退主引擎 */
  investigationEngine?: AgentEngine;
  /** Worker 专用引擎与画像；未配置的 Worker 回退主引擎 */
  workerRuntimes?: Partial<Record<WorkerName, WorkerRuntime>>;
  repository: ConversationRepository;
  assembler: ContextAssembler;
  /** 管理员全局人设；未配置分层人设时作为唯一来源 */
  persona: PersonaInput;
  /** 群 / 个人人设覆盖解析器 */
  personas?: PersonaResolver;
  /** staffId / openDingTalkId / 外部 ID 的统一身份解析 */
  identity?: PersonIdentityResolver;
  policy: DynamicLoopPolicy;
  windowMessages: number;
  /** 单聊历史窗口上限，缺省 10；群聊沿用 windowMessages */
  singleWindowMessages?: number;
  now?: () => number;
  logger?: HarnessLogger;
  memory?: HierarchicalMemoryManager;
  bystander?: HarnessBystanderOptions;
  /** 术语知识库：高频注入 + 按问检索，命中后写入系统提示 */
  glossary?: GlossaryContextProvider;
  /** 技能目录 / 项目手册简报等扩展系统提示词 */
  extensions?: ExtensionPromptProvider;
  /** 解析当前会话可继续的测试用例工作区；后台任务只恢复 metadata 指定的快照 */
  resolveTestcaseWorkspace?: (input: {
    message: InboundMessage;
    requestedWorkspace?: { workspaceId: string; baseRevision: number };
  }) => Promise<TestcaseWorkspaceSnapshot | null>;
  /** 按场景解析本次运行的预算覆盖（如测试用例编写）；缺省沿用主策略 */
  resolveRunPolicy?: (input: {
    message: InboundMessage;
    text: string;
    testcaseWorkspace?: TestcaseWorkspaceSnapshot | null;
    /** 工作区由前台显式选择或后台任务 metadata 指定，而非会话历史自动快照 */
    explicitWorkspace: boolean;
  }) => DynamicLoopPolicy | undefined;
  /** 个人表达偏好与跨群记忆授权；缺省时按既有默认行为处理 */
  personSettings?: {
    buildPrompt(
      personKey: string,
      conversationType: '1' | '2',
    ): Promise<string | undefined>;
    resolveGroupMode(
      personKey: string,
      conversationId: string,
    ): Promise<'off' | 'shareable' | 'all'>;
  };
  /** 压缩/摘要回看的历史消息上限，默认 200 */
  fullHistoryLimit?: number;
  /** 每日 Token 配额与用量记账 */
  usageGuard?: {
    assertWithinQuota(
      input: {
        senderStaffId: string;
        conversationId: string;
        conversationType: '1' | '2';
      },
      options?: { reserveTokens?: number },
    ): Promise<UsageReservation | null | void>;
    record(
      input: {
        conversationId: string;
        conversationType: '1' | '2';
        senderStaffId: string;
        senderNick: string;
        model: string;
        totalTokens: number;
        steps: number;
        durationMs: number;
        proactive: boolean;
        jobId?: string;
        jobKind?: string;
        worker?: string;
      },
      reservation?: UsageReservation | null,
    ): Promise<void>;
    release?(reservation: UsageReservation | null): Promise<void>;
  };
}

export interface HandleMessageOptions {
  emit: (event: AgentStreamEvent) => void;
  signal?: AbortSignal;
  /** 系统发起的主动播报（定时任务），影响用量归因与模型路由 */
  proactive?: boolean;
  /** 工具需要用户干预时向会话追加提醒（如重新授权） */
  notify?: (text: string) => Promise<void> | void;
  /** 控制台等场景附带的临时系统提示词覆盖 */
  systemPromptOverride?: string;
  /** 入站层已解析并鉴权的工作区快照；避免运行中再次切换到其他工作区 */
  testcaseWorkspace?: TestcaseWorkspaceSnapshot;
  /** 与入站层共享的工作区绑定，内部写入和显式选择会同步到这里 */
  testcaseWorkspaceBinding?: TestcaseWorkspaceBinding;
}

export interface ProactiveHandleOptions {
  decision: BystanderEvaluationResult;
  emit: (event: AgentStreamEvent) => void;
  signal?: AbortSignal;
  notify?: (text: string) => Promise<void> | void;
}

export interface JobHandleOptions {
  emit: (event: AgentStreamEvent) => void;
  signal?: AbortSignal;
  notify?: (text: string) => Promise<void> | void;
  /** Worker 名称，用于用量归因、预算与结构化输出 */
  worker?: string;
  /** 步骤级断点续跑钩子：恢复时注入上次只读步骤快照，运行中持续落盘 */
  checkpoint?: ReActCheckpointHooks;
  /** 任务运行期间测试用例工作区绑定新建或版本推进时的持久化回调 */
  onWorkspaceBindingChange?: (binding: {
    workspaceId: string;
    baseRevision: number;
  }) => Promise<void> | void;
}

export interface WorkerRuntime {
  profile: WorkerProfile;
  engine: AgentEngine;
}

export interface JobRunResult extends RunResult {
  /** Worker 结构化回执；普通后台任务不返回 */
  workerOutput?: WorkerOutput;
}

export interface InvestigationHandleOptions {
  query: string;
  signal?: AbortSignal;
  /** 默认丢弃过程事件；需要排查时可临时接入 */
  emit?: (event: AgentStreamEvent) => void;
  /** 调查墙钟预算，缺省复用循环策略 */
  maxWallTimeMs?: number;
}

function emptyUsage(): RunUsage {
  return { totalTokens: 0, steps: 0, durationMs: 0 };
}

/** 定时任务历史窗口上限：后台播报用结果摘要衔接，不需要整窗群聊历史 */
const SCHEDULED_JOB_HISTORY_WINDOW = 8;

function scheduledRunMemoryLines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const digests = raw.flatMap((item): ScheduledRunDigest[] => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    if (typeof record.answer !== 'string' || !record.answer.trim()) return [];
    return [
      {
        finishedAt:
          typeof record.finishedAt === 'number' ? record.finishedAt : 0,
        answer: record.answer.trim(),
      },
    ];
  });
  if (digests.length === 0) return [];
  return [
    '该定时任务最近已交付的结果（仅用于衔接和避免重复；按需直接沿用，不要原样复述）：',
    ...digests.map(
      (digest, index) =>
        `- ${index === 0 ? '最近一次' : `前第 ${index + 1} 次`}${
          digest.finishedAt > 0
            ? `（${formatShanghaiDateTime(digest.finishedAt)}）`
            : ''
        }：${digest.answer}`,
    ),
  ];
}

export function conversationKeyFor(message: InboundMessage): string {
  return message.conversationType === '1'
    ? `single:${message.senderStaffId}`
    : `group:${message.conversationId}`;
}

function requestedWorkspaceFromMetadata(
  metadata: Record<string, unknown> | undefined,
): { workspaceId: string; baseRevision: number } | null {
  if (!metadata || (!('workspaceId' in metadata) && !('baseRevision' in metadata))) {
    return null;
  }
  const workspaceId = metadata.workspaceId;
  const baseRevision = metadata.baseRevision;
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId.trim() ||
    workspaceId.length > 300 ||
    typeof baseRevision !== 'number' ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 1
  ) {
    return null;
  }
  return { workspaceId: workspaceId.trim(), baseRevision };
}

/**
 * 会话标题：群聊用群名，单聊用对方昵称。
 * 拿不到群名时返回 undefined，避免把发送人昵称存成群名。
 */
export function conversationTitleFor(
  message: InboundMessage,
): string | undefined {
  if (message.conversationType === '1') return message.senderNick;
  return message.conversationTitle;
}

/**
 * 连接钉钉入站消息、多轮记忆、上下文组装与 ReAct 引擎。
 * 群聊全量消息先入旁听缓冲；非 @ 消息由 BystanderTriageEngine 判定后，
 * 只有 PROACTIVE_REPLY 才通过 handleBystanderMessage 唤醒 ReAct。
 */
export class AgentHarness {
  private readonly now: () => number;
  private readonly memoryTasks = new Set<Promise<void>>();

  constructor(private readonly options: AgentHarnessOptions) {
    this.now = options.now ?? Date.now;
  }

  public async handleMessage(
    message: InboundMessage,
    handle: HandleMessageOptions,
  ): Promise<RunResult | null> {
    if (message.conversationType === '2') {
      // 仅 @ 回合的正文是系统补齐的作答指引或合并上文，不是成员原话，不写入旁听记录
      this.options.bystander?.buffer.append(
        toTranscriptEntry(
          message.mentionOnlySource ? { ...message, text: '' } : message,
        ),
      );
    }
    // 非 @ 群消息走旁听漏斗；系统发起的主动播报（定时任务）不是成员消息，直接放行
    if (
      message.conversationType === '2' &&
      !message.isAtBot &&
      !handle.proactive
    ) {
      return null;
    }
    const text = message.text.trim();
    if (!text) return null;
    const { repository, assembler, engine, policy } = this.options;
    const testcaseWorkspace = await this.loadTestcaseWorkspace(
      message,
      undefined,
      handle.testcaseWorkspace,
    );
    const runPolicy =
      this.options.resolveRunPolicy?.({
        message,
        text,
        testcaseWorkspace,
        explicitWorkspace: Boolean(
          handle.testcaseWorkspaceBinding?.current &&
            !handle.testcaseWorkspaceBinding.autoSnapshotted,
        ),
      }) ?? policy;
    const extendedBudget = runPolicy !== policy;
    const quota = await this.enforceQuota(
      message,
      handle.emit,
      false,
      runPolicy.maxTotalTokens,
    );
    if (quota.answer) return quota.answer;
    const admissionAnswer = this.enforceAdmission(
      message.senderStaffId,
      message.conversationId,
      text,
      handle.emit,
      handle.proactive ?? false,
      runPolicy,
      extendedBudget,
    );
    if (admissionAnswer) {
      await this.options.usageGuard?.release?.(quota.reservation);
      return admissionAnswer;
    }

    const { persona, personKey } = await this.resolveTurnContext(message);
    const conversation = await repository.ensureConversation({
      conversationKey: conversationKeyFor(message),
      conversationType: message.conversationType,
      title: conversationTitleFor(message),
      metadata: {
        conversationId: message.conversationId,
        senderStaffId: message.senderStaffId,
      },
    });

    const rawHistory = await repository.recentMessages(
      conversation.id,
      this.historyWindow(message.conversationType) + HISTORY_TRIM_SLACK,
    );
    // 重试同一条失败消息（同 messageId 且尚未形成配对助手回复）时，避免在输入上下文中重复拼接该条用户发言
    const trailing = rawHistory[rawHistory.length - 1];
    const isDuplicateTrailingRetry =
      trailing?.role === 'user' &&
      trailing.metadata?.messageId === message.messageId;
    const history = isDuplicateTrailingRetry
      ? rawHistory.slice(0, -1)
      : rawHistory;
    const memoryContext = await this.buildMemoryContext({
      message,
      dbConversationId: conversation.id,
      userText: text,
      personKey,
      personaSystemPrompt: buildSystemPrompt(persona),
      audience: message.conversationType === '2' ? 'group' : 'single',
      excludeMessageId: message.messageId,
    });
    const baseExtraPrompt = await this.buildExtraSystemPrompt(
      message,
      text,
      handle.proactive ?? false,
      personKey,
      testcaseWorkspace,
    );
    const extraSystemPrompt = [
      baseExtraPrompt,
      handle.systemPromptOverride?.trim()
        ? `【控制台会话附加设定】\n${handle.systemPromptOverride.trim()}`
        : undefined,
    ]
      .filter((section): section is string => Boolean(section))
      .join('\n\n') || undefined;
    const messages = assembler.build({
      persona,
      history,
      windowMessages: this.historyWindow(message.conversationType),
      conversationKey: conversation.id,
      userText: text,
      now: this.now,
      memoryContext,
      ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
      groupChat: message.conversationType === '2',
      userSpeaker: message.senderNick,
    });

    if (!isDuplicateTrailingRetry) {
      await repository.appendMessage({
        conversationId: conversation.id,
        role: 'user',
        content: text,
        metadata: {
          messageId: message.messageId,
          senderStaffId: message.senderStaffId,
          senderNick: message.senderNick,
          conversationType: message.conversationType,
        },
      });
    }

    const startedAt = this.now();
    const testcaseWorkspaceBinding = handle.testcaseWorkspaceBinding ?? {
      current: testcaseWorkspace
        ? {
            workspaceId: testcaseWorkspace.workspaceId,
            baseRevision: testcaseWorkspace.baseRevision,
          }
        : null,
    };
    let result: RunResult;
    try {
      result = await engine.run({
        messages,
        context: {
          conversationId: message.conversationId,
          messageId: message.messageId,
          senderStaffId: message.senderStaffId,
          senderNick: message.senderNick,
          conversationType: message.conversationType,
          ...(isUnresolvedDwsEventSender(message)
            ? { senderIdentityUnresolved: true }
            : {}),
          personKey,
          deadlineAt: startedAt + runPolicy.maxWallTimeMs,
          now: this.now,
          proactive: handle.proactive ?? false,
          ...(testcaseWorkspaceBinding.current
            ? { workspaceId: testcaseWorkspaceBinding.current.workspaceId }
            : {}),
          testcaseWorkspaceBinding,
          ...(handle.notify ? { notify: handle.notify } : {}),
        },
        emit: handle.emit,
        signal: handle.signal,
        ...(extendedBudget ? { policyOverride: runPolicy } : {}),
      });
    } catch (error) {
      this.options.logger?.warn?.(
        {
          conversationKey: conversation.conversationKey,
          messageId: message.messageId,
          error: error instanceof Error ? error.message : String(error),
        },
        'agent turn failed before assistant response',
      );
      throw error;
    }
    await this.recordUsage(
      message,
      result,
      handle.proactive ?? false,
      {},
      quota.reservation,
    );

    await repository.appendMessage({
      conversationId: conversation.id,
      role: 'assistant',
      content: result.answer,
      reasoning: result.reasoning || null,
      tokenCount: result.usage.totalTokens,
      metadata: {
        messageId: message.messageId,
        steps: result.usage.steps,
        durationMs: result.usage.durationMs,
        ...(result.model ? { model: result.model } : {}),
      },
    });

    this.options.logger?.info(
      {
        conversationKey: conversation.conversationKey,
        messageId: message.messageId,
        steps: result.usage.steps,
        tokens: result.usage.totalTokens,
        durationMs: result.usage.durationMs,
      },
      'agent turn completed',
    );

    this.scheduleMemoryMaintenance(
      conversation.id,
      message,
      text,
      result.answer,
      personKey,
    );
    return result;
  }

  /**
   * L3：旁听漏斗判定 PROACTIVE_REPLY 后，携带群聊上下文唤醒 ReAct 主引擎。
   * 非群聊、@ 消息或非主动回复决策一律不执行。
   */
  public async handleBystanderMessage(
    message: InboundMessage,
    handle: ProactiveHandleOptions,
  ): Promise<RunResult | null> {
    if (message.conversationType !== '2' || message.isAtBot) return null;
    if (handle.decision.action !== 'PROACTIVE_REPLY') return null;

    const text = handle.decision.extractedQuery.trim() || message.text.trim();
    if (!text) return null;
    if (!assessRequestAdmission(text).accepted) {
      this.options.logger?.info(
        {
          conversationId: message.conversationId,
          messageId: message.messageId,
        },
        'proactive reply skipped: request exceeds admission limits',
      );
      return null;
    }
    const quota = await this.enforceQuota(message, handle.emit, true);
    if (quota.answer) return null;

    const { repository, assembler, engine, policy } = this.options;
    const { persona, personKey } = await this.resolveTurnContext(message);
    const policyConfig = await this.loadBystanderPolicy(message.conversationId);
    const confidenceThreshold = handle.decision.activation
      ? (policyConfig?.activationConfidence ?? 0.7)
      : policyConfig?.confidenceThreshold;
    if (
      confidenceThreshold !== undefined &&
      handle.decision.confidence < confidenceThreshold
    ) {
      await this.options.usageGuard?.release?.(quota.reservation);
      this.options.logger?.info(
        {
          conversationId: message.conversationId,
          confidence: handle.decision.confidence,
          threshold: confidenceThreshold,
        },
        'proactive reply rejected by harness threshold',
      );
      return null;
    }

    const conversation = await repository.ensureConversation({
      conversationKey: conversationKeyFor(message),
      conversationType: message.conversationType,
      title: conversationTitleFor(message),
      metadata: {
        conversationId: message.conversationId,
        senderStaffId: message.senderStaffId,
      },
    });

    const history = await repository.recentMessages(
      conversation.id,
      this.historyWindow(message.conversationType),
    );
    const memoryContext = await this.buildMemoryContext({
      message,
      dbConversationId: conversation.id,
      userText: text,
      personKey,
      personaSystemPrompt: buildSystemPrompt(persona),
      audience: 'group',
      excludeMessageId: message.messageId,
    });
    const testcaseWorkspace = await this.loadTestcaseWorkspace(message);
    const qaModeActive =
      policyConfig !== undefined &&
      isQaModeActive(policyConfig, this.now());
    const activationDirected =
      handle.decision.activation === true && !qaModeActive;
    const qaModeDirective = handle.decision.qaModeDirective === true;

    let messages: ReturnType<typeof assembler.build>;
    if (qaModeActive) {
      // 答疑模式对齐正常@回复：成员原话 + 昵称前缀 + 正常附加提示，模型走 default/admin
      const qaExtraPrompt = await this.buildExtraSystemPrompt(
        message,
        message.text.trim(),
        false,
        personKey,
        testcaseWorkspace,
      );
      messages = assembler.build({
        persona,
        history,
        windowMessages: this.historyWindow(message.conversationType),
        conversationKey: conversation.id,
        userText: message.text.trim(),
        now: this.now,
        memoryContext,
        ...(qaExtraPrompt ? { extraSystemPrompt: qaExtraPrompt } : {}),
        groupChat: true,
        userSpeaker: message.senderNick,
      });
    } else if (activationDirected) {
      const activationExtraPrompt = await this.buildExtraSystemPrompt(
        message,
        message.text.trim(),
        false,
        personKey,
        testcaseWorkspace,
      );
      messages = assembler.build({
        persona,
        history,
        windowMessages: this.historyWindow(message.conversationType),
        conversationKey: conversation.id,
        userText: message.text.trim(),
        now: this.now,
        memoryContext,
        ...(activationExtraPrompt
          ? {
              extraSystemPrompt: [
                '群成员正在激活窗口内直接与你对话，请像延续当前问答一样自然回复。',
                activationExtraPrompt,
              ].join('\n'),
            }
          : {
              extraSystemPrompt:
                '群成员正在激活窗口内直接与你对话，请像延续当前问答一样自然回复。',
            }),
        groupChat: true,
        userSpeaker: message.senderNick,
      });
    } else if (qaModeDirective) {
      const directiveExtraPrompt = await this.buildExtraSystemPrompt(
        message,
        message.text.trim(),
        false,
        personKey,
        testcaseWorkspace,
      );
      const directiveInstruction =
        '群成员发出了明确的答疑模式开关指令，请直接调用 group_qa_mode 工具执行并在正文向群成员宣布结果。';
      messages = assembler.build({
        persona,
        history,
        windowMessages: this.historyWindow(message.conversationType),
        conversationKey: conversation.id,
        userText: message.text.trim(),
        now: this.now,
        memoryContext,
        extraSystemPrompt: directiveExtraPrompt
          ? `${directiveInstruction}\n${directiveExtraPrompt}`
          : directiveInstruction,
        groupChat: true,
        userSpeaker: message.senderNick,
      });
    } else {
      const glossaryPrompt = await this.buildGlossaryPrompt(message, text);
      const proactiveInstruction = [
        '你正在钉钉群里主动提供帮助（并非被 @）。',
        '请结合群聊旁听记录核实问题，直接给出结论、关键依据与下一步建议。',
        '不要说明你在旁听，不要复述整段群聊，保持简洁，避免刷屏。',
        `需要查证的问题：${text}`,
      ].join('\n');
      const extensionPrompt = await this.buildExtensionPrompt(
        message,
        text,
        true,
        testcaseWorkspace,
      );
      const extraSystemPrompt = [extensionPrompt, glossaryPrompt]
        .filter((section): section is string => Boolean(section))
        .join('\n\n');
      messages = assembler.build({
        persona,
        history,
        windowMessages: this.historyWindow(message.conversationType),
        userText: proactiveInstruction,
        now: this.now,
        memoryContext,
        ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
        groupChat: true,
        // 主动回复的 user 消息是系统指令，不使用成员昵称加前缀
      });
    }

    await repository.appendMessage({
      conversationId: conversation.id,
      role: 'user',
      content: text,
      metadata: {
        messageId: message.messageId,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        conversationType: message.conversationType,
        proactive: true,
        triggerReason: handle.decision.triggerReason,
        confidence: handle.decision.confidence,
        ...(handle.decision.activation ? { activation: true } : {}),
      },
    });

    const startedAt = this.now();
    const testcaseWorkspaceBinding: TestcaseWorkspaceBinding = {
      current: testcaseWorkspace
        ? {
            workspaceId: testcaseWorkspace.workspaceId,
            baseRevision: testcaseWorkspace.baseRevision,
          }
        : null,
    };
    const result = await engine.run({
      messages,
      context: {
        conversationId: message.conversationId,
        messageId: message.messageId,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        conversationType: message.conversationType,
        ...(isUnresolvedDwsEventSender(message)
          ? { senderIdentityUnresolved: true }
          : {}),
        personKey,
        deadlineAt: startedAt + policy.maxWallTimeMs,
        now: this.now,
        proactive: true,
        ...(qaModeActive ? { qaMode: true } : {}),
        ...(qaModeDirective ? { qaModeDirective: true } : {}),
        ...(activationDirected ? { activation: true } : {}),
        ...(testcaseWorkspaceBinding.current
          ? { workspaceId: testcaseWorkspaceBinding.current.workspaceId }
          : {}),
        testcaseWorkspaceBinding,
        ...(handle.notify ? { notify: handle.notify } : {}),
      },
      emit: handle.emit,
      signal: handle.signal,
    });
    await this.recordUsage(message, result, true, {}, quota.reservation);

    await repository.appendMessage({
      conversationId: conversation.id,
      role: 'assistant',
      content: result.answer,
      reasoning: result.reasoning || null,
      tokenCount: result.usage.totalTokens,
      metadata: {
        messageId: message.messageId,
        proactive: true,
        steps: result.usage.steps,
        durationMs: result.usage.durationMs,
        ...(result.model ? { model: result.model } : {}),
        ...(handle.decision.activation ? { activation: true } : {}),
      },
    });

    this.options.logger?.info(
      {
        conversationKey: conversation.conversationKey,
        messageId: message.messageId,
        triggerReason: handle.decision.triggerReason,
        confidence: handle.decision.confidence,
        steps: result.usage.steps,
        tokens: result.usage.totalTokens,
      },
      'proactive reply completed',
    );

    this.scheduleMemoryMaintenance(
      conversation.id,
      message,
      text,
      result.answer,
      personKey,
    );
    return result;
  }

  /**
   * 静默调查入口：对群里未触发主动回复的疑点做只读查证。
   * 不写会话历史、不流式打扰群成员，仅记录用量归因；是否浮出由调用方决定。
   */
  public async investigate(
    message: InboundMessage,
    input: InvestigationHandleOptions,
  ): Promise<RunResult> {
    const query = input.query.trim();
    if (!query) throw new Error('静默调查缺少待核实的问题');
    const engine = this.options.investigationEngine ?? this.options.engine;
    const { repository, assembler, policy } = this.options;
    const { persona, personKey } = await this.resolveTurnContext(message);

    const conversation = await repository.ensureConversation({
      conversationKey: conversationKeyFor(message),
      conversationType: message.conversationType,
      title: conversationTitleFor(message),
      metadata: {
        conversationId: message.conversationId,
        senderStaffId: message.senderStaffId,
      },
    });
    const memoryContext = await this.buildMemoryContext({
      message,
      dbConversationId: conversation.id,
      userText: query,
      personKey,
      personaSystemPrompt: buildSystemPrompt(persona),
      audience: 'group',
      excludeMessageId: message.messageId,
    });
    const testcaseWorkspace = await this.loadTestcaseWorkspace(message);
    const extensionPrompt = await this.buildExtensionPrompt(
      message,
      query,
      true,
      testcaseWorkspace,
    );
    const instruction = [
      '你正在钉钉群里做静默调查（只读），群成员看不到调查过程。',
      '只使用只读工具（检索、读取、查询）核实事实；不要声称已执行任何写操作，不要编造数据。',
      '最多进行 3 轮工具调用；证据不足就停止，不要反复搜索。',
      '最终只输出一个 JSON 对象，不要输出 JSON 之外的文字：',
      '{"confidence":0到1的数字,"findings":["可核实的事实"],"sources":["链接或数据来源"],"answer":"可直接发到群里的简洁答复"}',
      '若证据不足：confidence 低于 0.4，findings 与 sources 留空，answer 说明无法确认。',
      `待核实问题：${query}`,
    ].join('\n');
    const messages = assembler.build({
      persona,
      history: [],
      userText: instruction,
      now: this.now,
      memoryContext,
      ...(extensionPrompt ? { extraSystemPrompt: extensionPrompt } : {}),
      groupChat: true,
    });

    const startedAt = this.now();
    const deadlineMs = input.maxWallTimeMs ?? policy.maxWallTimeMs;
    const testcaseWorkspaceBinding: TestcaseWorkspaceBinding = {
      current: testcaseWorkspace
        ? {
            workspaceId: testcaseWorkspace.workspaceId,
            baseRevision: testcaseWorkspace.baseRevision,
          }
        : null,
    };
    const emit = input.emit ?? ((): void => {});
    const result = await engine.run({
      messages,
      context: {
        conversationId: message.conversationId,
        messageId: message.messageId,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        conversationType: message.conversationType,
        personKey,
        deadlineAt: startedAt + deadlineMs,
        now: this.now,
        proactive: true,
        jobKind: 'investigation',
        worker: 'research',
        ...(testcaseWorkspaceBinding.current
          ? { workspaceId: testcaseWorkspaceBinding.current.workspaceId }
          : {}),
        testcaseWorkspaceBinding,
      },
      emit,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await this.recordUsage(message, result, true, {
      jobKind: 'investigation',
      worker: 'research',
    });

    this.options.logger?.info(
      {
        conversationId: message.conversationId,
        messageId: message.messageId,
        steps: result.usage.steps,
        tokens: result.usage.totalTokens,
        durationMs: result.usage.durationMs,
      },
      'silent investigation turn completed',
    );
    return result;
  }

  /**
   * 后台任务入口：由持久化任务队列在独立上下文中调用。
   * 与即时对话共享会话、记忆与用量链路，但不占用用户请求队列。
   */
  public async runJob(
    job: AgentJob,
    handle: JobHandleOptions,
  ): Promise<JobRunResult> {
    const text = job.prompt.trim();
    if (!text) throw new Error('后台任务缺少需求描述');
    const workerName =
      handle.worker !== undefined && isWorkerName(handle.worker)
        ? handle.worker
        : undefined;
    const workerRuntime = workerName
      ? this.options.workerRuntimes?.[workerName]
      : undefined;
    const workerProfile = workerRuntime?.profile;
    if (handle.worker && !workerRuntime) {
      this.options.logger?.warn(
        { jobId: job.id, worker: handle.worker },
        'unknown worker, falling back to main engine',
      );
    }

    const message: InboundMessage = {
      messageId: job.messageId || `job_${job.id}`,
      conversationId: job.conversationId,
      conversationType: job.conversationType,
      senderStaffId: job.senderStaffId || 'job-runner',
      senderNick: job.senderNick || '后台任务',
      isAtBot: true,
      text,
      rawPayload: {
        source: 'agent_job',
        jobId: job.id,
        jobKind: job.kind,
        ...(workerName ? { worker: workerName } : {}),
      },
      timestamp: job.createdAt,
    };
    const proactive = job.metadata.proactive === true;
    const requestedWorkspace = requestedWorkspaceFromMetadata(job.metadata);
    const hasWorkspaceMetadata =
      'workspaceId' in job.metadata || 'baseRevision' in job.metadata;
    if (hasWorkspaceMetadata && !requestedWorkspace) {
      throw new Error('后台任务的测试用例工作区元数据无效');
    }
    const testcaseWorkspace = requestedWorkspace
      ? await this.loadTestcaseWorkspace(message, requestedWorkspace)
      : null;
    if (requestedWorkspace && !testcaseWorkspace) {
      throw new Error('后台任务无法恢复指定的测试用例工作区快照');
    }

    const basePolicy = workerProfile?.policy ?? this.options.policy;
    const runPolicy =
      this.options.resolveRunPolicy?.({
        message,
        text,
        testcaseWorkspace,
        explicitWorkspace: Boolean(requestedWorkspace),
      }) ?? basePolicy;
    const extendedBudget = runPolicy !== basePolicy;
    const quota = await this.enforceQuota(
      message,
      handle.emit,
      false,
      runPolicy.maxTotalTokens,
    );
    if (quota.answer) return quota.answer;

    const { repository, assembler } = this.options;
    const { persona, personKey } = await this.resolveTurnContext(message);
    const engine = workerRuntime?.engine ?? this.options.engine;
    const policy = runPolicy;
    const conversation = await repository.ensureConversation({
      conversationKey: conversationKeyFor(message),
      conversationType: message.conversationType,
      title: conversationTitleFor(message),
      metadata: {
        conversationId: message.conversationId,
        senderStaffId: message.senderStaffId,
      },
    });

    const windowMessages =
      job.kind === 'scheduled'
        ? Math.min(
            this.historyWindow(message.conversationType),
            SCHEDULED_JOB_HISTORY_WINDOW,
          )
        : this.historyWindow(message.conversationType);
    const history = await repository.recentMessages(
      conversation.id,
      windowMessages,
    );
    const memoryContext = await this.buildMemoryContext({
      message,
      dbConversationId: conversation.id,
      userText: text,
      personKey,
      personaSystemPrompt: buildSystemPrompt(persona),
      audience: message.conversationType === '2' ? 'group' : 'single',
    });
    const extraSystemPrompt = await this.buildExtraSystemPrompt(
      message,
      text,
      proactive,
      personKey,
      testcaseWorkspace,
    );
    const jobInstruction = [
      `这是一个后台任务（${job.kind}），用户不会实时查看执行过程。`,
      ...(workerProfile
        ? [
            `执行单元：${workerProfile.title}（${workerProfile.name}）`,
            workerProfile.instruction,
            WORKER_OUTPUT_CONTRACT,
          ]
        : []),
      ...scheduledRunMemoryLines(job.metadata.previousResults),
      '请独立完成需求，在最终回答中给出可交付结果、关键依据与后续建议；不要输出“稍后马上”之类的过程承诺。',
      `后台任务 ID：${job.id}`,
      `任务需求：${text}`,
    ].join('\n');
    const messages = assembler.build({
      persona,
      history,
      windowMessages,
      userText: jobInstruction,
      now: this.now,
      memoryContext,
      ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
      groupChat: message.conversationType === '2',
      ...(message.conversationType === '1'
        ? { userSpeaker: message.senderNick }
        : {}),
    });

    await repository.appendMessage({
      conversationId: conversation.id,
      role: 'user',
      content: text,
      metadata: {
        messageId: message.messageId,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        conversationType: message.conversationType,
        jobId: job.id,
        jobKind: job.kind,
        ...(workerName ? { worker: workerName } : {}),
      },
    });

    const startedAt = this.now();
    const testcaseWorkspaceBinding: TestcaseWorkspaceBinding = {
      current: testcaseWorkspace
        ? {
            workspaceId: testcaseWorkspace.workspaceId,
            baseRevision: testcaseWorkspace.baseRevision,
          }
        : null,
      ...(job.metadata.workspaceAutoSnapshotted === true
        ? { autoSnapshotted: true }
        : {}),
    };
    let result: RunResult;
    try {
      result = await engine.run({
        messages,
        context: {
          conversationId: message.conversationId,
          messageId: message.messageId,
          senderStaffId: message.senderStaffId,
          senderNick: message.senderNick,
          conversationType: message.conversationType,
          personKey,
          deadlineAt: startedAt + policy.maxWallTimeMs,
          now: this.now,
          proactive,
          jobId: job.id,
          jobKind: job.kind,
          ...(testcaseWorkspaceBinding.current
            ? { workspaceId: testcaseWorkspaceBinding.current.workspaceId }
            : {}),
          testcaseWorkspaceBinding,
          ...(workerName ? { worker: workerName } : {}),
          ...(handle.notify ? { notify: handle.notify } : {}),
        },
        emit: handle.emit,
        signal: handle.signal,
        ...(handle.checkpoint ? { checkpoint: handle.checkpoint } : {}),
        ...(extendedBudget ? { policyOverride: runPolicy } : {}),
      });
    } finally {
      const updatedBinding = testcaseWorkspaceBinding.current;
      const bindingChanged =
        updatedBinding &&
        (!requestedWorkspace ||
          updatedBinding.workspaceId !== requestedWorkspace.workspaceId ||
          updatedBinding.baseRevision !== requestedWorkspace.baseRevision);
      if (bindingChanged && handle.onWorkspaceBindingChange) {
        try {
          await handle.onWorkspaceBindingChange(updatedBinding);
        } catch (error) {
          this.options.logger?.warn(
            {
              jobId: job.id,
              workspaceId: updatedBinding.workspaceId,
              baseRevision: updatedBinding.baseRevision,
              error: error instanceof Error ? error.message : String(error),
            },
            'failed to persist updated testcase workspace binding for job',
          );
        }
      }
    }
    await this.recordUsage(
      message,
      result,
      proactive,
      {
        jobId: job.id,
        jobKind: job.kind,
        ...(workerName ? { worker: workerName } : {}),
      },
      quota.reservation,
    );

    let workerOutput: WorkerOutput | undefined;
    if (workerProfile) {
      workerOutput = parseWorkerOutput(result.answer) ?? undefined;
      if (!workerOutput) {
        this.options.logger?.warn(
          { jobId: job.id, worker: workerProfile.name },
          'worker output is not structured JSON, falling back to raw answer',
        );
      }
    }
    const finalAnswer = workerOutput?.summary ?? result.answer;
    const paused = result.watchdog?.action === 'pause';
    const refused = result.refusal !== undefined;

    if (!paused && !refused) {
      await repository.appendMessage({
        conversationId: conversation.id,
        role: 'assistant',
        content: finalAnswer,
        reasoning: result.reasoning || null,
        tokenCount: result.usage.totalTokens,
        metadata: {
          messageId: message.messageId,
          jobId: job.id,
          jobKind: job.kind,
          ...(workerName ? { worker: workerName } : {}),
          ...(workerOutput ? { workerStatus: workerOutput.status } : {}),
          steps: result.usage.steps,
          durationMs: result.usage.durationMs,
          ...(result.model ? { model: result.model } : {}),
          ...(result.watchdog
            ? {
                watchdog: result.watchdog.action,
                watchdogCode: result.watchdog.code,
              }
            : {}),
        },
      });
    }

    this.options.logger?.info(
      {
        conversationKey: conversation.conversationKey,
        jobId: job.id,
        jobKind: job.kind,
        ...(workerName ? { worker: workerName } : {}),
        ...(workerOutput ? { workerStatus: workerOutput.status } : {}),
        ...(result.watchdog
          ? {
              watchdog: result.watchdog.action,
              watchdogCode: result.watchdog.code,
            }
          : {}),
        steps: result.usage.steps,
        tokens: result.usage.totalTokens,
        durationMs: result.usage.durationMs,
      },
      'agent job completed',
    );

    if (!paused && !refused) {
      this.scheduleMemoryMaintenance(
        conversation.id,
        message,
        text,
        finalAnswer,
        personKey,
      );
    }
    return {
      ...result,
      answer: finalAnswer,
      ...(workerOutput ? { workerOutput } : {}),
    };
  }

  /** 测试与优雅停机时等待后台摘要/画像抽取完成 */
  public async flushMemoryTasks(): Promise<void> {
    await Promise.allSettled([...this.memoryTasks]);
  }

  /** 人设热更新：下一条消息立即使用新 Prompt */
  public updatePersona(persona: PersonaInput): void {
    this.options.persona = persona;
  }

  /** 动态循环预算热更新 */
  public updatePolicy(policy: DynamicLoopPolicy): void {
    this.options.policy = policy;
  }

  private async resolveTurnContext(
    message: InboundMessage,
  ): Promise<{ personKey: string; persona: PersonaInput }> {
    let personKey = defaultPersonKeyFor(message);
    if (this.options.identity) {
      try {
        personKey = (await this.options.identity.resolve(message)).personKey;
      } catch (error) {
        this.options.logger?.warn(
          {
            conversationId: message.conversationId,
            senderStaffId: message.senderStaffId,
            error: error instanceof Error ? error.message : String(error),
          },
          'person identity resolution failed, using isolated fallback',
        );
      }
    }

    let persona: PersonaInput = this.options.persona;
    if (this.options.personas) {
      try {
        persona = await this.options.personas.resolve({
          conversationType: message.conversationType,
          conversationId: message.conversationId,
          personKey,
        });
      } catch (error) {
        this.options.logger?.warn(
          {
            conversationId: message.conversationId,
            personKey,
            error: error instanceof Error ? error.message : String(error),
          },
          'persona resolution failed, using system default',
        );
      }
    }
    return { personKey, persona };
  }

  private async buildMemoryContext(input: {
    message: InboundMessage;
    dbConversationId: string;
    userText: string;
    personKey: string;
    personaSystemPrompt: string;
    audience: 'single' | 'group';
    excludeMessageId?: string;
  }): Promise<AssembledMemoryContext | undefined> {
    const memory = this.options.memory;
    if (!memory) return undefined;
    const { message, audience } = input;

    let groupTranscript = '';
    if (audience === 'group' && this.options.bystander) {
      const policy = await this.loadBystanderPolicy(message.conversationId);
      groupTranscript = this.options.bystander.buffer.format(
        message.conversationId,
        {
          limit: policy?.slidingWindowSize ?? 20,
          ...(input.excludeMessageId
            ? { excludeMessageId: input.excludeMessageId }
            : {}),
        },
      );
    }

    let userGroupSharing: 'off' | 'shareable' | 'all' | undefined;
    if (audience === 'group' && this.options.personSettings) {
      try {
        userGroupSharing = await this.options.personSettings.resolveGroupMode(
          input.personKey,
          message.conversationId,
        );
      } catch (error) {
        userGroupSharing = 'off';
        this.options.logger?.warn(
          {
            conversationId: message.conversationId,
            personKey: input.personKey,
            error: error instanceof Error ? error.message : String(error),
          },
          'memory consent resolution failed, disabling group memory sharing',
        );
      }
    }

    return memory.assemble({
      personaSystemPrompt: input.personaSystemPrompt,
      userId: input.personKey,
      speakerNick: message.senderNick,
      conversationId: input.dbConversationId,
      ...(audience === 'group'
        ? { groupConversationId: message.conversationId }
        : {}),
      ...(userGroupSharing ? { userGroupSharing } : {}),
      audience,
      groupRecentTranscript: groupTranscript,
      activeTurnMessages: [{ role: 'user', content: input.userText }],
      semanticQuery: input.userText,
    });
  }

  private async buildGlossaryPrompt(
    message: InboundMessage,
    query: string,
  ): Promise<string | undefined> {
    const glossary = this.options.glossary;
    if (!glossary) return undefined;
    try {
      const result = await glossary.buildContext({
        conversationType: message.conversationType,
        query,
      });
      const prompt = result.prompt.trim();
      return prompt || undefined;
    } catch (error) {
      this.options.logger?.warn(
        {
          conversationId: message.conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        'failed to build glossary prompt, continuing without it',
      );
      return undefined;
    }
  }

  private async loadTestcaseWorkspace(
    message: InboundMessage,
    requestedWorkspace?: { workspaceId: string; baseRevision: number },
    supplied?: TestcaseWorkspaceSnapshot,
  ): Promise<TestcaseWorkspaceSnapshot | null> {
    if (supplied) return supplied;
    const resolver = this.options.resolveTestcaseWorkspace;
    if (!resolver) return null;
    try {
      return await resolver({
        message,
        ...(requestedWorkspace ? { requestedWorkspace } : {}),
      });
    } catch (error) {
      this.options.logger?.warn(
        {
          conversationId: message.conversationId,
          messageId: message.messageId,
          workspaceId: requestedWorkspace?.workspaceId,
          error: error instanceof Error ? error.message : String(error),
        },
        'failed to resolve testcase workspace, continuing without it',
      );
      return null;
    }
  }

  private async buildExtraSystemPrompt(
    message: InboundMessage,
    text: string,
    proactive: boolean,
    personKey?: string,
    testcaseWorkspace?: TestcaseWorkspaceSnapshot | null,
  ): Promise<string | undefined> {
    const extensionPrompt = await this.buildExtensionPrompt(
      message,
      text,
      proactive,
      testcaseWorkspace,
    );
    const glossaryPrompt = await this.buildGlossaryPrompt(message, text);
    const personPrompt = personKey
      ? await this.buildPersonPrompt(personKey, message.conversationType)
      : undefined;
    const sections = [extensionPrompt, personPrompt, glossaryPrompt].filter(
      (section): section is string => Boolean(section),
    );
    return sections.length > 0 ? sections.join('\n\n') : undefined;
  }

  private async buildPersonPrompt(
    personKey: string,
    conversationType: '1' | '2',
  ): Promise<string | undefined> {
    const settings = this.options.personSettings;
    if (!settings) return undefined;
    try {
      return (await settings.buildPrompt(personKey, conversationType))?.trim() || undefined;
    } catch (error) {
      this.options.logger?.warn(
        {
          personKey,
          conversationType,
          error: error instanceof Error ? error.message : String(error),
        },
        'failed to build personal preference prompt, continuing without it',
      );
      return undefined;
    }
  }

  /** 群聊沿用 windowMessages（默认 20），单聊用 singleWindowMessages（默认 10） */
  private historyWindow(conversationType: '1' | '2'): number {
    return conversationType === '2'
      ? this.options.windowMessages
      : (this.options.singleWindowMessages ?? 10);
  }

  private async buildExtensionPrompt(
    message: InboundMessage,
    text: string,
    proactive: boolean,
    testcaseWorkspace?: TestcaseWorkspaceSnapshot | null,
  ): Promise<string | undefined> {
    const extensions = this.options.extensions;
    if (!extensions) return undefined;
    try {
      const prompt = (await extensions.build({
        message,
        text,
        proactive,
        ...(testcaseWorkspace ? { testcaseWorkspace } : {}),
      }))?.trim();
      return prompt || undefined;
    } catch (error) {
      this.options.logger?.warn(
        {
          conversationId: message.conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        'failed to build extension prompt, continuing without it',
      );
      return undefined;
    }
  }

  private async loadBystanderPolicy(
    conversationId: string,
  ): Promise<GroupBystanderPolicy | undefined> {
    const bystander = this.options.bystander;
    if (!bystander) return undefined;
    try {
      return await bystander.policyProvider(conversationId);
    } catch (error) {
      this.options.logger?.warn(
        {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        'failed to load bystander policy, using defaults',
      );
      return undefined;
    }
  }

  /**
   * 主动回复超出配额时静默放弃，@ 消息则直接回复配额提示，避免白白调用模型。
   */
  private async enforceQuota(
    message: InboundMessage,
    emit: (event: AgentStreamEvent) => void,
    proactive: boolean,
    reserveTokens?: number,
  ): Promise<{
    answer: RunResult | null;
    reservation: UsageReservation | null;
  }> {
    const guard = this.options.usageGuard;
    if (!guard) return { answer: null, reservation: null };
    try {
      const reservation = await guard.assertWithinQuota(
        {
          senderStaffId: message.senderStaffId,
          conversationId: message.conversationId,
          conversationType: message.conversationType,
        },
        { reserveTokens: reserveTokens ?? this.options.policy.maxTotalTokens },
      );
      return { answer: null, reservation: reservation ?? null };
    } catch (error) {
      if (!(error instanceof QuotaExceededError)) throw error;
      this.options.logger?.warn(
        {
          conversationId: message.conversationId,
          senderStaffId: message.senderStaffId,
          scope: error.scope,
          used: error.used,
          limit: error.limit,
          proactive,
        },
        'daily token quota exceeded',
      );
      if (proactive) {
        return {
          answer: { answer: '', reasoning: '', usage: emptyUsage() },
          reservation: null,
        };
      }
      const answer = `${error.message}，配额将在次日 0 点（Asia/Shanghai）重置。`;
      emit({ type: 'answer_delta', content: answer, final: true });
      emit({ type: 'completed', usage: emptyUsage() });
      return {
        answer: { answer, reasoning: '', usage: emptyUsage() },
        reservation: null,
      };
    }
  }

  /**
   * 明文里已经写明是 20 分钟以上的任务时，不调用模型、不写记忆，
   * 直接告知提问者机器人不认可该需求。
   * 已放宽预算的长任务（测试用例编写）不受该时长启发式拦截，仍受自身硬上限约束。
   */
  private enforceAdmission(
    senderStaffId: string,
    conversationId: string,
    text: string,
    emit: (event: AgentStreamEvent) => void,
    proactive: boolean,
    policy: DynamicLoopPolicy = this.options.policy,
    extendedBudget = false,
  ): RunResult | null {
    const decision = extendedBudget
      ? { accepted: true }
      : assessRequestAdmission(text);
    if (decision.accepted) return null;
    const answer = formatAdmissionRefusal(decision, policy);
    this.options.logger?.info(
      {
        conversationId,
        senderStaffId,
        matched: decision.matched,
        durationMs: decision.durationMs,
        proactive,
      },
      'request refused by admission guard',
    );
    emit({ type: 'answer_delta', content: answer, final: true });
    emit({ type: 'completed', usage: emptyUsage() });
    return { answer, reasoning: '', usage: emptyUsage() };
  }

  private async recordUsage(
    message: InboundMessage,
    result: RunResult,
    proactive: boolean,
    attribution: { jobId?: string; jobKind?: string; worker?: string } = {},
    reservation: UsageReservation | null = null,
  ): Promise<void> {
    const guard = this.options.usageGuard;
    if (!guard) return;
    try {
      await guard.record(
        {
          conversationId: message.conversationId,
          conversationType: message.conversationType,
          senderStaffId: message.senderStaffId,
          senderNick: message.senderNick,
          model: result.model ?? 'unknown',
          totalTokens: result.usage.totalTokens,
          ...(result.usage.inputTokens !== undefined
            ? { inputTokens: result.usage.inputTokens }
            : {}),
          ...(result.usage.outputTokens !== undefined
            ? { outputTokens: result.usage.outputTokens }
            : {}),
          ...(result.usage.cachedTokens !== undefined
            ? { cachedTokens: result.usage.cachedTokens }
            : {}),
          steps: result.usage.steps,
          durationMs: result.usage.durationMs,
          proactive,
          ...(attribution.jobId ? { jobId: attribution.jobId } : {}),
          ...(attribution.jobKind ? { jobKind: attribution.jobKind } : {}),
          ...(attribution.worker ? { worker: attribution.worker } : {}),
        },
        reservation,
      );
    } catch (error) {
      this.options.logger?.warn(
        {
          messageId: message.messageId,
          error: error instanceof Error ? error.message : String(error),
        },
        'failed to record token usage',
      );
    }
  }

  private scheduleMemoryMaintenance(
    conversationId: string,
    message: InboundMessage,
    userText: string,
    assistantText: string,
    personKey: string,
  ): void {
    const memory = this.options.memory;
    if (!memory) return;

    let tracked: Promise<void>;
    tracked = (async () => {
      const history = await this.options.repository.recentMessages(
        conversationId,
        this.options.fullHistoryLimit ?? 200,
      );
      await memory.maybeCompress(conversationId, history);
      if (memory.shouldExtractSemantic(userText)) {
        await memory.captureSemantic({
          userId: personKey,
          speakerNick: message.senderNick,
          conversationId: message.conversationId,
          conversationType: message.conversationType,
          userText,
          assistantText,
          sourceMessageId: message.messageId,
        });
      }
    })()
      .catch((error) => {
        this.options.logger?.warn(
          {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          },
          'memory maintenance failed',
        );
      })
      .finally(() => {
        this.memoryTasks.delete(tracked);
      });
    this.memoryTasks.add(tracked);
  }
}
