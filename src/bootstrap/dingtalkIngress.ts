import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { DWClient } from 'dingtalk-stream';
import {
  recordStreamEventMetrics,
  type MetricsRegistry,
} from '../admin-api/metrics.js';
import {
  TraceCollector,
  formatTraceSenderNick,
  isNonEmployeeTraceLabel,
} from '../admin-api/runtime.js';
import type { DynamicConfigCenter } from '../config/DynamicConfigCenter.js';
import type { DrizzleReActTraceStore } from '../db/configSchema.js';
import { DrizzleDwsWriteTaskStore } from '../db/dwsWriteTaskSchema.js';
import type { Database } from '../db/client.js';
import { toTranscriptEntry } from '../bystander/GroupTranscriptBuffer.js';
import { CooldownLimiter } from '../bystander/CooldownLimiter.js';
import { DwsGroupMessageListener } from '../bystander/DwsGroupMessageListener.js';
import type { MessageDeliveryLease } from '../bystander/MessageDeliveryArbiter.js';
import {
  SilentInvestigationService,
  resolveSilentInvestigationConfig,
} from '../bystander/SilentInvestigationService.js';
import { DrizzleSilentInvestigationStore } from '../db/investigationSchema.js';
import type { CardActionEvent } from '../dingtalk/CardActions.js';
import {
  CardStreamer,
  OpenApiCardApi,
  type CardLogger,
} from '../dingtalk/CardStreamer.js';
import {
  EmotionReplier,
  OpenApiRobotEmotionApi,
} from '../dingtalk/EmotionReplier.js';
import {
  MENTION_ONLY_FALLBACK_REPLY,
  resolveMentionOnlyMessage,
} from '../dingtalk/MentionOnlyMessage.js';
import { replyMention } from '../dingtalk/Mentions.js';
import { StreamGateway, type StreamGatewayLogger } from '../dingtalk/StreamGateway.js';
import { sendTextFallback } from '../dingtalk/TextFallback.js';
import {
  isStaffUserId,
  isUnresolvedDwsEventSender,
  resolvedDwsEventStaffId,
} from '../dingtalk/userIds.js';
import { CommandRouter, parseCommand } from '../commands/CommandRouter.js';
import { detectStopIntent } from '../commands/StopIntent.js';
import { redactTraceRecord } from '../governance/redaction.js';
import {
  conversationKeyFor,
  conversationTitleFor,
  type HarnessLogger,
} from '../harness/AgentHarness.js';
import { buildConfirmedActionContext } from '../harness/approvalContext.js';
import { runTurnWithAsyncHandoff } from '../harness/AsyncTurnHandoff.js';
import type {
  BeginRunResult,
  RunControlRegistry,
} from '../harness/RunControlRegistry.js';
import {
  formatApprovalPrompt,
} from '../harness/ToolApprovalGate.js';
import { hashToolArgs } from '../harness/ToolExecutionLedger.js';
import { isReadOnlyToolName } from '../tools/toolRisk.js';
import { sharedLlmGateStats } from '../react/LlmRequestGate.js';
import {
  defaultPersonKeyFor,
  normalizeIdentityAlias,
} from '../identity/PersonIdentityService.js';
import { enrichInboundMessage } from '../multimodal/MessageEnricher.js';
import { generateWorkspaceArtifact } from '../tools/artifacts/ArtifactGenerator.js';
import { formatShanghaiDateTime } from '../time/shanghaiTime.js';
import {
  DWS_CONSENT_VERSION,
  DwsIdentityError,
  formatDwsConsentText,
} from '../tools/dws/DwsIdentityService.js';
import { DwsWriteTaskService } from '../tools/dws/DwsWriteTaskService.js';
import { formatJob, formatJobList, formatJobStatus } from '../jobs/JobService.js';
import type { SharedStateStore } from '../cluster/SharedStateStore.js';
import type { ConfigChangeEvent } from '../types/admin-and-console.js';
import type { DwsWriteTask } from '../types/dws-write-task.js';
import type {
  BystanderEvaluationResult,
  GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import {
  isActivationEnabled,
  isQaModeActive,
} from '../types/bystander-and-memory.js';
import type {
  AgentStreamEvent,
  ExecutionContext,
  InboundMessage,
  RunResult,
  TestcaseWorkspaceBinding,
} from '../types/core.js';
import type { AgentJobStore } from '../types/jobs.js';
import type { TestcaseWorkspaceSnapshot } from '../types/testcase-workspace.js';
import { isWorkerName } from '../types/workers.js';
import {
  divertTurnToBackground,
  shouldDivertForBackpressure,
  type ConcurrencyBackpressureDeps,
} from './concurrencyBackpressure.js';
import type { AgentRuntimesContext } from './agentRuntimes.js';
import type { BackgroundSchedulersContext } from './backgroundSchedulers.js';
import type { MemoryAndBystanderContext } from './memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from './toolsAndGovernance.js';
import {
  EMPTY_RESULT,
  FALLBACK_ERROR_TEXT,
  envCount,
  envEnabled,
  envSeconds,
  errorText,
  requiresExplicitDwsConfirmation,
  runWithTimeout,
  sendSessionWebhook,
  splitForDelivery,
  surfaceSilentInvestigation,
} from './envHelpers.js';
import { closeDeactivatedGroupActivations } from './activationPolicyLifecycle.js';
import type { WhitelistService } from '../whitelist/WhitelistService.js';
import type { DrizzleWhitelistStore } from '../db/whitelistSchema.js';
import type { DrizzleGroupDirectory } from '../db/configSchema.js';

export interface DingTalkIngressDeps {
  db: Database;
  configCenter: DynamicConfigCenter;
  traceStore: DrizzleReActTraceStore;
  feedbackStore: { append: (entry: { conversationId: string; messageId: string; senderStaffId: string; senderNick: string; content: string }) => Promise<unknown> };
  groupDirectory: DrizzleGroupDirectory;
  whitelistStore: DrizzleWhitelistStore;
  whitelist: WhitelistService;
  runControl: RunControlRegistry;
  metrics: MetricsRegistry;
  sharedState?: SharedStateStore;
  clusterEnabled: boolean;
  isLeader: () => boolean;
  redactionEnabled: boolean;
  harnessLogger: HarnessLogger;
  gatewayLogger: StreamGatewayLogger;
  cardLogger: CardLogger;
  tools: ToolsAndGovernanceContext;
  runtimes: AgentRuntimesContext;
  memory: MemoryAndBystanderContext;
  jobStore: AgentJobStore;
  getSchedulers: () => BackgroundSchedulersContext;
  setActiveClient: (client: DWClient | undefined) => void;
  resetTokenCache: () => void;
  getAccessToken: () => Promise<string>;
}

export interface DingTalkIngressContext {
  createStreamer: (
    message: InboundMessage,
    options?: { mention?: string; atAll?: boolean },
  ) => CardStreamer;
  resolveEmployeeDisplayName: (
    staffId: string | undefined,
  ) => Promise<string | undefined>;
  recordTrace: (
    collector: TraceCollector,
    message: InboundMessage,
    result: RunResult | null,
    proactive: boolean,
  ) => Promise<void>;
  dwsWriteTasksService: DwsWriteTaskService;
  startGateway: () => Promise<void>;
  startGatewayIfLeader: () => Promise<void>;
  stopGateway: () => void;
  rebuildGatewayForCredentials: () => void;
  refreshBystanderListenGroups: () => Promise<void>;
  startBystanderListener: () => Promise<void>;
  stopBystanderListener: () => void;
  isStreamConnected: () => boolean;
  isBystanderListenRunning: () => boolean;
  getAllowedListenConversations: () => Iterable<string>;
  getGatewaySeen: (messageId: string) => boolean;
}

const QUEUE_CANCELLED_TEXT = '这条问题已按 /stop 取消，没有执行。';

/** 初始化钉钉交互流水线（AI 卡片、命令路由、延迟多模态增强、Async ReAct Handoff、旁听漏斗、DWS 授权恢复） */
export async function setupDingTalkIngress(
  deps: DingTalkIngressDeps,
): Promise<DingTalkIngressContext> {
  const {
    db,
    configCenter,
    traceStore,
    feedbackStore,
    groupDirectory,
    whitelistStore,
    whitelist,
    runControl,
    metrics,
    sharedState,
    clusterEnabled,
    isLeader,
    redactionEnabled,
    harnessLogger: logger,
    gatewayLogger,
    cardLogger,
    tools,
    runtimes,
    memory,
    jobStore,
    getSchedulers,
    setActiveClient,
    resetTokenCache,
    getAccessToken,
  } = deps;

  let gateway: StreamGateway | undefined;
  let bystanderListener: DwsGroupMessageListener | undefined;
  let bystanderListenTimer: ReturnType<typeof setInterval> | undefined;
  let groupDirectoryInitialSyncTimer: ReturnType<typeof setTimeout> | undefined;
  let groupDirectorySyncTimer: ReturnType<typeof setInterval> | undefined;
  let groupDirectorySyncRunning = false;
  let bystanderPolicySubscribed = false;
  let streamConnected = false;

  const asyncReactEnabled = envEnabled(process.env.ASYNC_REACT_ENABLED, false);
  const asyncHandoffMs = asyncReactEnabled
    ? envSeconds(process.env.ASYNC_REACT_THRESHOLD_SECONDS, 25) * 1_000
    : 0;
  // 全局槽位满时把新问题转入持久化后台队列，而不是让所有会话一起变慢
  const backpressureToBackground = envEnabled(
    process.env.BACKPRESSURE_TO_BACKGROUND,
    true,
  );
  // 超长回答自动导出为完整 Markdown 文档附件，避免多条纯文本分片刷屏；投递失败仍自动回退文本分片
  const cardOverflowToDocument =
    envEnabled(process.env.ARTIFACT_DELIVERY_ENABLED, true) &&
    envEnabled(process.env.CARD_OVERFLOW_TO_DOCUMENT, true);

  const cardApiRef: { current: OpenApiCardApi } = {
    current: new OpenApiCardApi({
      clientId: configCenter.getDingTalkConfig().clientId,
      clientSecret: configCenter.getDingTalkConfig().clientSecret,
      getAccessToken,
      logger: cardLogger,
    }),
  };

  const createStreamer = (
    message: InboundMessage,
    options: { mention?: string; atAll?: boolean } = {},
  ): CardStreamer => {
    const dingtalk = configCenter.getDingTalkConfig();
    const layout = process.env.DINGTALK_CARD_LAYOUT?.trim();
    return new CardStreamer({
      api: cardApiRef.current,
      message,
      cardTemplateId: dingtalk.cardTemplateId,
      robotCode: dingtalk.robotCode,
      logger: cardLogger,
      layout:
        layout === 'v1' || layout === 'v2' || layout === 'ai' ? layout : 'ai',
      overflowMode: cardOverflowToDocument ? 'document' : 'text',
      ...(process.env.DINGTALK_CARD_CONTENT_KEY?.trim()
        ? { contentKey: process.env.DINGTALK_CARD_CONTENT_KEY.trim() }
        : {}),
      ...(process.env.DINGTALK_CARD_SHOW_THINKING?.trim()
        ? {
            showThinking:
              process.env.DINGTALK_CARD_SHOW_THINKING.trim() === 'true',
          }
        : {}),
      ...(options.mention ? { mention: options.mention } : {}),
      ...(options.atAll ? { atAll: true } : {}),
    });
  };

  memory.groupNotifyAll.deliver = async ({
    conversationId,
    text,
    requesterMessageId,
  }) => {
    const message: InboundMessage = {
      messageId: `group_notify_all_${randomUUID()}`,
      conversationId,
      conversationType: '2',
      senderStaffId: 'scheduler',
      senderNick: '全员通知',
      cardDeliverUserId: '',
      isAtBot: false,
      text: '',
      rawPayload: { source: 'group_notify_all' },
      timestamp: Date.now(),
    };
    const streamer = createStreamer(message, { atAll: true });
    await streamer.start();
    if (streamer.isAvailable) {
      for (const chunk of splitForDelivery(text)) {
        streamer.handle({ type: 'answer_delta', content: chunk });
      }
      await streamer.finish();
    }
    if (streamer.isAvailable) return { channel: 'card' };
    const original = requesterMessageId
      ? runControl.messageById(requesterMessageId)
      : null;
    const webhook = original?.rawPayload.sessionWebhook;
    if (typeof webhook !== 'string' || !webhook) {
      throw new Error('卡片创建失败，且原始消息没有可用的 sessionWebhook');
    }
    const result = await sendTextFallback({
      webhook,
      text,
      isAtAll: true,
      logger: cardLogger,
    });
    if (!result.ok) {
      throw new Error(result.error ?? '文本兜底发送失败');
    }
    return { channel: 'text' };
  };

  const emotionReplier = new EmotionReplier({
    api: new OpenApiRobotEmotionApi({
      clientId: configCenter.getDingTalkConfig().clientId,
      clientSecret: configCenter.getDingTalkConfig().clientSecret,
      getAccessToken,
      logger: cardLogger,
    }),
    enabled: envEnabled(process.env.DINGTALK_BOT_EMOTION_ENABLED, true),
    emotionName: process.env.DINGTALK_BOT_EMOTION_NAME?.trim() || 'Like',
    robotCode: () => configCenter.getDingTalkConfig().robotCode,
    logger: cardLogger,
  });

  const resolveEmployeeDisplayName = async (
    staffId: string | undefined,
  ): Promise<string | undefined> => {
    const trimmed = staffId?.trim() ?? '';
    if (
      !trimmed ||
      trimmed === 'scheduler' ||
      trimmed === 'admin-api' ||
      trimmed === 'job-runner'
    ) {
      return undefined;
    }
    const normalized = normalizeIdentityAlias(trimmed);
    if (normalized) {
      const found = await memory.personIdentityStore
        .findPersonByAlias(normalized.alias)
        .catch(() => null);
      const displayName = found?.displayName?.trim();
      if (displayName && !isNonEmployeeTraceLabel(displayName)) {
        return displayName;
      }
    }
    const wl = await whitelistStore.get(trimmed).catch(() => null);
    const wlName = wl?.name?.trim();
    if (wlName && !isNonEmployeeTraceLabel(wlName)) {
      return wlName;
    }
    const dwsRecord = await tools.identityService.getRecord(trimmed).catch(() => null);
    const dwsName = dwsRecord?.userName?.trim();
    if (dwsName && !isNonEmployeeTraceLabel(dwsName)) {
      return dwsName;
    }
    return undefined;
  };

  const recordTrace = async (
    collector: TraceCollector,
    message: InboundMessage,
    result: RunResult | null,
    proactive: boolean,
  ): Promise<void> => {
    if (!result) return;
    try {
      const record = collector.build({ message, result, proactive });
      const rawSource =
        typeof message.rawPayload?.source === 'string'
          ? message.rawPayload.source
          : undefined;
      if (isNonEmployeeTraceLabel(record.senderNick) || rawSource) {
        const creatorStaffId =
          typeof message.rawPayload?.createdBy === 'string' &&
          message.rawPayload.createdBy.trim()
            ? message.rawPayload.createdBy.trim()
            : record.senderStaffId;
        const employeeName =
          (typeof message.rawPayload?.creatorNick === 'string' &&
          message.rawPayload.creatorNick.trim()
            ? message.rawPayload.creatorNick.trim()
            : undefined) ?? (await resolveEmployeeDisplayName(creatorStaffId));
        record.senderNick = formatTraceSenderNick({
          senderNick: record.senderNick,
          ...(rawSource ? { source: rawSource } : {}),
          ...(employeeName ? { employeeName } : {}),
        });
      }
      await traceStore.append(
        redactionEnabled ? redactTraceRecord(record) : record,
      );
    } catch (error) {
      logger.warn(
        { messageId: message.messageId, error: errorText(error) },
        'failed to persist react trace',
      );
    }
  };

  const deliverFallbackText = async (
    message: InboundMessage,
    text: string,
    proactive = false,
    deliveryLease?: MessageDeliveryLease,
  ): Promise<boolean> => {
    if (deliveryLease && !(await deliveryLease.verify())) return false;
    const webhook = message.rawPayload.sessionWebhook;
    if (typeof webhook === 'string' && webhook) {
      return sendSessionWebhook(message, text, cardLogger, {
        mention: !proactive,
      });
    }
    if (message.conversationType === '1') {
      const staffId = (
        message.cardDeliverUserId ||
        message.senderStaffId ||
        ''
      ).trim();
      if (staffId && staffId !== 'scheduler' && staffId !== 'admin-api') {
        let delivered = true;
        for (const chunk of splitForDelivery(text)) {
          const result = await tools.adminTextSender.send([staffId], chunk);
          delivered = delivered && result.ok;
        }
        return delivered;
      }
    }
    return sendSessionWebhook(message, text, cardLogger, {
      mention: !proactive,
    });
  };

  const isDwsEventMessage = (message: InboundMessage): boolean =>
    message.rawPayload.source === 'dws_event';

  /**
   * DWS 个人事件只有 openDingTalkId；进旁听/激活/命令链路前先反查企业员工 staffId，
   * 避免后续把 openDingTalkId 当作 staffId 去查 dws_identities 或发私聊授权链接。
   */
  const normalizeDwsEventSender = async (
    message: InboundMessage,
  ): Promise<InboundMessage> => {
    if (!isDwsEventMessage(message)) return message;
    const existing = resolvedDwsEventStaffId(message);
    if (existing) {
      return {
        ...message,
        senderStaffId: existing,
        cardDeliverUserId: message.cardDeliverUserId || existing,
      };
    }
    const openId =
      (typeof message.rawPayload.senderOpenDingTalkId === 'string' &&
        message.rawPayload.senderOpenDingTalkId.trim()) ||
      message.senderStaffId.trim();
    if (!openId) return message;
    const resolved = await whitelist
      .resolveStaffId(openId, message.senderNick, 'openId')
      .catch(() => null);
    if (!resolved || !isStaffUserId(resolved)) return message;
    return {
      ...message,
      senderStaffId: resolved,
      cardDeliverUserId: message.cardDeliverUserId || resolved,
      rawPayload: {
        ...message.rawPayload,
        senderStaffId: resolved,
        senderOpenDingTalkId: openId,
      },
    };
  };

  const isScheduledSource = (message: InboundMessage): boolean =>
    [
      'scheduled_task',
      'agent_job',
      'group_notify_all',
      'background_task',
    ].includes(String(message.rawPayload.source ?? ''));

  const recordGroupActivationReply = async (
    message: InboundMessage,
    text: string,
    expectedGeneration?: number,
  ): Promise<void> => {
    if (message.conversationType !== '2' || expectedGeneration === undefined) return;
    try {
      const policy = await memory.policyProvider.getPolicy(
        message.conversationId,
      );
      if (
        !isActivationEnabled(policy) ||
        !policy.bystanderEnabled ||
        !policy.proactiveReplyEnabled ||
        isQaModeActive(policy, Date.now())
      ) {
        return;
      }
      if (
        isScheduledSource(message) &&
        policy.activationRefreshOnScheduled !== true
      ) {
        return;
      }
      const staffId =
        resolvedDwsEventStaffId(message) ??
        (await whitelist.resolveStaffId(
          message.senderStaffId,
          message.senderNick,
          isDwsEventMessage(message) ? 'openId' : 'staffId',
        ));
      await memory.activationRegistry.touch(
        message.conversationId,
        {
          source: 'reply',
          replySnippet: text,
          targetNick: message.senderNick,
          targetStaffId: staffId ?? undefined,
          expectedGeneration,
        },
        policy.activationTtlSeconds,
        policy.activationReplyWindowSeconds,
      );
    } catch (error) {
      logger.warn(
        { conversationId: message.conversationId, error: errorText(error) },
        'failed to refresh activation after group reply',
      );
    }
  };

  const captureGroupActivationGeneration = async (
    message: InboundMessage,
  ): Promise<number | undefined> => {
    if (message.conversationType !== '2') return undefined;
    try {
      return await memory.activationRegistry.captureGeneration(
        message.conversationId,
      );
    } catch (error) {
      logger.warn(
        { conversationId: message.conversationId, error: errorText(error) },
        'failed to capture activation generation; reply refresh skipped',
      );
      return undefined;
    }
  };

  const replyTo = async (
    message: InboundMessage,
    text: string,
    proactive = false,
    options: { recordActivation?: boolean; deliveryLease?: MessageDeliveryLease } = {},
  ): Promise<boolean> => {
    if (options.deliveryLease && !(await options.deliveryLease.verify())) return false;
    const activationGeneration =
      options.recordActivation === false
        ? undefined
        : await captureGroupActivationGeneration(message);
    const webhook = message.rawPayload.sessionWebhook;
    if (typeof webhook === 'string' && webhook) {
      const delivered = await sendSessionWebhook(message, text, cardLogger, {
        mention: !proactive,
      });
      if (delivered && options.recordActivation !== false) {
        await recordGroupActivationReply(message, text, activationGeneration);
      }
      if (delivered) await options.deliveryLease?.markDelivered();
      return delivered;
    }
    const streamer = createStreamer(message, {
      mention: replyMention(message, proactive),
    });
    await streamer.start();
    streamer.handle({ type: 'answer_delta', content: text });
    await streamer.finish();
    const delivered = streamer.isAvailable
      ? true
      : await deliverFallbackText(message, text, proactive, options.deliveryLease);
    if (delivered && options.recordActivation !== false) {
      await recordGroupActivationReply(message, text, activationGeneration);
    }
    if (delivered) await options.deliveryLease?.markDelivered();
    return delivered;
  };

  const notifyDwsWriteTask = async (
    message: InboundMessage,
    text: string,
  ): Promise<void> => {
    try {
      await replyTo(message, text);
    } catch (error) {
      logger.warn(
        { conversationId: message.conversationId, error: errorText(error) },
        'dws write task reply failed, fallback to direct message',
      );
      const result = await tools.adminTextSender.send([message.senderStaffId], text);
      if (!result.ok) {
        throw new Error(result.failed[0]?.error ?? '单聊消息发送失败');
      }
    }
  };

  const resolveCommandPersonKey = async (
    message: InboundMessage,
  ): Promise<string> => {
    try {
      return (await memory.personIdentity.resolve(message)).personKey;
    } catch (error) {
      logger.warn(
        {
          conversationId: message.conversationId,
          senderStaffId: message.senderStaffId,
          error: errorText(error),
        },
        'command identity resolution failed, using isolated fallback',
      );
      return defaultPersonKeyFor(message);
    }
  };

  const executeDwsWriteTask = async (task: DwsWriteTask): Promise<void> => {
    const registry = tools.toolRegistry;
    if (!tools.executionPolicy.allows(task.toolName)) {
      throw new Error(`工具 ${task.toolName} 已被执行策略禁用`);
    }
    const requester = task.message;
    const personKey = await resolveCommandPersonKey(requester);
    const ctx: ExecutionContext = {
      conversationId: requester.conversationId,
      messageId: requester.messageId,
      senderStaffId: requester.senderStaffId,
      senderNick: requester.senderNick,
      conversationType: requester.conversationType,
      personKey,
      deadlineAt: Date.now() + 120_000,
      now: Date.now,
      notify: async (text) => {
        await notifyDwsWriteTask(requester, text);
      },
    };
    const gate = await registry.dwsAuthorizationGate(ctx, true);
    if (gate) throw new Error(gate.userText);
    if (requiresExplicitDwsConfirmation(task)) {
      const action = await tools.pendingActions.put({
        conversationId: task.conversationId,
        toolName: task.toolName,
        args: task.args,
        risk: task.risk,
        requestedBy: {
          staffId: requester.senderStaffId,
          ...(requester.senderNick ? { nick: requester.senderNick } : {}),
          ...(requester.messageId ? { messageId: requester.messageId } : {}),
          ...(requester.conversationType
            ? { conversationType: requester.conversationType }
            : {}),
          ...(personKey ? { personKey } : {}),
        },
      });
      await notifyDwsWriteTask(
        requester,
        `${formatApprovalPrompt(action, tools.pendingActions.ttlSeconds)}\n\n这是授权前你发起的写操作，确认后才会执行。`,
      );
      return;
    }
    const tool = (await registry.assembleTools(ctx)).find(
      (item) => item.name === task.toolName,
    );
    if (!tool) throw new Error(`工具 ${task.toolName} 当前不可用`);
    const output = await runWithTimeout(
      tool.executeStructured
        ? tool.executeStructured(task.args, ctx).then((result) =>
            typeof result === 'string' ? result : result.text,
          )
        : tool.execute(task.args, ctx),
      120_000,
      task.toolName,
    );
    const clipped =
      output.length > 2_000 ? `${output.slice(0, 2_000)}…` : output;
    await notifyDwsWriteTask(
      requester,
      `已按本人授权自动执行 \`${task.toolName}\`：\n${clipped}`,
    );
  };

  const dwsWriteTasksService = new DwsWriteTaskService({
    store: new DrizzleDwsWriteTaskStore(db),
    identity: tools.identityService,
    resume: (task) => executeDwsWriteTask(task),
    notify: notifyDwsWriteTask,
    logger,
  });
  await dwsWriteTasksService.start();

  const silentInvestigationConfig = resolveSilentInvestigationConfig(process.env);
  const silentInvestigation = new SilentInvestigationService({
    config: silentInvestigationConfig,
    cooldown: new CooldownLimiter(),
    investigate: ({ message, query, signal, maxWallTimeMs }) =>
      memory.harness.investigate(message, {
        query,
        maxWallTimeMs,
        ...(signal ? { signal } : {}),
      }),
    surface: (message, text) =>
      surfaceSilentInvestigation(message, text, cardLogger, createStreamer),
    auditStore: new DrizzleSilentInvestigationStore(db),
    logger,
    onSurfaced: (message) => memory.cooldown.markReplied(message.conversationId),
  });
  logger.info({ ...silentInvestigationConfig }, 'silent investigation configured');

  const makeEmit = (
    collector: TraceCollector,
    streamer: CardStreamer,
  ): ((event: AgentStreamEvent) => void) => {
    return (event) => {
      collector.handle(event);
      streamer.handle(event);
      recordStreamEventMetrics(metrics, event);
    };
  };

  const pendingNoticeMessage = (
    entry: { conversationId: string; messageId?: string },
    staffId?: string,
  ): InboundMessage | null => {
    const byId = entry.messageId ? runControl.messageById(entry.messageId) : null;
    if (byId) {
      return staffId && byId.senderStaffId !== staffId ? null : byId;
    }
    const last = runControl.lastMessage(entry.conversationId);
    if (!last) return null;
    return staffId && last.senderStaffId !== staffId ? null : last;
  };

  const commandRouter = new CommandRouter({
    isAdmin: (staffId) => configCenter.isAdmin(staffId),
    stopRun: (conversationId) => {
      const stopped = runControl.stop(conversationId);
      void memory.activationRegistry.close(conversationId).catch((error) => {
        logger.warn(
          { conversationId, error: errorText(error) },
          'failed to close group activation on stop',
        );
      });
      return stopped;
    },
    steerRun: (conversationId, instruction) =>
      runControl.pushSteering(conversationId, instruction)
        ? '已收到实时引导指令，将在下一轮思考前注入执行上下文。'
        : '当前没有正在进行的回答，或引导指令为空；请直接发送新问题。',
    retryLast: async (conversationId) => {
      const last = runControl.lastMessage(conversationId);
      if (!last) return 'none';
      void handleIncoming(last, { bypassDeliveryArbiter: true });
      return 'started';
    },
    resetConversation: async (message) => {
      const conversation = await memory.repository.ensureConversation({
        conversationKey: conversationKeyFor(message),
        conversationType: message.conversationType,
        title: conversationTitleFor(message),
        metadata: {
          conversationId: message.conversationId,
          senderStaffId: message.senderStaffId,
        },
      });
      await memory.repository.clearMessages(conversation.id);
      if (message.conversationType === '2') {
        await memory.activationRegistry.close(message.conversationId).catch((error) => {
          logger.warn(
            { conversationId: message.conversationId, error: errorText(error) },
            'failed to close group activation on reset',
          );
        });
      }
    },
    status: () => {
      const llm = configCenter.getLLMConfig();
      const limit = runControl.concurrencyLimit();
      const gates = sharedLlmGateStats();
      const llmActive = gates.reduce((sum, gate) => sum + gate.active, 0);
      const llmWaiting = gates.reduce((sum, gate) => sum + gate.waiting, 0);
      return [
        `模型：${llm.provider} / ${llm.model}`,
        `进行中的回答：${runControl.activeCount()}${limit > 0 ? ` / 上限 ${limit}` : '（未限流）'}`,
        `排队中的问题：${runControl.pendingCount()}（等待全局槽位 ${runControl.slotWaiterCount()}）`,
        `LLM 在途请求：${llmActive}${llmWaiting > 0 ? `，排队 ${llmWaiting}` : ''}`,
        `Stream：${streamConnected ? '已连接' : '未连接'}`,
        `运行时长：${Math.floor(process.uptime() / 60)} 分钟`,
      ].join('\n');
    },
    lastTrace: async (conversationId) => {
      const page = await traceStore.query({
        page: 1,
        pageSize: 1,
        conversationId,
      });
      const latest = page.items[0];
      if (!latest) return '本会话暂无执行轨迹。';
      const at = formatShanghaiDateTime(Date.parse(latest.createdAt));
      return [
        `最近一次执行：${at}`,
        `问题：${latest.question.slice(0, 120)}`,
        `步骤：${latest.stepCount} · tokens：${latest.totalTokens} · 耗时：${(latest.durationMs / 1000).toFixed(1)}s`,
        `答案摘要：${latest.answer.slice(0, 200)}`,
      ].join('\n');
    },
    dwsStatus: async (message) => {
      if (isUnresolvedDwsEventSender(message)) {
        return '当前非 @ 群消息未能解析到你的企业员工 ID，暂时无法查询个人 DWS 授权状态。请在群里 @ 我或私聊发送「授权状态」。';
      }
      const status = await tools.identityService.status(message.senderStaffId, {
        force: true,
      });
      const label =
        status.state === 'authenticated'
          ? '已授权'
          : status.state === 'expired'
            ? '已过期，需要重新授权'
            : status.state === 'unbound'
              ? status.record
                ? status.record.consentVersion === DWS_CONSENT_VERSION
                  ? '已同意，尚未完成设备授权'
                  : '授权范围已更新，需要重新同意'
                : '尚未同意授权'
              : '不可用';
      const record = status.record;
      return [
        `本人 DWS 授权：${label}`,
        ...(record?.userName
          ? [
              `账号：${record.userName}${record.corpName ? ` @ ${record.corpName}` : ''}`,
            ]
          : []),
        ...(record?.profile ? [`profile：${record.profile}`] : []),
        ...(record
          ? [
              `授权范围：${
                record.writeEnabled
                  ? '只读 + 自动写操作'
                  : record.writeOptOut
                    ? '仅只读（已手动关闭自动写）'
                    : '仅只读（下次写请求会自动升级）'
              }`,
            ]
          : []),
        ...(status.token?.expiresAt
          ? [`访问令牌到期：${status.token.expiresAt}`]
          : []),
        ...(status.token?.refreshExpiresAt
          ? [`刷新令牌到期：${status.token.refreshExpiresAt}`]
          : []),
        ...(status.message ? [`说明：${status.message}`] : []),
        ...(status.state !== 'authenticated'
          ? ['发送「授权范围」查看授权说明，同意后发送「授权」完成设备码授权。']
          : []),
      ].join('\n');
    },
    dwsLogin: async (message) => {
      const current = await tools.identityService.status(message.senderStaffId, {
        force: true,
      });
      if (current.state === 'authenticated') {
        return `本人 DWS 授权当前有效${
          current.record?.userName ? `（${current.record.userName}）` : ''
        }，无需重新登录。如需切换到其他账号或撤销授权，先发送「退出授权」或「撤销授权」。`;
      }
      let ticket;
      try {
        ticket = await tools.identityService.startLogin(message.senderStaffId);
      } catch (error) {
        if (error instanceof DwsIdentityError && error.code === 'consent-required') {
          return '请先发送「授权范围」查看授权说明，再发送「同意授权」表示同意。';
        }
        const reason = error instanceof Error ? error.message : String(error);
        return `发起本人 DWS 授权失败：${reason}`;
      }
      tools.identityService.markPending(
        message.senderStaffId,
        message.conversationId,
        { resume: false, messageId: message.messageId },
      );
      return [
        '已发起本人 DWS 设备授权，请在钉钉中打开以下链接完成授权（15 分钟内有效）：',
        ticket.verifyUrl,
        `授权码：${ticket.userCode}`,
        '请务必使用你本人的钉钉账号完成授权，授权完成后我会在这里通知你。',
      ].join('\n');
    },
    dwsConsent: async (message, args) => {
      const action = args[0]?.toLowerCase();
      if (!action || action === 'show') {
        return formatDwsConsentText(
          await tools.identityService.getRecord(message.senderStaffId),
        );
      }
      if (action === 'agree') {
        const record = await tools.identityService.recordConsent(
          message.senderStaffId,
        );
        return [
          '已记录你对 DWS 授权范围的同意（日程、待办、审批、通讯录、文档 / 知识库）。',
          '下一步请在单聊发送「授权」完成设备码授权。',
          record.writeEnabled
            ? '授权完成后普通写操作会直接执行，高危操作仍需回复「确认」。'
            : '授权完成后，你提出创建或修改日程、待办、审批时，我会自动获得写权限并直接执行；只想只读可随时发送「改回只读」。',
        ]
          .filter(Boolean)
          .join('\n');
      }
      if (action === 'write' || action === 'read') {
        try {
          await tools.identityService.setWriteEnabled(
            message.senderStaffId,
            action === 'write',
          );
        } catch (error) {
          if (
            error instanceof DwsIdentityError &&
            error.code === 'consent-required'
          ) {
            return '请先发送「同意授权」同意只读授权范围。';
          }
          throw error;
        }
        if (action === 'write') {
          return '已允许写操作：日程、待办、审批等普通写操作会直接执行；取消日程、覆盖文档等高危操作仍需回复「确认」。发送「改回只读」可改回只读。';
        }
        await dwsWriteTasksService.cancelForStaff(
          message.senderStaffId,
          '用户已改回只读',
          '已改回只读，等待授权后自动执行的写操作已取消。',
        );
        return '已改回只读：后续写操作不会自动执行，需要时发送「允许写操作」重新允许。';
      }
      if (action === 'revoke') {
        await dwsWriteTasksService.cancelForStaff(
          message.senderStaffId,
          '用户已撤销 DWS 授权',
          '已撤销 DWS 授权，等待中的写操作已取消。',
        );
        await tools.identityService.revokeConsent(message.senderStaffId);
        return '已撤销 DWS 授权同意，并清除本机绑定的加密凭据目录。如需再次使用，请重新发送「同意授权」并发送「授权」。';
      }
      return '可用口令：发送「授权范围」、「同意授权」、「允许写操作」、「改回只读」、「撤销授权」';
    },
    dwsLogout: async (message) => {
      await dwsWriteTasksService.cancelForStaff(
        message.senderStaffId,
        '用户已退出 DWS 登录',
        '已退出 DWS 登录，等待授权后自动执行的写操作已取消。',
      );
      const cleared = await tools.identityService.logout(message.senderStaffId);
      return cleared
        ? '已清除你本机的 DWS 登录态，授权同意记录仍保留。如需重新授权，发送「重新授权」；如需彻底撤销同意，发送「撤销授权」。'
        : '当前没有可清除的 DWS 登录态。如需撤销同意记录，发送「撤销授权」。';
    },
    dwsSystemStatus: async () => {
      const status = await tools.authManager.status({ force: true });
      const label =
        status.state === 'authenticated'
          ? '已授权'
          : status.state === 'expired'
            ? '已过期，需要重新授权'
            : '不可用';
      return [
        `系统级 DWS 授权（仅用于旁听等基础设施）：${label}`,
        ...(status.userName
          ? [
              `账号：${status.userName}${status.corpName ? ` @ ${status.corpName}` : ''}`,
            ]
          : []),
        ...(status.expiresAt ? [`访问令牌到期：${status.expiresAt}`] : []),
        ...(status.refreshExpiresAt
          ? [`刷新令牌到期：${status.refreshExpiresAt}`]
          : []),
        ...(status.message ? [`说明：${status.message}`] : []),
      ].join('\n');
    },
    dwsSystemLogin: async (message) => {
      const current = await tools.authManager.status({ force: true });
      if (current.state === 'authenticated') {
        return '系统级 DWS 授权当前有效，无需重新登录。员工个人业务请让他们自行发送「授权」。';
      }
      let ticket = tools.authManager.activeLogin();
      if (!ticket) {
        try {
          ticket = await tools.authManager.startLogin({
            startedBy: message.senderStaffId,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return `发起系统级 DWS 授权失败：${reason}`;
        }
      }
      tools.authManager.markPending(message.conversationId, {
        resume: false,
        messageId: message.messageId,
      });
      return [
        '已发起系统级 DWS 设备授权（仅用于旁听等基础设施），请在钉钉中打开以下链接完成授权（15 分钟内有效）：',
        ticket.verifyUrl,
        `授权码：${ticket.userCode}`,
        '授权完成后我会在这里通知你。',
      ].join('\n');
    },
    setMuted: async (conversationId, muted) => {
      const defaultActivation =
        configCenter.getBystanderConfig?.().activationEnabled ?? true;
      await configCenter.updateGroupPolicy(conversationId, {
        bystanderEnabled: !muted,
        proactiveReplyEnabled: !muted,
        activationEnabled: muted ? false : defaultActivation,
      });
    },
    recordFeedback: async (input) => {
      await feedbackStore.append({
        conversationId: input.conversationId,
        messageId: input.messageId,
        senderStaffId: input.staffId,
        senderNick: input.nick,
        content: input.text,
      });
      metrics.inc('agent_feedback_total');
    },
    confirmAction: async (message, actionId) => {
      const query = actionId
        ? { actionIdPrefix: actionId }
        : { staffId: message.senderStaffId };
      const action = tools.pendingActions.peek(message.conversationId, query);
      if (!action) {
        return actionId
          ? `未找到编号以 \`${actionId}\` 开头的待确认操作，可能已过期或已被处理。`
          : '没有待确认的操作，可能已过期或已被处理。';
      }
      const isRequester = action.requestedBy.staffId === message.senderStaffId;
      if (!isRequester && !configCenter.isAdmin(message.senderStaffId)) {
        return '只有发起人或管理员可以确认该操作。';
      }
      const claimed = await tools.pendingActions.claimForExecution(
        message.conversationId,
        { actionIdPrefix: action.id },
        `confirm:${process.pid}`,
      );
      if (!claimed) {
        return '该操作已被处理、正在执行或已过期，请勿重复确认。';
      }
      if (!tools.executionPolicy.allows(action.toolName)) {
        metrics.inc('agent_tool_confirmations_total', { result: 'blocked' });
        await tools.pendingActions.settle(
          action.id,
          'cancelled',
          `工具 ${action.toolName} 已被执行策略禁用`,
        );
        return `工具 \`${action.toolName}\` 已被执行策略禁用，操作已取消。`;
      }
      const base = buildConfirmedActionContext({ action, fallback: message });
      const personKey =
        action.requestedBy.personKey ??
        (await resolveCommandPersonKey(base.requesterMessage));
      const ctx: ExecutionContext = {
        ...base.context,
        personKey,
        notify: async (text) => {
          await replyTo(message, text);
        },
      };
      if (!isRequester) {
        logger.info(
          {
            conversationId: action.conversationId,
            toolName: action.toolName,
            requester: action.requestedBy.staffId,
            confirmer: message.senderStaffId,
          },
          'admin confirmed tool action on behalf of requester',
        );
      }
      const tool = (await tools.toolRegistry.assembleTools(ctx)).find(
        (item) => item.name === action.toolName,
      );
      if (!tool) {
        metrics.inc('agent_tool_confirmations_total', { result: 'unavailable' });
        await tools.pendingActions.settle(
          action.id,
          'cancelled',
          `工具 ${action.toolName} 当前不可用`,
        );
        return `工具 \`${action.toolName}\` 当前不可用，操作已取消。`;
      }
      const ledgerKey = `confirm:${action.id}`;
      try {
        const begin = await tools.writeLedger.begin(ledgerKey, {
          actionId: action.id,
          toolName: action.toolName,
          argsHash: hashToolArgs(action.args),
        });
        if (begin.outcome === 'replay') {
          return `该操作此前已执行成功，未重复执行。台账记录：\n${begin.result}`;
        }
        if (begin.outcome === 'blocked') {
          return begin.reason;
        }
      } catch (error) {
        return `写执行台账不可用，已阻止执行 \`${action.toolName}\`：${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      try {
        const output = await runWithTimeout(
          tool.executeStructured
            ? tool.executeStructured(action.args, ctx).then((result) =>
                typeof result === 'string' ? result : result.text,
              )
            : tool.execute(action.args, ctx),
          120_000,
          action.toolName,
        );
        metrics.inc('agent_tool_confirmations_total', { result: 'executed' });
        const clipped =
          output.length > 2_000 ? `${output.slice(0, 2_000)}…` : output;
        const settled = await tools.pendingActions.settle(
          action.id,
          'succeeded',
          clipped,
        );
        if (!settled) {
          metrics.inc('agent_pending_action_settle_failures_total');
        }
        await tools.writeLedger.settle(ledgerKey, 'succeeded', clipped);
        return `已执行 \`${action.toolName}\`：\n${clipped}`;
      } catch (error) {
        metrics.inc('agent_tool_confirmations_total', { result: 'failed' });
        const detail =
          error instanceof Error ? error.message : String(error);
        const settled = await tools.pendingActions.settle(
          action.id,
          'failed',
          detail,
        );
        if (!settled) {
          metrics.inc('agent_pending_action_settle_failures_total');
        }
        await tools.writeLedger.settle(ledgerKey, 'failed', detail);
        return `执行 \`${action.toolName}\` 失败：${detail}`;
      }
    },
    cancelAction: async (conversationId, staffId, actionId) => {
      const isAdmin = Boolean(staffId && configCenter.isAdmin(staffId));
      const query = actionId
        ? { actionIdPrefix: actionId }
        : staffId && !isAdmin
          ? { staffId }
          : undefined;
      const cancelled = await tools.pendingActions.cancel(conversationId, query);
      const cancelledWrite = actionId
        ? false
        : isAdmin
          ? await dwsWriteTasksService.cancelByConversation(conversationId)
          : staffId
            ? await dwsWriteTasksService.cancelByConversationForStaff(
                conversationId,
                staffId,
              )
            : false;
      metrics.inc('agent_tool_confirmations_total', {
        result: cancelled || cancelledWrite ? 'cancelled' : 'none',
      });
      return cancelled || cancelledWrite
        ? '已取消待确认或待授权后自动执行的操作。'
        : '没有待确认的操作。';
    },
    remind: (message, args) =>
      tools.personalAssistant.handleRemindCommand(message, args),
    reports: (message, args) =>
      tools.personalAssistant.handleReportCommand(message, args),
    submitJob: async (message, prompt) => {
      const testcaseWorkspace = await snapshotTestcaseWorkspace(message);
      const job = await jobStore.enqueue({
        conversationId: message.conversationId,
        conversationType: message.conversationType,
        messageId: `job_${randomUUID()}`,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        kind: 'task',
        prompt,
        metadata: {
          source: 'command',
          requestedAt: Date.now(),
          ...(testcaseWorkspace
            ? {
                workspaceId: testcaseWorkspace.workspaceId,
                baseRevision: testcaseWorkspace.baseRevision,
                workspaceAutoSnapshotted: true,
              }
            : {}),
        },
      });
      metrics.inc('agent_jobs_total', { kind: 'task', status: 'queued' });
      logger.info(
        { jobId: job.id, conversationId: job.conversationId },
        'agent job enqueued',
      );
      return [
        `已提交后台任务 ${job.id.slice(0, 8)}，完成后会通过机器人单聊通知你。`,
        '查看进度：`/jobs`；查看详情：`/job-status <id>`；取消：`/job-cancel <id>`。',
      ].join('\n');
    },
    submitWorker: async (message, worker, prompt) => {
      if (!isWorkerName(worker)) {
        return '未知 Worker，可选：research、ops、report。';
      }
      const profile = runtimes.workerRegistry.get(worker);
      const testcaseWorkspace = await snapshotTestcaseWorkspace(message);
      const job = await jobStore.enqueue({
        conversationId: message.conversationId,
        conversationType: message.conversationType,
        messageId: `job_${randomUUID()}`,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        kind: 'worker',
        prompt,
        metadata: {
          source: 'command',
          worker,
          requestedAt: Date.now(),
          ...(testcaseWorkspace
            ? {
                workspaceId: testcaseWorkspace.workspaceId,
                baseRevision: testcaseWorkspace.baseRevision,
                workspaceAutoSnapshotted: true,
              }
            : {}),
        },
      });
      metrics.inc('agent_jobs_total', {
        kind: 'worker',
        status: 'queued',
        worker,
      });
      logger.info(
        { jobId: job.id, conversationId: job.conversationId, worker },
        'worker job enqueued',
      );
      return [
        `已提交 ${profile.title} 任务 ${job.id.slice(0, 8)}，完成后会通过机器人单聊通知你。`,
        `执行范围：${profile.description}。查看进度：\`/jobs\`；详情：\`/job-status <id>\`；取消：\`/job-cancel <id>\`。`,
      ].join('\n');
    },
    tasks: (message, args) => getSchedulers().taskService.handleCommand(message, args),
    group: async (message, args) => {
      const personKey = await resolveCommandPersonKey(message);
      if (args[0]?.toLowerCase() === 'report') {
        return memory.groupReport.handleCommand(message, args.slice(1));
      }
      return memory.groupWorkspace.handleCommand(message, args, personKey);
    },
    pref: async (message, args) =>
      memory.personSettings.handlePreferenceCommand(
        message,
        args,
        await resolveCommandPersonKey(message),
      ),
    privacy: async (message, args) =>
      memory.personSettings.handleConsentCommand(
        message,
        args,
        await resolveCommandPersonKey(message),
      ),
    memory: async (message, args) =>
      memory.personalMemory.handleCommand(
        message,
        args,
        await resolveCommandPersonKey(message),
      ),
    listJobs: async (message) =>
      formatJobList(
        await jobStore.list({
          conversationId: message.conversationId,
          limit: 10,
        }),
      ),
    jobStatus: async (message, id) => {
      const resolved = await getSchedulers().resolveJobForMessage(message, id);
      if ('error' in resolved) return resolved.error;
      return formatJob(resolved.job);
    },
    cancelJob: async (message, id) => {
      const resolved = await getSchedulers().resolveJobForMessage(message, id);
      if ('error' in resolved) return resolved.error;
      const { job } = resolved;
      if (
        job.senderStaffId !== message.senderStaffId &&
        !configCenter.isAdmin(message.senderStaffId)
      ) {
        return '只有任务发起人或管理员可以取消该任务。';
      }
      if (
        job.status === 'succeeded' ||
        job.status === 'failed' ||
        job.status === 'cancelled'
      ) {
        return `任务 ${job.id.slice(0, 8)} 已${formatJobStatus(job.status)}，无需取消。`;
      }
      const cancelled = await jobStore.cancel(job.id);
      if (!cancelled) return '任务状态已变化，请发送 /jobs 重新查看。';
      await jobStore.deleteCheckpoint?.(job.id).catch(() => undefined);
      metrics.inc('agent_jobs_total', {
        kind: cancelled.kind,
        status: 'cancelled',
      });
      logger.info({ jobId: job.id }, 'agent job cancelled');
      try {
        await getSchedulers().taskService.completeForJob(
          cancelled,
          'failed',
          '后台任务已取消',
        );
      } catch (error) {
        logger.warn(
          { jobId: job.id, error: errorText(error) },
          'failed to sync cancelled task thread',
        );
      }
      return `已取消后台任务 ${job.id.slice(0, 8)}。`;
    },
    resumeJob: async (message, id, note) => {
      const resolved = await getSchedulers().resolveJobForMessage(message, id);
      if ('error' in resolved) return resolved.error;
      const { job } = resolved;
      if (
        job.senderStaffId !== message.senderStaffId &&
        !configCenter.isAdmin(message.senderStaffId)
      ) {
        return '只有任务发起人或管理员可以恢复该任务。';
      }
      if (job.status !== 'paused') {
        return `任务 ${job.id.slice(0, 8)} 当前为「${formatJobStatus(job.status)}」，只有已暂停的任务可以恢复。`;
      }
      const trimmedNote = note?.trim().slice(0, 500) || undefined;
      const prompt = trimmedNote
        ? `${job.prompt}\n\n恢复时补充要求：${trimmedNote}`
        : undefined;
      const resumed = await jobStore.resume(
        job.id,
        prompt
          ? { prompt, ...(trimmedNote ? { resumeGuidance: trimmedNote } : {}) }
          : {},
      );
      if (!resumed) return '任务状态已变化，请发送 /jobs 重新查看。';
      metrics.inc('agent_jobs_total', { kind: resumed.kind, status: 'queued' });
      logger.info(
        { jobId: job.id, withNote: Boolean(trimmedNote) },
        'agent job resumed',
      );
      return [
        `已恢复后台任务 ${resumed.id.slice(0, 8)}，将重新排队执行。`,
        trimmedNote ? `已追加补充要求：${trimmedNote.slice(0, 200)}` : '',
        '查看进度：`/jobs`；再次取消：`/job-cancel <id>`。',
      ]
        .filter(Boolean)
        .join('\n');
    },
    reply: (message, text) =>
      replyTo(message, text, false, { recordActivation: false }),
  });

  function refreshLoadMetrics(): void {
    metrics.set('agent_active_runs', runControl.activeCount());
    metrics.set('agent_pending_runs', runControl.pendingCount());
    metrics.set('agent_slot_waiters', runControl.slotWaiterCount());
    const gates = sharedLlmGateStats();
    metrics.set(
      'agent_llm_inflight_requests',
      gates.reduce((sum, gate) => sum + gate.active, 0),
    );
    metrics.set(
      'agent_llm_queued_requests',
      gates.reduce((sum, gate) => sum + gate.waiting, 0),
    );
  }

  function markQueued(streamer: CardStreamer, run: BeginRunResult): void {
    if (run.queuedAhead > 0) {
      streamer.handle({
        type: 'status',
        message: `前方还有 ${run.queuedAhead} 条消息正在处理，已加入队列按顺序回复；发送 /stop 可取消排队。`,
      });
      return;
    }
    if (run.waitForSlot) {
      streamer.handle({
        type: 'status',
        message: `当前并发已满（同时最多 ${runControl.concurrencyLimit()} 个回答），正在等待空闲槽位；发送 /stop 可取消排队。`,
      });
    }
  }

  const backpressureDeps: ConcurrencyBackpressureDeps = {
    jobStore,
    concurrencyLimit: () => runControl.concurrencyLimit(),
    activeRuns: () => runControl.activeCount(),
    metrics,
    logger,
  };

  async function snapshotTestcaseWorkspace(
    message: InboundMessage,
  ): Promise<TestcaseWorkspaceSnapshot | null> {
    try {
      return await tools.testcaseWorkspaces.snapshot({
        senderStaffId: message.senderStaffId,
        conversationId: message.conversationId,
        conversationType: message.conversationType,
        isAdmin: configCenter.isAdmin(message.senderStaffId),
      });
    } catch (error) {
      logger.warn(
        { messageId: message.messageId, error: errorText(error) },
        'failed to snapshot testcase workspace, continuing without it',
      );
      return null;
    }
  }

  async function enrichMessageInTurn(
    message: InboundMessage,
    signal: AbortSignal,
  ): Promise<InboundMessage> {
    const hasAttachments = Boolean(
      message.attachments && message.attachments.length > 0,
    );
    const hasDocumentReferences = Boolean(message.documentReferences?.length);
    if (!hasAttachments && !message.quotedMessage && !hasDocumentReferences) {
      return message;
    }
    try {
      const enriched = await enrichInboundMessage(message, {
        store: tools.attachmentStore,
        ...(tools.visionDescriber ? { vision: tools.visionDescriber } : {}),
        ...(tools.audioTranscriber ? { audio: tools.audioTranscriber } : {}),
        ...(tools.videoAnalyzer ? { video: tools.videoAnalyzer } : {}),
        resolveQuotedMessage: async (quotedMsgId, conversationId) => {
          const fromControl = runControl.messageById(quotedMsgId);
          if (fromControl && fromControl.text.trim()) {
            return {
              messageId: fromControl.messageId,
              senderStaffId: fromControl.senderStaffId,
              senderNick: fromControl.senderNick,
              text: fromControl.text,
            };
          }
          const fromBuffer = memory.transcriptBuffer
            .recent(conversationId)
            .find((entry) => entry.messageId === quotedMsgId);
          if (fromBuffer && fromBuffer.text.trim()) {
            return {
              messageId: fromBuffer.messageId,
              senderStaffId: fromBuffer.senderStaffId,
              senderNick: fromBuffer.senderNick,
              text: fromBuffer.text,
            };
          }
          return null;
        },
        logger,
        signal,
        onDocument: (info) =>
          metrics.inc('agent_document_extract_total', {
            format:
              info.format ??
              (extname(info.fileName).slice(1).toLowerCase() || 'unknown'),
            result: info.ok ? 'ok' : (info.reason ?? 'failed'),
          }),
        onAudio: (info) =>
          metrics.inc('agent_audio_transcribe_total', {
            source: info.source,
            result: info.ok ? 'ok' : 'failed',
          }),
      });
      if (enriched.attachments.length > 0) {
        metrics.inc(
          'agent_attachments_total',
          undefined,
          enriched.attachments.length,
        );
      }
      if (enriched.failed.length > 0) {
        metrics.inc(
          'agent_attachment_failures_total',
          undefined,
          enriched.failed.length,
        );
      }
      return enriched.message;
    } catch (error) {
      if (signal.aborted) throw error;
      logger.warn(
        { messageId: message.messageId, error: errorText(error) },
        'attachment enrichment failed, continue with raw message',
      );
      return message;
    }
  }

  async function tryDeliverOverflowDocument(
    message: InboundMessage,
    fullAnswer: string,
    deliveryLease?: MessageDeliveryLease,
  ): Promise<boolean> {
    if (!cardOverflowToDocument || !fullAnswer.trim()) return false;
    try {
      const generated = await generateWorkspaceArtifact(
        tools.toolRegistry.workspace.hostDir,
        {
          format: 'md',
          fileName: `完整回答_${message.messageId.replace(/[^\w-]/gu, '').slice(0, 12) || 'report'}.md`,
          content: fullAnswer,
        },
      );
      if (deliveryLease && !(await deliveryLease.verify())) return false;
      const sent = await tools.mediaSender.send({
        conversationId: message.conversationId,
        conversationType: message.conversationType,
        senderStaffId: message.senderStaffId,
        filePath: generated.absolutePath,
        fileName: generated.fileName,
      });
      if (!sent.ok) {
        metrics.inc('agent_card_overflow_document_total', { result: 'failed' });
        logger.warn(
          { messageId: message.messageId, error: sent.error },
          'overflow document delivery failed, falling back to text chunks',
        );
        return false;
      }
      metrics.inc('agent_card_overflow_document_total', { result: 'ok' });
      return true;
    } catch (error) {
      metrics.inc('agent_card_overflow_document_total', { result: 'error' });
      logger.warn(
        { messageId: message.messageId, error: errorText(error) },
        'overflow document generation failed, falling back to text chunks',
      );
      return false;
    }
  }

  async function acquireMessageDelivery(
    message: InboundMessage,
    source: 'stream' | 'dws',
  ): Promise<
    | { kind: 'not_required' }
    | { kind: 'acquired'; lease: MessageDeliveryLease }
    | { kind: 'suppressed' }
    | { kind: 'unavailable' }
  > {
    if (message.conversationType !== '2') return { kind: 'not_required' };
    const result = await memory.deliveryArbiter.acquire(message.messageId, source, {
      waitMs: source === 'stream' ? 30_000 : 0,
    });
    if (result.kind === 'acquired') return { kind: 'acquired', lease: result.lease };
    if (result.kind === 'delivered' || result.kind === 'busy') {
      return { kind: 'suppressed' };
    }
    return { kind: 'unavailable' };
  }

  async function runTurn(
    message: InboundMessage,
    run: BeginRunResult,
    proactive = false,
    startedStreamer?: CardStreamer,
    deliveryLease?: MessageDeliveryLease,
  ): Promise<void> {
    const activationGeneration = await captureGroupActivationGeneration(message);
    const mention = replyMention(message, proactive);
    const streamer = startedStreamer ?? createStreamer(message, { mention });
    const collector = new TraceCollector();
    const emit = makeEmit(collector, streamer);
    let deliveredReplyText = '';
    let notifiedReplyText = '';
    if (!startedStreamer) {
      if (deliveryLease && !(await deliveryLease.verify())) return;
      await streamer.start();
      if (streamer.isAvailable) await deliveryLease?.markDelivered();
    }
    markQueued(streamer, run);
    try {
      await run.started;
      if (run.signal.aborted) {
        streamer.handle({ type: 'answer_delta', content: QUEUE_CANCELLED_TEXT });
        await streamer.finish();
        const delivered =
          streamer.isAvailable ||
          (await deliverFallbackText(message, QUEUE_CANCELLED_TEXT, proactive, deliveryLease));
        if (delivered) deliveredReplyText = QUEUE_CANCELLED_TEXT;
        return;
      }

      // 将耗时的附件下载与多模态识图延后至拿到队列执行权后再运行，支持 /stop 瞬时取消
      const effective = proactive
        ? message
        : await enrichMessageInTurn(message, run.signal);
      if (!proactive) {
        runControl.remember(effective);
      }
      if (run.signal.aborted) {
        streamer.handle({ type: 'answer_delta', content: QUEUE_CANCELLED_TEXT });
        await streamer.finish();
        const delivered =
          streamer.isAvailable ||
          (await deliverFallbackText(message, QUEUE_CANCELLED_TEXT, proactive, deliveryLease));
        if (delivered) deliveredReplyText = QUEUE_CANCELLED_TEXT;
        return;
      }

      metrics.inc('agent_messages_total', {
        conversationType: effective.conversationType,
      });

      let sawMutatingTool = false;
      const trackingEmit = (event: AgentStreamEvent): void => {
        if (
          event.type === 'tool_start' &&
          !event.internalWrite &&
          !isReadOnlyToolName(event.toolName, event.risk)
        ) {
          sawMutatingTool = true;
        }
        emit(event);
      };

      const initialTestcaseWorkspace = await snapshotTestcaseWorkspace(effective);
      const testcaseWorkspaceBinding: TestcaseWorkspaceBinding = {
        current: initialTestcaseWorkspace
          ? {
              workspaceId: initialTestcaseWorkspace.workspaceId,
              baseRevision: initialTestcaseWorkspace.baseRevision,
            }
          : null,
        ...(initialTestcaseWorkspace ? { autoSnapshotted: true } : {}),
      };
      const testcaseWorkspace = initialTestcaseWorkspace;

      const outcome = await runTurnWithAsyncHandoff({
        handoffAfterMs: !proactive ? asyncHandoffMs : 0,
        signal: run.signal,
        hasSideEffects: () => sawMutatingTool,
        runForeground: (fgSignal) =>
          memory.harness.handleMessage(effective, {
            emit: trackingEmit,
            signal: fgSignal,
            proactive,
            notify: async (text) => {
              if (deliveryLease && !(await deliveryLease.verify())) return;
              const delivered = await replyTo(effective, text, proactive, {
                recordActivation: false,
                deliveryLease,
              });
              if (delivered) notifiedReplyText = text;
            },
            ...(testcaseWorkspace ? { testcaseWorkspace } : {}),
            testcaseWorkspaceBinding,
          }),
        enqueueBackground: async () => {
          const current = testcaseWorkspaceBinding.current;
          if (current) {
            const restored = await tools.testcaseWorkspaces.restoreSnapshot(
              {
                senderStaffId: effective.senderStaffId,
                conversationId: effective.conversationId,
                conversationType: effective.conversationType,
                isAdmin: configCenter.isAdmin(effective.senderStaffId),
              },
              current.workspaceId,
              current.baseRevision,
            );
            testcaseWorkspaceBinding.current = {
              workspaceId: restored.workspaceId,
              baseRevision: restored.baseRevision,
            };
          }
          const handoffWorkspace = testcaseWorkspaceBinding.current;
          return jobStore.enqueue({
            conversationId: effective.conversationId,
            conversationType: effective.conversationType,
            messageId: `async_${effective.messageId}_${Date.now()}`,
            senderStaffId: effective.senderStaffId,
            senderNick: effective.senderNick,
            kind: 'task',
            prompt: effective.text,
            metadata: {
              source: 'async_handoff',
              originalMessageId: effective.messageId,
              requestedAt: Date.now(),
              ...(handoffWorkspace
                ? {
                    workspaceId: handoffWorkspace.workspaceId,
                    baseRevision: handoffWorkspace.baseRevision,
                    ...(testcaseWorkspaceBinding.autoSnapshotted
                      ? { workspaceAutoSnapshotted: true }
                      : {}),
                  }
                : {}),
            },
          });
        },
        cancelBackground: async (job) => {
          await jobStore.cancel(job.id);
        },
        onHandoff: async (job) => {
          metrics.inc('agent_async_handoff_total');
          const shortId = job.id.slice(0, 8);
          streamer.handle({
            type: 'answer_delta',
            content: [
              '',
              `⏳ 该问题步骤较多，已转入后台持久化队列执行（任务 ID：\`${shortId}\`），完成后将通过单聊通知你。`,
              `当前对话队列已释放，可继续发送新问题；使用 \`/job-status ${shortId}\` 可随时查询进度。`,
            ].join('\n'),
          });
          await streamer.finish();
          const handoffText = streamer.fullAnswerText();
          const delivered =
            streamer.isAvailable ||
            (await deliverFallbackText(effective, handoffText, proactive, deliveryLease));
          if (delivered) deliveredReplyText = handoffText;
        },
      });

      if (outcome.mode === 'background') {
        return;
      }

      const result = outcome.result;
      await streamer.finish();
      let delivered = streamer.isAvailable;
      const overflow = streamer.takeOverflowAnswer();
      if (overflow) {
        const sentAsDoc = await tryDeliverOverflowDocument(
          effective,
          streamer.fullAnswerText(),
          deliveryLease,
        );
        if (
          sentAsDoc ||
          (await deliverFallbackText(effective, overflow, proactive, deliveryLease))
        ) {
          delivered = true;
        }
      }
      await recordTrace(collector, effective, result, proactive);
      if (
        result &&
        !streamer.isAvailable &&
        result.answer &&
        (await deliverFallbackText(effective, result.answer, proactive, deliveryLease))
      ) {
        delivered = true;
      }
      if (delivered || notifiedReplyText) {
        deliveredReplyText =
          streamer.fullAnswerText() || result?.answer || notifiedReplyText;
      }
    } catch (error) {
      if (run.signal.aborted) {
        streamer.handle({ type: 'answer_delta', content: QUEUE_CANCELLED_TEXT });
        await streamer.finish();
        const delivered =
          streamer.isAvailable ||
          (await deliverFallbackText(message, QUEUE_CANCELLED_TEXT, proactive, deliveryLease));
        if (delivered) deliveredReplyText = QUEUE_CANCELLED_TEXT;
        return;
      }
      logger.error(
        { messageId: message.messageId, error: errorText(error) },
        'turn failed',
      );
      streamer.handle({ type: 'error', message: FALLBACK_ERROR_TEXT });
      await streamer.finish();
      await recordTrace(collector, message, EMPTY_RESULT, proactive);
      const delivered =
        streamer.isAvailable ||
        (await deliverFallbackText(message, FALLBACK_ERROR_TEXT, proactive, deliveryLease));
      if (delivered) deliveredReplyText = FALLBACK_ERROR_TEXT;
    } finally {
      if (deliveredReplyText.trim() || notifiedReplyText.trim()) {
        await deliveryLease?.markDelivered();
        await recordGroupActivationReply(
          message,
          deliveredReplyText || notifiedReplyText,
          activationGeneration,
        );
      }
      run.finish();
      refreshLoadMetrics();
    }
  }

  async function handleIncoming(
    message: InboundMessage,
    options: { bypassDeliveryArbiter?: boolean } = {},
  ): Promise<void> {
    if (message.conversationType === '2') {
      if (message.conversationTitle?.trim()) {
        void groupDirectory
          .upsertGroupTitle(
            message.conversationId,
            message.conversationTitle,
            'stream',
          )
          .catch(() => {});
      } else {
        const dirGroup = await groupDirectory
          .getGroup(message.conversationId)
          .catch(() => null);
        if (dirGroup?.name) {
          message = { ...message, conversationTitle: dirGroup.name };
        }
      }
    }
    let incomingGroupPolicy: GroupBystanderPolicy | null = null;
    if (message.conversationType === '2') {
      try {
        incomingGroupPolicy = await memory.policyProvider.getPolicy(
          message.conversationId,
        );
        if (incomingGroupPolicy.bystanderEnabled) {
          bystanderListener?.addAllowedConversation?.(message.conversationId);
        }
      } catch (error) {
        logger.warn(
          { conversationId: message.conversationId, error: errorText(error) },
          'failed to inspect incoming group policy',
        );
      }
    }
    const isCommandMessage =
      !message.mentionOnly &&
      (parseCommand(message.text) !== null || detectStopIntent(message.text));
    if (message.conversationType === '2' && message.isAtBot && !isCommandMessage) {
      try {
        const generation = await memory.activationRegistry.captureGeneration(
          message.conversationId,
        );
        const policy =
          incomingGroupPolicy ??
          (await memory.policyProvider.getPolicy(message.conversationId));
        if (
          isActivationEnabled(policy) &&
          policy.bystanderEnabled &&
          policy.proactiveReplyEnabled &&
          !isQaModeActive(policy, Date.now())
        ) {
          await memory.activationRegistry.touch(
            message.conversationId,
            {
              source: 'at',
              senderNick: message.senderNick,
              senderStaffId: message.senderStaffId,
              expectedGeneration: generation,
            },
            policy.activationTtlSeconds,
            policy.activationReplyWindowSeconds,
          );
        }
      } catch (error) {
        logger.warn(
          { conversationId: message.conversationId, error: errorText(error) },
          'failed to activate group from mention',
        );
      }
    }
    const delivery = options.bypassDeliveryArbiter
      ? ({ kind: 'not_required' } as const)
      : await acquireMessageDelivery(message, 'stream');
    if (delivery.kind === 'suppressed') {
      logger.info({ messageId: message.messageId }, 'stream message delivery already owned by another ingress');
      return;
    }
    const deliveryLease = delivery.kind === 'acquired' ? delivery.lease : undefined;
    try {
      if (message.mentionOnly) {
        const resolved = resolveMentionOnlyMessage(
          message,
          memory.transcriptBuffer,
        );
        if (!resolved) {
          logger.info(
            {
              messageId: message.messageId,
              conversationId: message.conversationId,
              senderStaffId: message.senderStaffId,
            },
            'mention-only message without any context, replying fallback',
          );
          await replyTo(message, MENTION_ONLY_FALLBACK_REPLY, false, { deliveryLease });
          return;
        }
        logger.info(
          {
            messageId: message.messageId,
            conversationId: message.conversationId,
            senderStaffId: message.senderStaffId,
            source: resolved.source,
            ...(resolved.mergedFromMessageId
              ? { mergedFromMessageId: resolved.mergedFromMessageId }
              : {}),
          },
          'mention-only message resolved with context',
        );
        message = resolved.message;
      }
      if (await commandRouter.tryHandle(
        message,
        deliveryLease ? () => deliveryLease.verify() : undefined,
        deliveryLease ? async () => { await deliveryLease.markDelivered(); } : undefined,
      )) return;

      const run = runControl.begin(message);
      runControl.remember(message);
      refreshLoadMetrics();
      try {
        emotionReplier.mark(message);
        const streamer = createStreamer(message, {
          mention: replyMention(message),
        });
        if (deliveryLease && !(await deliveryLease.verify())) return;
        await streamer.start();
        if (streamer.isAvailable) await deliveryLease?.markDelivered();
        if (shouldDivertForBackpressure(run, message, backpressureToBackground)) {
          try {
            const testcaseWorkspace = await snapshotTestcaseWorkspace(message);
            await divertTurnToBackground(
              message,
              streamer,
              backpressureDeps,
              testcaseWorkspace,
            );
            return;
          } catch (error) {
            logger.warn(
              { messageId: message.messageId, error: errorText(error) },
              'backpressure divert failed, falling back to in-process queue',
            );
          }
        }
        await runTurn(message, run, false, streamer, deliveryLease);
      } finally {
        run.finish();
        refreshLoadMetrics();
        void emotionReplier.clear(message);
      }
    } finally {
      await deliveryLease?.release();
    }
  }

  async function runProactiveTurn(
    message: InboundMessage,
    decision: BystanderEvaluationResult,
    options: {
      mention?: string;
      recordActivation?: boolean;
      signal?: AbortSignal;
      beforeDelivery?: (state?: {
        selfEnabledQaMode: boolean;
      }) => Promise<boolean | 'stream_handled'>;
      onDeliveryAttempt?: () => void;
    } = {},
  ): Promise<{ sent: boolean; text?: string; deliverySuppressed?: boolean; deliveryUnavailable?: boolean }> {
    const activationGeneration =
      options.recordActivation === false
        ? undefined
        : await captureGroupActivationGeneration(message);
    const delivery = await acquireMessageDelivery(
      message,
      message.rawPayload.source === 'dws_event' ? 'dws' : 'stream',
    );
    if (delivery.kind === 'suppressed') {
      return { sent: false, deliverySuppressed: true };
    }
    if (delivery.kind === 'unavailable') {
      return { sent: false, deliveryUnavailable: true };
    }
    const deliveryLease = delivery.kind === 'acquired' ? delivery.lease : undefined;
    let run: BeginRunResult;
    try {
      run = runControl.begin(message);
    } catch (error) {
      await deliveryLease?.release();
      throw error;
    }
    runControl.rememberMessageById(message);
    refreshLoadMetrics();
    const dwsStreamWatchAbort = new AbortController();
    const executionSignal = AbortSignal.any(
      options.signal
        ? [run.signal, options.signal, dwsStreamWatchAbort.signal]
        : [run.signal, dwsStreamWatchAbort.signal],
    );
    let streamWatchChecking = false;
    const streamWatchTimer =
      message.rawPayload.source === 'dws_event'
        ? setInterval(() => {
            if (streamWatchChecking || executionSignal.aborted) return;
            streamWatchChecking = true;
            void memory.activationGuard
              .isStreamHandled(message.messageId)
              .then((handled) => {
                if (handled) dwsStreamWatchAbort.abort();
              })
              .catch(() => undefined)
              .finally(() => {
                streamWatchChecking = false;
              });
          }, 1_000)
        : undefined;
    streamWatchTimer?.unref?.();
    const deferStreaming = decision.activation === true;
    const bufferedEvents: AgentStreamEvent[] = [];
    let streamer: CardStreamer | null = null;
    let replyResult: { sent: boolean; text?: string; deliverySuppressed?: boolean; deliveryUnavailable?: boolean } = { sent: false };
    let notifiedReplyText = '';
    let selfEnabledQaMode = false;
    const collector = new TraceCollector();
    const canDeliver = async (): Promise<boolean> => {
      if (executionSignal.aborted) return false;
      if (deliveryLease && !(await deliveryLease.verify())) return false;
      if (
        message.rawPayload.source === 'dws_event' &&
        (await memory.activationGuard.isStreamHandled(message.messageId))
      ) {
        replyResult.deliverySuppressed = true;
        return false;
      }
      if (!options.beforeDelivery) return true;
      const allowed = await options.beforeDelivery({ selfEnabledQaMode });
      if (allowed === 'stream_handled') replyResult.deliverySuppressed = true;
      return allowed === true;
    };
    const emit = (event: AgentStreamEvent): void => {
      if (
        event.type === 'tool_end' &&
        event.toolName === 'group_qa_mode' &&
        !event.isError
      ) {
        selfEnabledQaMode = true;
      }
      collector.handle(event);
      recordStreamEventMetrics(metrics, event);
      if (deferStreaming) {
        bufferedEvents.push(event);
      } else {
        streamer?.handle(event);
      }
    };
    const ensureStreamer = async (): Promise<CardStreamer> => {
      if (streamer) return streamer;
      if (!(await canDeliver())) throw new Error('message delivery is no longer owned');
      options.onDeliveryAttempt?.();
      streamer = createStreamer(
        message,
        options.mention ? { mention: options.mention } : undefined,
      );
      await streamer.start();
      if (streamer.isAvailable) await deliveryLease?.markDelivered();
      if (deferStreaming) {
        for (const event of bufferedEvents) streamer.handle(event);
      }
      markQueued(streamer, run);
      return streamer;
    };
    try {
      if (!deferStreaming) await ensureStreamer();
      await run.started;
      if (options.signal?.aborted) return replyResult;
      if (run.signal.aborted) {
        if (!(await canDeliver())) return replyResult;
        const activeStreamer = await ensureStreamer();
        activeStreamer.handle({ type: 'answer_delta', content: QUEUE_CANCELLED_TEXT });
        await activeStreamer.finish();
        const delivered =
          activeStreamer.isAvailable ||
          (await deliverFallbackText(message, QUEUE_CANCELLED_TEXT, true, deliveryLease));
        replyResult = {
          sent: delivered,
          ...(delivered ? { text: QUEUE_CANCELLED_TEXT } : {}),
        };
        return replyResult;
      }
      if (!(await canDeliver())) return replyResult;
      const effectiveMessage =
        decision.activation === true && message.quotedMessage
          ? await enrichMessageInTurn(message, executionSignal)
          : message;
      const result = await memory.harness.handleBystanderMessage(
        effectiveMessage,
        {
        decision,
        emit,
        signal: executionSignal,
        notify: async (text) => {
          if (!(await canDeliver())) return;
          options.onDeliveryAttempt?.();
          const delivered = await replyTo(message, text, true, {
            recordActivation: false,
            deliveryLease,
          });
          if (delivered) notifiedReplyText = text;
        },
      });
      if (!(await canDeliver())) return replyResult;
      const activeStreamer = await ensureStreamer();
      await activeStreamer.finish();
      let delivered = Boolean(notifiedReplyText);
      if (activeStreamer.isAvailable && activeStreamer.fullAnswerText().trim()) {
        delivered = true;
      }
      const overflow = activeStreamer.takeOverflowAnswer();
      if (overflow && (await canDeliver())) {
        const sentAsDoc = await tryDeliverOverflowDocument(
          message,
          activeStreamer.fullAnswerText(),
          deliveryLease,
        );
        if (
          sentAsDoc ||
          (await deliverFallbackText(message, overflow, true, deliveryLease))
        ) {
          delivered = true;
        }
      }
      await recordTrace(collector, message, result, true);
      if (
        result &&
        !activeStreamer.isAvailable &&
        result.answer &&
        (await canDeliver()) &&
        (await deliverFallbackText(message, result.answer, true, deliveryLease))
      ) {
        delivered = true;
      }
      const answerText =
        activeStreamer.fullAnswerText() || result?.answer || notifiedReplyText || '';
      replyResult = {
        sent: delivered && Boolean(answerText),
        ...(delivered && answerText ? { text: answerText } : {}),
        ...(replyResult.deliverySuppressed ? { deliverySuppressed: true } : {}),
      };
      return replyResult;
    } catch (error) {
      if (options.signal?.aborted) return replyResult;
      logger.error(
        { messageId: message.messageId, error: errorText(error) },
        'proactive turn failed',
      );
      if (!(await canDeliver())) return replyResult;
      const activeStreamer = await ensureStreamer();
      activeStreamer.handle({ type: 'error', message: FALLBACK_ERROR_TEXT });
      await activeStreamer.finish();
      await recordTrace(collector, message, EMPTY_RESULT, true);
      const delivered = activeStreamer.isAvailable
        ? true
        : await deliverFallbackText(message, FALLBACK_ERROR_TEXT, true, deliveryLease);
      replyResult = {
        sent: delivered,
        ...(delivered ? { text: FALLBACK_ERROR_TEXT } : {}),
      };
      return replyResult;
    } finally {
      if (streamWatchTimer) clearInterval(streamWatchTimer);
      if (replyResult.sent) await deliveryLease?.markDelivered();
      if (options.recordActivation !== false && replyResult.sent) {
        await recordGroupActivationReply(
          message,
          replyResult.text ?? FALLBACK_ERROR_TEXT,
          activationGeneration,
        );
      }
      run.finish();
      refreshLoadMetrics();
      await deliveryLease?.release();
    }
  }

  tools.authManager.on('login-success', ({ staffId, status }) => {
    const pending = tools.authManager.takePending();
    logger.info(
      { staffId, user: status.userName, pending: pending.length },
      'dws authorization restored',
    );
    for (const entry of pending) {
      const last = pendingNoticeMessage(entry);
      if (!last) continue;
      if (!entry.resume) {
        void replyTo(
          last,
          `DWS 授权已恢复${status.userName ? `（${status.userName}）` : ''}，可以继续使用 DWS 查询。`,
        ).catch((error) =>
          logger.warn({ error: errorText(error) }, 'dws resume notice failed'),
        );
        continue;
      }
      void (async () => {
        await replyTo(last, 'DWS 授权已恢复，正在继续刚才的问题…');
        await handleIncoming(last, { bypassDeliveryArbiter: true });
      })().catch((error) =>
        logger.warn(
          { conversationId: entry.conversationId, error: errorText(error) },
          'dws resume failed',
        ),
      );
    }
  });

  tools.authManager.on('login-failed', ({ staffId, reason }) => {
    const pending = tools.authManager.takePending();
    logger.warn(
      { staffId, reason, pending: pending.length },
      'dws authorization not restored',
    );
    for (const entry of pending) {
      const last = pendingNoticeMessage(entry);
      if (!last) continue;
      void replyTo(
        last,
        `DWS 重新授权未完成：${reason}。发送「系统重新授权」可重试。`,
      ).catch((error) =>
        logger.warn({ error: errorText(error) }, 'dws failure notice failed'),
      );
    }
  });

  tools.identityService.on('login-success', ({ staffId, status }) => {
    const pending = tools.identityService.takePending(staffId);
    logger.info(
      {
        staffId,
        user: status.record?.userName,
        profile: status.record?.profile,
        pending: pending.length,
      },
      'personal dws identity linked',
    );
    void (async () => {
      const claimed = new Set(await dwsWriteTasksService.resumeForStaff(staffId));
      for (const entry of pending) {
        if (claimed.has(entry.conversationId)) continue;
        const last = pendingNoticeMessage(entry, staffId);
        if (!last) continue;
        if (!entry.resume) {
          await replyTo(
            last,
            `本人 DWS 授权已完成${
              status.record?.userName ? `（${status.record.userName}）` : ''
            }，可以继续使用 DWS 查询。`,
          );
          continue;
        }
        await replyTo(last, '本人 DWS 授权已完成，正在继续刚才的问题…');
        await handleIncoming(last, { bypassDeliveryArbiter: true });
      }
    })().catch((error) =>
      logger.warn({ staffId, error: errorText(error) }, 'personal dws resume failed'),
    );
  });

  tools.identityService.on('login-failed', ({ staffId, reason }) => {
    const pending = tools.identityService.takePending(staffId);
    logger.warn(
      { staffId, reason, pending: pending.length },
      'personal dws identity not linked',
    );
    void (async () => {
      const failed = new Set(
        await dwsWriteTasksService.failForStaff(staffId, reason),
      );
      for (const entry of pending) {
        if (failed.has(entry.conversationId)) continue;
        const last = pendingNoticeMessage(entry, staffId);
        if (!last) continue;
        await replyTo(
          last,
          `本人 DWS 授权未完成：${reason}。发送「授权范围」查看授权说明后，再发送「重新授权」重试。`,
        );
      }
    })().catch((error) =>
      logger.warn(
        { staffId, error: errorText(error) },
        'personal dws failure notice failed',
      ),
    );
  });

  const handleBystanderMessage = async (
    message: InboundMessage,
  ): Promise<void> => {
    message = await normalizeDwsEventSender(message);
    if (message.conversationType === '2') {
      if (message.conversationTitle?.trim()) {
        void groupDirectory
          .upsertGroupTitle(
            message.conversationId,
            message.conversationTitle,
            'stream',
          )
          .catch(() => {});
      } else {
        const dirGroup = await groupDirectory
          .getGroup(message.conversationId)
          .catch(() => null);
        if (dirGroup?.name) {
          message = { ...message, conversationTitle: dirGroup.name };
        }
      }
    }
    try {
      await memory.repository.ensureConversation({
        conversationKey: conversationKeyFor(message),
        conversationType: message.conversationType,
        title: conversationTitleFor(message),
        metadata: {
          conversationId: message.conversationId,
          senderStaffId: message.senderStaffId,
        },
      });
    } catch (error) {
      logger.warn(
        { conversationId: message.conversationId, error: errorText(error) },
        'failed to record group activity',
      );
    }
    if (parseCommand(message.text)) {
      const delivery = await acquireMessageDelivery(message, 'dws');
      if (delivery.kind === 'suppressed') return;
      const commandLease = delivery.kind === 'acquired' ? delivery.lease : undefined;
      try {
        await commandRouter.tryHandle(
          message,
          commandLease ? () => commandLease.verify() : undefined,
          commandLease ? async () => { await commandLease.markDelivered(); } : undefined,
        );
      } finally {
        await commandLease?.release();
      }
      return;
    }
    let groupPolicy = await memory.policyProvider.getPolicy(
      message.conversationId,
    );
    const activationResult = await memory.activationCoordinator.handle(
      { message, policy: groupPolicy },
      async (
        activationMessage,
        verdict,
        _activation,
        signal,
        markDeliveryAttempt,
        resolvedStaffId,
      ) => {
        const staffId =
          resolvedStaffId !== undefined
            ? resolvedStaffId
            : (resolvedDwsEventStaffId(activationMessage) ??
              (await whitelist
                .resolveStaffId(
                  activationMessage.senderStaffId,
                  activationMessage.senderNick,
                  isDwsEventMessage(activationMessage) ? 'openId' : 'staffId',
                )
                .catch(() => null)));
        const deliveryMessage = staffId
          ? {
              ...activationMessage,
              senderStaffId: staffId,
              cardDeliverUserId: staffId,
              rawPayload: {
                ...activationMessage.rawPayload,
                senderStaffId: staffId,
              },
            }
          : activationMessage;
        const decision: BystanderEvaluationResult = {
          action: 'PROACTIVE_REPLY',
          confidence: verdict.confidence,
          triggerReason: 'UNANSWERED_QUESTION',
          extractedQuery: activationMessage.text,
          rationale: `activation judge: ${verdict.reason}`,
          activation: true,
        };
        const nick = activationMessage.senderNick.replace(/[\r\n]/gu, ' ').trim();
        return runProactiveTurn(deliveryMessage, decision, {
          ...(nick ? { mention: `@${nick}\n` } : {}),
          recordActivation: false,
          signal,
          onDeliveryAttempt: markDeliveryAttempt,
          beforeDelivery: async (state) => {
            const policy = await memory.policyProvider.getPolicy(
              activationMessage.conversationId,
            );
            if (
              !isActivationEnabled(policy) ||
              !policy.bystanderEnabled ||
              !policy.proactiveReplyEnabled ||
              (!state?.selfEnabledQaMode && isQaModeActive(policy, Date.now()))
            ) {
              return false;
            }
            if (await memory.activationGuard.isStreamHandled(
              activationMessage.messageId,
            )) {
              return 'stream_handled';
            }
            return true;
          },
        });
      },
    );
    if (activationResult.handled) {
      metrics.inc('group_activation_messages_total', {
        result: activationResult.reason,
      });
      logger.info(
        {
          messageId: message.messageId,
          conversationId: message.conversationId,
          result: activationResult.reason,
          confidence: activationResult.verdict?.confidence,
          intent: activationResult.verdict?.intent,
        },
        'group activation handling finished',
      );
      return;
    }
    groupPolicy = await memory.policyProvider.getPolicy(
      message.conversationId,
    );
    let decision: BystanderEvaluationResult;
    try {
      decision = await memory.triage.evaluate(message, groupPolicy);
    } catch (error) {
      logger.warn(
        {
          messageId: message.messageId,
          conversationId: message.conversationId,
          error: errorText(error),
        },
        'bystander triage failed',
      );
      return;
    }
    logger.info(
      {
        messageId: message.messageId,
        conversationId: message.conversationId,
        source: message.rawPayload.source ?? 'stream',
        action: decision.action,
        triggerReason: decision.triggerReason,
        confidence: decision.confidence,
        rationale: decision.rationale,
      },
      'bystander evaluation finished',
    );
    if (decision.action === 'PROACTIVE_REPLY') {
      await runProactiveTurn(message, decision);
      return;
    }
    void silentInvestigation.consider({
      message,
      decision,
      policy: groupPolicy,
    });
  };

  const gatewayOptions = () => ({
    logger: gatewayLogger,
    transcriptBuffer: memory.transcriptBuffer,
    ...(sharedState ? { dedupeStore: sharedState } : {}),
    whitelist,
    handler: (message: InboundMessage) => handleIncoming(message),
    cardActionHandler: async (action: CardActionEvent) => {
      const allowed = await whitelist.isStaffAllowed(
        action.userId ?? '',
        action.nick,
      );
      if (!allowed) {
        logger.info(
          {
            actionId: action.actionId,
            conversationId: action.conversationId,
            userId: action.userId,
          },
          'card action denied by user whitelist',
        );
        return;
      }
      const cardUserName =
        action.nick?.trim() || (await resolveEmployeeDisplayName(action.userId));
      const senderStaffId = action.userId || `card_user_${action.conversationId}`;
      const senderNick = formatTraceSenderNick({
        senderNick: '卡片用户',
        source: 'card_action',
        ...(cardUserName ? { employeeName: cardUserName } : {}),
      });

      if (action.actionKind === 'feedback' && action.rating) {
        const ratingLabel = action.rating === 'up' ? '👍 有用' : '👎 有误/需改进';
        const content = [
          `[卡片反馈:${action.rating}]`,
          action.command.replace(/^\/feedback\s*/u, '').trim() || ratingLabel,
          ...(action.traceId ? [`trace=${action.traceId}`] : []),
          ...(action.outTrackId ? [`card=${action.outTrackId}`] : []),
        ].join(' ');
        await feedbackStore.append({
          conversationId: action.conversationId,
          messageId:
            action.targetMessageId ||
            action.outTrackId ||
            `card_fb_${Date.now()}`,
          senderStaffId,
          senderNick,
          content,
        });
        metrics.inc('agent_feedback_total');
        metrics.inc('agent_card_feedback_total', { rating: action.rating });
        return;
      }

      let resolvedCommand = action.command;
      if (action.actionKind === 'convert_to_job' && resolvedCommand === '/job') {
        const prev =
          (action.targetMessageId
            ? runControl.messageById(action.targetMessageId)
            : null) ?? runControl.lastMessage(action.conversationId);
        if (prev?.text.trim()) {
          resolvedCommand = `/job ${prev.text.trim()}`;
        }
      }

      const message: InboundMessage = {
        messageId: `card_${action.actionId}_${action.outTrackId || action.conversationId}_${Date.now()}`,
        conversationId: action.conversationId,
        conversationType: action.conversationType,
        senderStaffId,
        senderNick,
        isAtBot: true,
        text: resolvedCommand,
        rawPayload: {
          source: 'card_action',
          actionId: action.actionId,
          actionKind: action.actionKind,
          outTrackId: action.outTrackId,
          ...(action.pendingActionId
            ? { pendingActionId: action.pendingActionId }
            : {}),
        },
        timestamp: Date.now(),
      };
      await commandRouter.tryHandle(message);
    },
    bystanderHandler: handleBystanderMessage,
    claimMessage: (messageId: string) => memory.activationGuard.claimMessageId(messageId),
    markStreamHandled: (messageId: string) =>
      memory.activationGuard.markStreamHandled(messageId),
  });

  const startGateway = async (): Promise<void> => {
    const dingtalk = configCenter.getDingTalkConfig();
    const client = new DWClient({
      clientId: dingtalk.clientId,
      clientSecret: dingtalk.clientSecret,
      keepAlive: true,
    });
    setActiveClient(client);
    resetTokenCache();
    cardApiRef.current = new OpenApiCardApi({
      clientId: dingtalk.clientId,
      clientSecret: dingtalk.clientSecret,
      getAccessToken,
      logger: cardLogger,
    });
    const next = new StreamGateway({ client, ...gatewayOptions() });
    await next.start();
    gateway = next;
    streamConnected = true;
    metrics.set('agent_stream_connected', 1);
  };

  const startGatewayIfLeader = async (): Promise<void> => {
    if (clusterEnabled && !isLeader()) return;
    if (gateway) return;
    await startGateway();
  };

  const stopGateway = (): void => {
    streamConnected = false;
    metrics.set('agent_stream_connected', 0);
    gateway?.stop();
    gateway = undefined;
  };

  const rebuildGatewayForCredentials = (): void => {
    stopGateway();
    void startGatewayIfLeader()
      .then(() => logger.info({}, 'stream gateway rebuilt'))
      .catch((error) =>
        logger.error({ error: errorText(error) }, 'stream gateway rebuild failed'),
      );
  };

  const parseList = (raw: string | undefined): string[] =>
    (raw ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

  const refreshBystanderListenGroups = async (): Promise<void> => {
    const ids = new Set(parseList(process.env.BYSTANDER_LISTEN_GROUPS));
    const policyByGroup = new Map<string, GroupBystanderPolicy>();
    try {
      for (const policy of await configCenter.listGroupPolicies()) {
        policyByGroup.set(policy.conversationId, policy);
        if (policy.bystanderEnabled) {
          ids.add(policy.conversationId);
        }
      }
    } catch (error) {
      logger.warn(
        { error: errorText(error) },
        'failed to load bystander group allowlist',
      );
    }
    const defaultBystanderEnabled =
      configCenter.getBystanderConfig?.().bystanderEnabled ?? true;
    if (defaultBystanderEnabled) {
      if (typeof groupDirectory.listGroups === 'function') {
        try {
          for (const group of await groupDirectory.listGroups()) {
            if (!policyByGroup.has(group.conversationId)) {
              ids.add(group.conversationId);
            }
          }
        } catch (error) {
          logger.warn(
            { error: errorText(error) },
            'failed to list known bot groups for bystander allowlist',
          );
        }
      }
      for (const conversationId of memory.activationRegistry.conversationIds()) {
        if (policyByGroup.get(conversationId)?.bystanderEnabled !== false) {
          ids.add(conversationId);
        }
      }
    }
    bystanderListener?.setAllowedConversations(ids);
  };

  const subscribeActivationPolicyLifecycle = (): void => {
    if (bystanderPolicySubscribed) return;
    bystanderPolicySubscribed = true;
    const onPolicyChanged = (event: ConfigChangeEvent): void => {
      void refreshBystanderListenGroups();
      void closeDeactivatedGroupActivations(event, {
        configCenter,
        activationRegistry: memory.activationRegistry,
        knownConversationIds: () => bystanderListener?.allowedConversations ?? [],
        logger,
      }).catch((error) =>
        logger.warn(
          { error: errorText(error) },
          'failed to reconcile group activation policy',
        ),
      );
    };
    configCenter.on('groupPolicy:changed', onPolicyChanged);
    configCenter.on('defaultBystanderPolicy:changed', onPolicyChanged);
  };

  const startBystanderListener = async (): Promise<void> => {
    if (!envEnabled(process.env.BYSTANDER_LISTEN_ENABLED, true)) return;
    if (bystanderListener) return;
    const knownBotNames = await groupDirectory
      .listDistinctBotNames()
      .catch(() => [] as string[]);
    const listener = new DwsGroupMessageListener({
      binary: process.env.DWS_BINARY?.trim() || 'dws',
      onMessage: handleBystanderMessage,
      ...(tools.transcriptArchiveEnabled
        ? {
            onTranscript: (message: InboundMessage) => {
              void tools.groupTranscriptArchive
                .append(toTranscriptEntry(message))
                .catch((error) => {
                  logger.warn(
                    {
                      conversationId: message.conversationId,
                      error: errorText(error),
                    },
                    'failed to archive non-subscribed group transcript',
                  );
                });
            },
          }
        : {}),
      shouldIgnore: async (messageId) =>
        gateway?.hasSeen(messageId) === true ||
        (await memory.activationGuard.isStreamHandled(messageId)),
      claimMessage: (messageId: string) => memory.activationGuard.claimMessageId(messageId),
      isSenderAllowed: (message) =>
        whitelist.isOpenIdAllowed(message.senderStaffId, message.senderNick),
      ignoreSenders: [
        ...new Set([
          ...parseList(process.env.BYSTANDER_LISTEN_IGNORE_SENDERS),
          configCenter.getLLMConfig().persona.name,
          ...knownBotNames,
        ]),
      ],
      settleMs: envSeconds(process.env.BYSTANDER_LISTEN_SETTLE_SECONDS, 3) * 1_000,
      logger,
    });
    bystanderListener = listener;
    await refreshBystanderListenGroups();
    listener.start();
    if (listener.allowedCount === 0) {
      logger.info(
        {},
        'no group opted in to bystander listening yet, DWS listener idles until a group policy enables it',
      );
    }
    if (!bystanderListenTimer) {
      bystanderListenTimer = setInterval(
        () => void refreshBystanderListenGroups(),
        envSeconds(process.env.BYSTANDER_LISTEN_REFRESH_SECONDS, 60) * 1_000,
      );
      bystanderListenTimer.unref?.();
    }
    const rawDirectorySyncSeconds =
      process.env.GROUP_DIRECTORY_AUTO_SYNC_SECONDS?.trim();
    const directorySyncSeconds = rawDirectorySyncSeconds
      ? envCount(rawDirectorySyncSeconds, 1_800)
      : 1_800;
    if (
      !groupDirectorySyncTimer &&
      directorySyncSeconds > 0 &&
      typeof groupDirectory.syncFromDws === 'function' &&
      envEnabled(process.env.DWS_CLI_ENABLED, true)
    ) {
      const runAutoSync = async (): Promise<void> => {
        if (
          groupDirectorySyncRunning ||
          !bystanderListener ||
          bystanderListener.isRunning === false
        ) {
          return;
        }
        groupDirectorySyncRunning = true;
        try {
          await groupDirectory.syncFromDws!({ includeBots: true });
          await refreshBystanderListenGroups();
        } catch (error) {
          logger.warn(
            { error: errorText(error) },
            'auto group directory sync failed',
          );
        } finally {
          groupDirectorySyncRunning = false;
        }
      };
      groupDirectoryInitialSyncTimer = setTimeout(() => {
        groupDirectoryInitialSyncTimer = undefined;
        void runAutoSync();
      }, 10_000);
      groupDirectoryInitialSyncTimer.unref?.();
      groupDirectorySyncTimer = setInterval(
        () => void runAutoSync(),
        directorySyncSeconds * 1_000,
      );
      groupDirectorySyncTimer.unref?.();
    }
  };

  const stopBystanderListener = (): void => {
    if (bystanderListenTimer) {
      clearInterval(bystanderListenTimer);
      bystanderListenTimer = undefined;
    }
    if (groupDirectoryInitialSyncTimer) {
      clearTimeout(groupDirectoryInitialSyncTimer);
      groupDirectoryInitialSyncTimer = undefined;
    }
    if (groupDirectorySyncTimer) {
      clearInterval(groupDirectorySyncTimer);
      groupDirectorySyncTimer = undefined;
    }
    bystanderListener?.stop();
    bystanderListener = undefined;
  };

  // 空载时也要写入并发 gauge，否则监控无法区分「0 在途」与「没有数据」
  refreshLoadMetrics();
  subscribeActivationPolicyLifecycle();

  return {
    createStreamer,
    resolveEmployeeDisplayName,
    recordTrace,
    dwsWriteTasksService,
    startGateway,
    startGatewayIfLeader,
    stopGateway,
    rebuildGatewayForCredentials,
    refreshBystanderListenGroups,
    startBystanderListener,
    stopBystanderListener,
    isStreamConnected: () => streamConnected,
    isBystanderListenRunning: () => Boolean(bystanderListenTimer),
    getAllowedListenConversations: () =>
      bystanderListener?.allowedConversations ?? [],
    getGatewaySeen: (messageId) => gateway?.hasSeen(messageId) === true,
  };
}
