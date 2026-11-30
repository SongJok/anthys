import {
  recordStreamEventMetrics,
  type MetricsRegistry,
} from '../../admin-api/metrics.js';
import { TraceCollector } from '../../admin-api/runtime.js';
import { CooldownLimiter } from '../../bystander/CooldownLimiter.js';
import { DwsGroupMessageListener } from '../../bystander/DwsGroupMessageListener.js';
import { toTranscriptEntry } from '../../bystander/GroupTranscriptBuffer.js';
import {
  SilentInvestigationService,
  resolveSilentInvestigationConfig,
} from '../../bystander/SilentInvestigationService.js';
import { parseCommand, type CommandRouter } from '../../commands/CommandRouter.js';
import type { DynamicConfigCenter } from '../../config/DynamicConfigCenter.js';
import type { Database } from '../../db/client.js';
import type { DrizzleGroupDirectory } from '../../db/configSchema.js';
import { DrizzleSilentInvestigationStore } from '../../db/investigationSchema.js';
import type { CardLogger, CardStreamer } from '../../dingtalk/CardStreamer.js';
import { isStaffUserId, resolvedDwsEventStaffId } from '../../dingtalk/userIds.js';
import {
  conversationKeyFor,
  conversationTitleFor,
  type HarnessLogger,
} from '../../harness/AgentHarness.js';
import type {
  BeginRunResult,
  RunControlRegistry,
} from '../../harness/RunControlRegistry.js';
import type { ConfigChangeEvent } from '../../types/admin-and-console.js';
import {
  isActivationEnabled,
  isQaModeActive,
  type BystanderEvaluationResult,
  type GroupBystanderPolicy,
} from '../../types/bystander-and-memory.js';
import type { AgentStreamEvent, InboundMessage } from '../../types/core.js';
import type { WhitelistService } from '../../whitelist/WhitelistService.js';
import { closeDeactivatedGroupActivations } from '../activationPolicyLifecycle.js';
import {
  EMPTY_RESULT,
  FALLBACK_ERROR_TEXT,
  envCount,
  envEnabled,
  envSeconds,
  errorText,
  surfaceSilentInvestigation,
} from '../envHelpers.js';
import type { MemoryAndBystanderContext } from '../memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from '../toolsAndGovernance.js';
import type { CardDeliveryContext } from './cardDelivery.js';
import { QUEUE_CANCELLED_TEXT, type TurnExecutionContext } from './turnExecution.js';

export interface BystanderFlowDeps {
  db: Database;
  configCenter: DynamicConfigCenter;
  groupDirectory: DrizzleGroupDirectory;
  whitelist: WhitelistService;
  runControl: RunControlRegistry;
  metrics: MetricsRegistry;
  logger: HarnessLogger;
  cardLogger: CardLogger;
  tools: ToolsAndGovernanceContext;
  memory: MemoryAndBystanderContext;
  delivery: CardDeliveryContext;
  turnExecutor: TurnExecutionContext;
  getCommandRouter: () => CommandRouter;
  getGatewayHasSeen: (messageId: string) => boolean;
}

export interface BystanderFlowContext {
  handleBystanderMessage: (message: InboundMessage) => Promise<void>;
  refreshBystanderListenGroups: () => Promise<void>;
  subscribeActivationPolicyLifecycle: () => void;
  startBystanderListener: () => Promise<void>;
  stopBystanderListener: () => void;
  isBystanderListenRunning: () => boolean;
  getAllowedListenConversations: () => Iterable<string>;
  addAllowedConversation: (conversationId: string) => void;
}

function parseList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isDwsEventMessage(message: InboundMessage): boolean {
  return message.rawPayload.source === 'dws_event';
}

