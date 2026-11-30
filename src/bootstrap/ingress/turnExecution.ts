import { extname } from 'node:path';
import {
  recordStreamEventMetrics,
  type MetricsRegistry,
} from '../../admin-api/metrics.js';
import { TraceCollector } from '../../admin-api/runtime.js';
import type { MessageDeliveryLease } from '../../bystander/MessageDeliveryArbiter.js';
import type { CommandRouter } from '../../commands/CommandRouter.js';
import { parseCommand } from '../../commands/CommandRouter.js';
import { detectStopIntent } from '../../commands/StopIntent.js';
import type { DynamicConfigCenter } from '../../config/DynamicConfigCenter.js';
import type { DrizzleGroupDirectory } from '../../db/configSchema.js';
import {
  MENTION_ONLY_FALLBACK_REPLY,
  resolveMentionOnlyMessage,
} from '../../dingtalk/MentionOnlyMessage.js';
import { replyMention } from '../../dingtalk/Mentions.js';
import type { CardStreamer } from '../../dingtalk/CardStreamer.js';
import type { HarnessLogger } from '../../harness/AgentHarness.js';
import { runTurnWithAsyncHandoff } from '../../harness/AsyncTurnHandoff.js';
import type {
  BeginRunResult,
  RunControlRegistry,
} from '../../harness/RunControlRegistry.js';
import { enrichInboundMessage } from '../../multimodal/MessageEnricher.js';
import { sharedLlmGateStats } from '../../react/LlmRequestGate.js';
import { isReadOnlyToolName } from '../../tools/toolRisk.js';
import {
  isActivationEnabled,
  isQaModeActive,
  type GroupBystanderPolicy,
} from '../../types/bystander-and-memory.js';
import type {
  AgentStreamEvent,
  InboundMessage,
  TestcaseWorkspaceBinding,
} from '../../types/core.js';
import type { AgentJobStore } from '../../types/jobs.js';
import type { TestcaseWorkspaceSnapshot } from '../../types/testcase-workspace.js';
import {
  divertTurnToBackground,
  shouldDivertForBackpressure,
  type ConcurrencyBackpressureDeps,
} from '../concurrencyBackpressure.js';
import {
  EMPTY_RESULT,
  FALLBACK_ERROR_TEXT,
  envEnabled,
  envSeconds,
  errorText,
} from '../envHelpers.js';
import type { MemoryAndBystanderContext } from '../memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from '../toolsAndGovernance.js';
import type { CardDeliveryContext } from './cardDelivery.js';

export const QUEUE_CANCELLED_TEXT = '这条问题已按 /stop 取消，没有执行。';

export interface TurnExecutionDeps {
  configCenter: DynamicConfigCenter;
  groupDirectory: DrizzleGroupDirectory;
  runControl: RunControlRegistry;
  metrics: MetricsRegistry;
  logger: HarnessLogger;
  tools: ToolsAndGovernanceContext;
  memory: MemoryAndBystanderContext;
  jobStore: AgentJobStore;
  delivery: CardDeliveryContext;
  getCommandRouter: () => CommandRouter;
  onBystanderGroupDiscovered: (conversationId: string) => void;
}

export interface TurnExecutionContext {
  refreshLoadMetrics: () => void;
  markQueued: (streamer: CardStreamer, run: BeginRunResult) => void;
  snapshotTestcaseWorkspace: (
    message: InboundMessage,
  ) => Promise<TestcaseWorkspaceSnapshot | null>;
  enrichMessageInTurn: (
    message: InboundMessage,
    signal: AbortSignal,
  ) => Promise<InboundMessage>;
  acquireMessageDelivery: (
    message: InboundMessage,
    source: 'stream' | 'dws',
  ) => Promise<
    | { kind: 'not_required' }
    | { kind: 'acquired'; lease: MessageDeliveryLease }
    | { kind: 'suppressed' }
    | { kind: 'unavailable' }
  >;
  handleIncoming: (
    message: InboundMessage,
    options?: { bypassDeliveryArbiter?: boolean },
  ) => Promise<void>;
}

