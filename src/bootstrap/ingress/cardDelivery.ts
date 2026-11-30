import { randomBytes, randomUUID } from 'node:crypto';
import type { MetricsRegistry } from '../../admin-api/metrics.js';
import {
  type TraceCollector,
  formatTraceSenderNick,
  isNonEmployeeTraceLabel,
} from '../../admin-api/runtime.js';
import type { OtelExporter } from '../../observability/OtelExporter.js';
import type { MessageDeliveryLease } from '../../bystander/MessageDeliveryArbiter.js';
import type { DynamicConfigCenter } from '../../config/DynamicConfigCenter.js';
import type { DrizzleReActTraceStore } from '../../db/configSchema.js';
import type { DrizzleWhitelistStore } from '../../db/whitelistSchema.js';
import {
  CardStreamer,
  OpenApiCardApi,
  type CardLogger,
} from '../../dingtalk/CardStreamer.js';
import {
  EmotionReplier,
  OpenApiRobotEmotionApi,
} from '../../dingtalk/EmotionReplier.js';
import { replyMention } from '../../dingtalk/Mentions.js';
import { resolvedDwsEventStaffId } from '../../dingtalk/userIds.js';
import type { HarnessLogger } from '../../harness/AgentHarness.js';
import type { RunControlRegistry } from '../../harness/RunControlRegistry.js';
import { normalizeIdentityAlias } from '../../identity/PersonIdentityService.js';
import { redactTraceRecord } from '../../governance/redaction.js';
import { generateWorkspaceArtifact } from '../../tools/artifacts/ArtifactGenerator.js';
import { isActivationEnabled, isQaModeActive } from '../../types/bystander-and-memory.js';
import type { InboundMessage, RunResult } from '../../types/core.js';
import type { WhitelistService } from '../../whitelist/WhitelistService.js';
import { envEnabled, errorText, sendSessionWebhook, splitForDelivery } from '../envHelpers.js';
import type { MemoryAndBystanderContext } from '../memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from '../toolsAndGovernance.js';

export interface CardDeliveryDeps {
  configCenter: DynamicConfigCenter;
  traceStore: DrizzleReActTraceStore;
  whitelistStore: DrizzleWhitelistStore;
  whitelist: WhitelistService;
  runControl: RunControlRegistry;
  metrics: MetricsRegistry;
  otelExporter?: OtelExporter;
  redactionEnabled: boolean;
  logger: HarnessLogger;
  cardLogger: CardLogger;
  tools: ToolsAndGovernanceContext;
  memory: MemoryAndBystanderContext;
  getAccessToken: () => Promise<string>;
}

export interface CardDeliveryContext {
  cardApiRef: { current: OpenApiCardApi };
  emotionReplier: EmotionReplier;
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
  deliverFallbackText: (
    message: InboundMessage,
    text: string,
    proactive?: boolean,
    deliveryLease?: MessageDeliveryLease,
  ) => Promise<boolean>;
  tryDeliverOverflowDocument: (
    message: InboundMessage,
    fullAnswer: string,
    deliveryLease?: MessageDeliveryLease,
  ) => Promise<boolean>;
  captureGroupActivationGeneration: (
    message: InboundMessage,
  ) => Promise<number | undefined>;
  recordGroupActivationReply: (
    message: InboundMessage,
    text: string,
    expectedGeneration?: number,
  ) => Promise<void>;
  replyTo: (
    message: InboundMessage,
    text: string,
    proactive?: boolean,
    options?: { recordActivation?: boolean; deliveryLease?: MessageDeliveryLease },
  ) => Promise<boolean>;
}

function isDwsEventMessage(message: InboundMessage): boolean {
  return message.rawPayload.source === 'dws_event';
}

function isScheduledSource(message: InboundMessage): boolean {
  return [
    'scheduled_task',
    'agent_job',
    'group_notify_all',
    'background_task',
  ].includes(String(message.rawPayload.source ?? ''));
}

export function createCardDeliveryContext(
  deps: CardDeliveryDeps,
): CardDeliveryContext {
  const {
    configCenter,
    traceStore,
    whitelistStore,
    whitelist,
    runControl,
    metrics,
    otelExporter,
    redactionEnabled,
    logger,
    cardLogger,
    tools,
    memory,
    getAccessToken,
  } = deps;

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
    const result = await sendSessionWebhookFallback(
      webhook,
      text,
      cardLogger,
    );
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
      if (record.durationMs >= 0) {
        metrics.observe('agent_turn_duration_seconds', record.durationMs / 1_000, {
          proactive: String(proactive),
        });
      }
      for (const step of record.steps) {
        if (step.toolName && typeof step.durationMs === 'number') {
          metrics.observe('agent_tool_duration_seconds', step.durationMs / 1_000, {
            tool: step.toolName,
          });
        }
      }
      if (otelExporter?.isEnabled()) {
        const endMs = Date.now();
        const startMs = Math.max(0, endMs - Math.max(0, record.durationMs));
        const toNano = (ms: number) =>
          (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
        const traceId = randomBytes(16).toString('hex');
        const rootSpanId = randomBytes(8).toString('hex');
        otelExporter.recordSpan({
          traceId,
          spanId: rootSpanId,
          name: 'agent.turn',
          startTimeUnixNano: toNano(startMs),
          endTimeUnixNano: toNano(endMs),
          attributes: {
            conversationId: record.conversationId,
            conversationType: record.conversationType,
            proactive: record.proactive,
            totalTokens: record.totalTokens,
            stepCount: record.stepCount,
            durationMs: record.durationMs,
          },
          statusCode: 1,
        });
        let cursorMs = startMs;
        for (const step of record.steps) {
          if (step.type !== 'tool' && step.type !== 'subagent') continue;
          const durMs = Math.max(0, step.durationMs ?? 0);
          const stepStart = cursorMs;
          const stepEnd = Math.min(endMs, cursorMs + durMs);
          cursorMs = stepEnd;
          otelExporter.recordSpan({
            traceId,
            spanId: randomBytes(8).toString('hex'),
            parentSpanId: rootSpanId,
            name: step.toolName ? `tool.${step.toolName}` : `step.${step.type}`,
            startTimeUnixNano: toNano(stepStart),
            endTimeUnixNano: toNano(Math.max(stepStart, stepEnd)),
            attributes: {
              stepIndex: step.index,
              type: step.type,
              ...(step.toolName ? { toolName: step.toolName } : {}),
              durationMs: durMs,
              isError: Boolean(step.isError),
            },
            statusCode: step.isError ? 2 : 1,
          });
        }
      }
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

  const tryDeliverOverflowDocument = async (
    message: InboundMessage,
    fullAnswer: string,
    deliveryLease?: MessageDeliveryLease,
  ): Promise<boolean> => {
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

  return {
    cardApiRef,
    emotionReplier,
    createStreamer,
    resolveEmployeeDisplayName,
    recordTrace,
    deliverFallbackText,
    tryDeliverOverflowDocument,
    captureGroupActivationGeneration,
    recordGroupActivationReply,
    replyTo,
  };
}

async function sendSessionWebhookFallback(
  webhook: string,
  text: string,
  cardLogger: CardLogger,
) {
  const { sendTextFallback } = await import('../../dingtalk/TextFallback.js');
  return sendTextFallback({
    webhook,
    text,
    isAtAll: true,
    logger: cardLogger,
  });
}