export function createBystanderFlow(
  deps: BystanderFlowDeps,
): BystanderFlowContext {
  const {
    db,
    configCenter,
    groupDirectory,
    whitelist,
    runControl,
    metrics,
    logger,
    cardLogger,
    tools,
    memory,
    delivery,
    turnExecutor,
    getCommandRouter,
    getGatewayHasSeen,
  } = deps;

  let bystanderListener: DwsGroupMessageListener | undefined;
  let bystanderListenTimer: ReturnType<typeof setInterval> | undefined;
  let groupDirectoryInitialSyncTimer: ReturnType<typeof setTimeout> | undefined;
  let groupDirectorySyncTimer: ReturnType<typeof setInterval> | undefined;
  let groupDirectorySyncRunning = false;
  let bystanderPolicySubscribed = false;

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
      surfaceSilentInvestigation(message, text, cardLogger, delivery.createStreamer),
    auditStore: new DrizzleSilentInvestigationStore(db),
    logger,
    onSurfaced: (message) => memory.cooldown.markReplied(message.conversationId),
  });
  logger.info({ ...silentInvestigationConfig }, 'silent investigation configured');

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
  ): Promise<{
    sent: boolean;
    text?: string;
    deliverySuppressed?: boolean;
    deliveryUnavailable?: boolean;
  }> {
    const activationGeneration =
      options.recordActivation === false
        ? undefined
        : await delivery.captureGroupActivationGeneration(message);
    const deliveryResult = await turnExecutor.acquireMessageDelivery(
      message,
      message.rawPayload.source === 'dws_event' ? 'dws' : 'stream',
    );
    if (deliveryResult.kind === 'suppressed') {
      return { sent: false, deliverySuppressed: true };
    }
    if (deliveryResult.kind === 'unavailable') {
      return { sent: false, deliveryUnavailable: true };
    }
    const deliveryLease =
      deliveryResult.kind === 'acquired' ? deliveryResult.lease : undefined;
    let run: BeginRunResult;
    try {
      run = runControl.begin(message);
    } catch (error) {
      await deliveryLease?.release();
      throw error;
    }
    runControl.rememberMessageById(message);
    turnExecutor.refreshLoadMetrics();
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
    let replyResult: {
      sent: boolean;
      text?: string;
      deliverySuppressed?: boolean;
      deliveryUnavailable?: boolean;
    } = { sent: false };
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
      streamer = delivery.createStreamer(
        message,
        options.mention ? { mention: options.mention } : undefined,
      );
      await streamer.start();
      if (streamer.isAvailable) await deliveryLease?.markDelivered();
      if (deferStreaming) {
        for (const event of bufferedEvents) streamer.handle(event);
      }
      turnExecutor.markQueued(streamer, run);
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
          (await delivery.deliverFallbackText(
            message,
            QUEUE_CANCELLED_TEXT,
            true,
            deliveryLease,
          ));
        replyResult = {
          sent: delivered,
          ...(delivered ? { text: QUEUE_CANCELLED_TEXT } : {}),
        };
        return replyResult;
      }
      if (!(await canDeliver())) return replyResult;
      const effectiveMessage =
        decision.activation === true && message.quotedMessage
          ? await turnExecutor.enrichMessageInTurn(message, executionSignal)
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
            const delivered = await delivery.replyTo(message, text, true, {
              recordActivation: false,
              deliveryLease,
            });
            if (delivered) notifiedReplyText = text;
          },
        },
      );
      if (!(await canDeliver())) return replyResult;
      const activeStreamer = await ensureStreamer();
      await activeStreamer.finish();
      let delivered = Boolean(notifiedReplyText);
      if (activeStreamer.isAvailable && activeStreamer.fullAnswerText().trim()) {
        delivered = true;
      }
      const overflow = activeStreamer.takeOverflowAnswer();
      if (overflow && (await canDeliver())) {
        const sentAsDoc = await delivery.tryDeliverOverflowDocument(
          message,
          activeStreamer.fullAnswerText(),
          deliveryLease,
        );
        if (
          sentAsDoc ||
          (await delivery.deliverFallbackText(
            message,
            overflow,
            true,
            deliveryLease,
          ))
        ) {
          delivered = true;
        }
      }
      await delivery.recordTrace(collector, message, result, true);
      if (
        result &&
        !activeStreamer.isAvailable &&
        result.answer &&
        (await canDeliver()) &&
        (await delivery.deliverFallbackText(
          message,
          result.answer,
          true,
          deliveryLease,
        ))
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
      await delivery.recordTrace(collector, message, EMPTY_RESULT, true);
      const delivered = activeStreamer.isAvailable
        ? true
        : await delivery.deliverFallbackText(
            message,
            FALLBACK_ERROR_TEXT,
            true,
            deliveryLease,
          );
      replyResult = {
        sent: delivered,
        ...(delivered ? { text: FALLBACK_ERROR_TEXT } : {}),
      };
      return replyResult;
    } finally {
      if (streamWatchTimer) clearInterval(streamWatchTimer);
      if (replyResult.sent) await deliveryLease?.markDelivered();
      if (options.recordActivation !== false && replyResult.sent) {
        await delivery.recordGroupActivationReply(
          message,
          replyResult.text ?? FALLBACK_ERROR_TEXT,
          activationGeneration,
        );
      }
      run.finish();
      turnExecutor.refreshLoadMetrics();
      await deliveryLease?.release();
    }
  }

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
      const deliveryResult = await turnExecutor.acquireMessageDelivery(
        message,
        'dws',
      );
      if (deliveryResult.kind === 'suppressed') return;
      const commandLease =
        deliveryResult.kind === 'acquired' ? deliveryResult.lease : undefined;
      try {
        await getCommandRouter().tryHandle(
          message,
          commandLease ? () => commandLease.verify() : undefined,
          commandLease
            ? async () => {
                await commandLease.markDelivered();
              }
            : undefined,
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
            if (
              await memory.activationGuard.isStreamHandled(
                activationMessage.messageId,
              )
            ) {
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
        getGatewayHasSeen(messageId) ||
        (await memory.activationGuard.isStreamHandled(messageId)),
      claimMessage: (messageId: string) =>
        memory.activationGuard.claimMessageId(messageId),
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

  return {
    handleBystanderMessage,
    refreshBystanderListenGroups,
    subscribeActivationPolicyLifecycle,
    startBystanderListener,
    stopBystanderListener,
    isBystanderListenRunning: () => Boolean(bystanderListenTimer),
    getAllowedListenConversations: () =>
      bystanderListener?.allowedConversations ?? [],
    addAllowedConversation: (conversationId: string) => {
      bystanderListener?.addAllowedConversation?.(conversationId);
    },
  };
}