export function createTurnExecutor(
  deps: TurnExecutionDeps,
): TurnExecutionContext {
  const {
    configCenter,
    groupDirectory,
    runControl,
    metrics,
    logger,
    tools,
    memory,
    jobStore,
    delivery,
    getCommandRouter,
    onBystanderGroupDiscovered,
  } = deps;

  const asyncReactEnabled = envEnabled(process.env.ASYNC_REACT_ENABLED, false);
  const asyncHandoffMs = asyncReactEnabled
    ? envSeconds(process.env.ASYNC_REACT_THRESHOLD_SECONDS, 25) * 1_000
    : 0;
  const backpressureToBackground = envEnabled(
    process.env.BACKPRESSURE_TO_BACKGROUND,
    true,
  );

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
    const activationGeneration =
      await delivery.captureGroupActivationGeneration(message);
    const mention = replyMention(message, proactive);
    const streamer = startedStreamer ?? delivery.createStreamer(message, { mention });
    const collector = new TraceCollector();
    const emit = (event: AgentStreamEvent): void => {
      collector.handle(event);
      streamer.handle(event);
      recordStreamEventMetrics(metrics, event);
    };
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
          (await delivery.deliverFallbackText(
            message,
            QUEUE_CANCELLED_TEXT,
            proactive,
            deliveryLease,
          ));
        if (delivered) deliveredReplyText = QUEUE_CANCELLED_TEXT;
        return;
      }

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
          (await delivery.deliverFallbackText(
            message,
            QUEUE_CANCELLED_TEXT,
            proactive,
            deliveryLease,
          ));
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
              const delivered = await delivery.replyTo(effective, text, proactive, {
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
            (await delivery.deliverFallbackText(
              effective,
              handoffText,
              proactive,
              deliveryLease,
            ));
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
        const sentAsDoc = await delivery.tryDeliverOverflowDocument(
          effective,
          streamer.fullAnswerText(),
          deliveryLease,
        );
        if (
          sentAsDoc ||
          (await delivery.deliverFallbackText(
            effective,
            overflow,
            proactive,
            deliveryLease,
          ))
        ) {
          delivered = true;
        }
      }
      await delivery.recordTrace(collector, effective, result, proactive);
      if (
        result &&
        !streamer.isAvailable &&
        result.answer &&
        (await delivery.deliverFallbackText(
          effective,
          result.answer,
          proactive,
          deliveryLease,
        ))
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
          (await delivery.deliverFallbackText(
            message,
            QUEUE_CANCELLED_TEXT,
            proactive,
            deliveryLease,
          ));
        if (delivered) deliveredReplyText = QUEUE_CANCELLED_TEXT;
        return;
      }
      logger.error(
        { messageId: message.messageId, error: errorText(error) },
        'turn failed',
      );
      streamer.handle({ type: 'error', message: FALLBACK_ERROR_TEXT });
      await streamer.finish();
      await delivery.recordTrace(collector, message, EMPTY_RESULT, proactive);
      const delivered =
        streamer.isAvailable ||
        (await delivery.deliverFallbackText(
          message,
          FALLBACK_ERROR_TEXT,
          proactive,
          deliveryLease,
        ));
      if (delivered) deliveredReplyText = FALLBACK_ERROR_TEXT;
    } finally {
      if (deliveredReplyText.trim() || notifiedReplyText.trim()) {
        await deliveryLease?.markDelivered();
        await delivery.recordGroupActivationReply(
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
          onBystanderGroupDiscovered(message.conversationId);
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
    const deliveryResult = options.bypassDeliveryArbiter
      ? ({ kind: 'not_required' } as const)
      : await acquireMessageDelivery(message, 'stream');
    if (deliveryResult.kind === 'suppressed') {
      logger.info(
        { messageId: message.messageId },
        'stream message delivery already owned by another ingress',
      );
      return;
    }
    const deliveryLease =
      deliveryResult.kind === 'acquired' ? deliveryResult.lease : undefined;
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
          await delivery.replyTo(message, MENTION_ONLY_FALLBACK_REPLY, false, {
            deliveryLease,
          });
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
      if (
        await getCommandRouter().tryHandle(
          message,
          deliveryLease ? () => deliveryLease.verify() : undefined,
          deliveryLease
            ? async () => {
                await deliveryLease.markDelivered();
              }
            : undefined,
        )
      ) {
        return;
      }

      const run = runControl.begin(message);
      runControl.remember(message);
      refreshLoadMetrics();
      try {
        delivery.emotionReplier.mark(message);
        const streamer = delivery.createStreamer(message, {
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
        void delivery.emotionReplier.clear(message);
      }
    } finally {
      await deliveryLease?.release();
    }
  }

  return {
    refreshLoadMetrics,
    markQueued,
    snapshotTestcaseWorkspace,
    enrichMessageInTurn,
    acquireMessageDelivery,
    handleIncoming,
  };
}
