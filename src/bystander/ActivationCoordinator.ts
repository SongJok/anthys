import type { GroupTranscriptBuffer } from './GroupTranscriptBuffer.js';
import { toTranscriptEntry } from './GroupTranscriptBuffer.js';
import type { ActivationDecisionRecord } from './ActivationDecisionLog.js';
import {
  type ActivationGuard,
  type ActivationGuardTicket,
} from './ActivationGuard.js';
import {
  ActivationJudge,
  type ActivationJudgeInput,
  type ActivationVerdict,
} from './ActivationJudge.js';
import {
  type GroupActivationRegistry,
  type GroupActivationState,
} from './GroupActivationRegistry.js';
import {
  DEFAULT_ACTIVATION_CONFIDENCE,
  DEFAULT_ACTIVATION_DEBOUNCE_MS,
  DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS,
  DEFAULT_ACTIVATION_REPLY_LOCK_SECONDS,
  isActivationEnabled,
  isQaModeActive,
  type GroupBystanderPolicy,
  type TranscriptEntry,
} from '../types/bystander-and-memory.js';
import type { InboundMessage } from '../types/core.js';

const REPLY_LOCK_WAIT_MS = 30_000;

export interface ActivationReplyResult {
  sent: boolean;
  text?: string;
  deliverySuppressed?: boolean;
  deliveryUnavailable?: boolean;
}

export interface ActivationCoordinatorInput {
  message: InboundMessage;
  policy: GroupBystanderPolicy;
}

export interface ActivationCoordinatorResult {
  handled: boolean;
  reason:
    | 'disabled'
    | 'muted'
    | 'qa_mode'
    | 'not_group'
    | 'empty_message'
    | 'bot_message'
    | 'inactive'
    | 'duplicate'
    | 'stream_handled'
    | 'stale_message'
    | 'context_moved'
    | 'circuit_open'
    | 'budget_exhausted'
    | 'judge_error'
    | 'not_directed'
    | 'no_reply_needed'
    | 'low_confidence'
    | 'shadow_mode'
    | 'reply_locked'
    | 'commit_blocked'
    | 'replied'
    | 'reply_failed';
  verdict?: ActivationVerdict;
}

export interface ActivationCoordinatorOptions {
  registry: GroupActivationRegistry;
  guard: ActivationGuard;
  judge: Pick<ActivationJudge, 'judge'>;
  buffer: GroupTranscriptBuffer;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  isBotSender?: (message: InboundMessage) => boolean;
  refreshPolicy?: (
    conversationId: string,
  ) => Promise<GroupBystanderPolicy | null | undefined>;
  resolveStaffId?: (message: InboundMessage) => Promise<string | null>;
  onVerdict?: (input: {
    message: InboundMessage;
    verdict: ActivationVerdict;
    threshold: number;
  }) => void;
  onReply?: (input: {
    message: InboundMessage;
    verdict: ActivationVerdict;
  }) => void;
  onOutcome?: (record: ActivationDecisionRecord) => void;
  maxMessageAgeMs?: number;
}

const OBSERVED_OUTCOMES = new Set<ActivationCoordinatorResult['reason']>([
  'replied',
  'shadow_mode',
  'not_directed',
  'no_reply_needed',
  'low_confidence',
  'budget_exhausted',
  'circuit_open',
  'context_moved',
  'judge_error',
  'reply_locked',
  'commit_blocked',
  'reply_failed',
  'stream_handled',
  'stale_message',
]);

export type ActivationReplyHandler = (
  message: InboundMessage,
  verdict: ActivationVerdict,
  activation: GroupActivationState,
  signal: AbortSignal,
  markDeliveryAttempt: () => void,
  resolvedStaffId?: string | null,
) => Promise<ActivationReplyResult>;

export class ActivationCoordinator {
  private readonly registry: GroupActivationRegistry;
  private readonly guard: ActivationGuard;
  private readonly judge: ActivationCoordinatorOptions['judge'];
  private readonly buffer: GroupTranscriptBuffer;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger?: ActivationCoordinatorOptions['logger'];
  private readonly isBotSender?: ActivationCoordinatorOptions['isBotSender'];
  private readonly refreshPolicy?: ActivationCoordinatorOptions['refreshPolicy'];
  private readonly resolveStaffId?: ActivationCoordinatorOptions['resolveStaffId'];
  private readonly onVerdict?: ActivationCoordinatorOptions['onVerdict'];
  private readonly onReply?: ActivationCoordinatorOptions['onReply'];
  private readonly onOutcome?: ActivationCoordinatorOptions['onOutcome'];
  private readonly maxMessageAgeMs: number;

  constructor(options: ActivationCoordinatorOptions) {
    this.registry = options.registry;
    this.guard = options.guard;
    this.judge = options.judge;
    this.buffer = options.buffer;
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.logger = options.logger;
    this.isBotSender = options.isBotSender;
    this.refreshPolicy = options.refreshPolicy;
    this.resolveStaffId = options.resolveStaffId;
    this.onVerdict = options.onVerdict;
    this.onReply = options.onReply;
    this.onOutcome = options.onOutcome;
    this.maxMessageAgeMs = Math.max(
      1_000,
      Math.trunc(options.maxMessageAgeMs ?? 30_000),
    );
  }

  public async handle(
    input: ActivationCoordinatorInput,
    reply: ActivationReplyHandler,
  ): Promise<ActivationCoordinatorResult> {
    const res = await this.runHandle(input, reply);
    this.observeOutcome(input.message, input.policy, res);
    return res;
  }

  private async runHandle(
    input: ActivationCoordinatorInput,
    reply: ActivationReplyHandler,
  ): Promise<ActivationCoordinatorResult> {
    const { message, policy } = input;
    if (!isActivationEnabled(policy)) return this.result('disabled');
    if (!policy.bystanderEnabled || !policy.proactiveReplyEnabled) {
      return this.result('muted');
    }
    if (isQaModeActive(policy, this.now())) {
      return this.result('qa_mode');
    }
    if (message.conversationType !== '2' || message.isAtBot) {
      return this.result('not_group');
    }
    if (this.isBotSender?.(message)) return this.result('bot_message');
    if (!message.text.trim()) return this.result('empty_message');

    this.buffer.configure(message.conversationId, policy.slidingWindowSize);
    this.buffer.append(toTranscriptEntry(message));
    let ticket: ActivationGuardTicket | null = null;
    let deliveryMayHaveOccurred = false;

    try {
      ticket = await this.guard.begin(message);
      if (!ticket) return this.result('duplicate');
      const now = this.now();
      if (
        message.timestamp > 0 &&
        now - message.timestamp > this.maxMessageAgeMs
      ) {
        await this.guard.finish(ticket, 'SUPPRESSED');
        return this.result('stale_message');
      }
      if (await this.guard.isStreamHandled(message.messageId)) {
        await this.guard.finish(ticket, 'SUPPRESSED');
        return this.result('stream_handled');
      }
      const initial = await this.registry.getActive(message.conversationId);
      if (!initial) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('inactive');
      }
      if (!this.registry.canReply(initial, policy)) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('budget_exhausted', undefined, false);
      }
      if (this.guard.isJudgeCircuitOpen(message.conversationId)) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('circuit_open');
      }

      const debounceMs = Math.max(
        0,
        Math.trunc(
          policy.activationDebounceMs ?? DEFAULT_ACTIVATION_DEBOUNCE_MS,
        ),
      );
      if (debounceMs > 0) await this.sleep(debounceMs);
      const recent = this.buffer.recent(message.conversationId);
      if (recent.at(-1)?.messageId !== message.messageId) {
        await this.guard.finish(ticket, 'SUPPRESSED');
        return this.result('context_moved');
      }
      const activation = await this.registry.getActive(
        message.conversationId,
      );
      if (!activation) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('inactive');
      }
      const effectiveMessage = this.hydrateQuotedMessage(message, recent);
      await this.guard.markJudging(ticket);
      let verdict: ActivationVerdict;
      try {
        verdict = await this.judge.judge(
          {
            conversationId: effectiveMessage.conversationId,
            current: toTranscriptEntry(effectiveMessage),
            window: recent,
            activation,
            ...(effectiveMessage.quotedMessage
              ? { quotedMessage: effectiveMessage.quotedMessage }
              : {}),
          } satisfies ActivationJudgeInput,
          policy.activationJudgeTimeoutMs ??
            DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS,
          policy.activationModelRole ?? 'proactive',
        );
      } catch (error) {
        this.guard.recordJudgeFailure(message.conversationId);
        await this.guard.finish(ticket, 'FAILED');
        this.logger?.warn(
          {
            conversationId: message.conversationId,
            messageId: message.messageId,
            error: error instanceof Error ? error.message : String(error),
          },
          'activation judge failed; falling back to existing bystander triage',
        );
        return this.result('judge_error');
      }
      this.guard.recordJudgeSuccess(message.conversationId);
      const judgedAt = this.now();
      this.observeVerdict(message, verdict, policy);
      if (await this.guard.isStreamHandled(message.messageId)) {
        await this.guard.finish(ticket, 'SUPPRESSED');
        return this.result('stream_handled', verdict);
      }

      const threshold = Math.min(
        1,
        Math.max(
          0,
          policy.activationConfidence ?? DEFAULT_ACTIVATION_CONFIDENCE,
        ),
      );
      if (!verdict.directed) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('not_directed', verdict);
      }
      if (!verdict.needsReply) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('no_reply_needed', verdict);
      }
      if (verdict.confidence < threshold) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('low_confidence', verdict);
      }
      if (policy.activationShadowMode === true) {
        await this.guard.finish(ticket, 'SILENT');
        return this.result('shadow_mode', verdict);
      }

      const lockOwner = ticket.owner;
      const lockSeconds = Math.max(
        1,
        Math.trunc(
          policy.activationReplyLockSeconds ??
            DEFAULT_ACTIVATION_REPLY_LOCK_SECONDS,
        ),
      );
      const lockDeadline = this.now() + REPLY_LOCK_WAIT_MS;
      let locked = false;
      while (!locked) {
        locked = await this.guard.acquireReplyLock(
          message.conversationId,
          lockOwner,
          lockSeconds,
        );
        if (locked || this.now() >= lockDeadline) break;
        await this.sleep(Math.min(250, Math.max(1, lockDeadline - this.now())));
      }
      if (!locked) {
        await this.guard.finish(ticket, 'SUPPRESSED');
        return this.result('reply_locked', verdict);
      }
      const renewalIntervalMs = Math.max(
        250,
        Math.floor((lockSeconds * 1_000) / 3),
      );
      const replyAbort = new AbortController();
      const renewalTimer = setInterval(() => {
        void this.guard
          .renewReplyLock(message.conversationId, lockOwner, lockSeconds)
          .then(
            (renewed) => {
              if (!renewed) replyAbort.abort();
            },
            () => replyAbort.abort(),
          );
      }, renewalIntervalMs);
      renewalTimer.unref?.();
      let streamWatchChecking = false;
      const streamWatchTimer = setInterval(() => {
        if (streamWatchChecking || replyAbort.signal.aborted) return;
        streamWatchChecking = true;
        void this.guard
          .isStreamHandled(message.messageId)
          .then((handled) => {
            if (handled) replyAbort.abort();
          })
          .catch(() => undefined)
          .finally(() => {
            streamWatchChecking = false;
          });
      }, 1_000);
      streamWatchTimer.unref?.();
      try {
        if (
          this.buffer.recent(message.conversationId).at(-1)?.messageId !==
          message.messageId
        ) {
          await this.guard.finish(ticket, 'SUPPRESSED');
          return this.result('context_moved', verdict);
        }
        let currentPolicy =
          (await this.refreshPolicy?.(message.conversationId)) ?? policy;
        const preResolveDisabled = this.checkPolicyDisabledReason(currentPolicy);
        if (preResolveDisabled) {
          await this.guard.finish(ticket, 'SILENT');
          return this.result(preResolveDisabled, verdict);
        }
        const commit = await this.guard.verifyCommit({
          ticket,
          qaModeEnabled: currentPolicy.qaModeEnabled === true,
          qaModeExpiresAt: currentPolicy.qaModeExpiresAt,
          activation: await this.registry.getActive(
            message.conversationId,
          ),
          activationVersion: activation.version,
          activationGeneration: activation.generation,
          judgedAt,
          policy: currentPolicy,
          lockOwner,
          replyLockSeconds: lockSeconds,
        });
        if (!commit.ok) {
          await this.guard.finish(ticket, 'SUPPRESSED');
          return this.mapCommitBlockedReason(commit.reason, verdict);
        }
        const targetStaffId = await this.resolveTargetStaffId(message);
        currentPolicy =
          (await this.refreshPolicy?.(message.conversationId)) ?? currentPolicy;
        const preSendDisabled = this.checkPolicyDisabledReason(currentPolicy);
        if (preSendDisabled) {
          await this.guard.finish(ticket, 'SILENT');
          return this.result(preSendDisabled, verdict);
        }
        const finalCommit = await this.guard.verifyCommit({
          ticket,
          qaModeEnabled: currentPolicy.qaModeEnabled === true,
          qaModeExpiresAt: currentPolicy.qaModeExpiresAt,
          activation: await this.registry.getActive(message.conversationId),
          activationVersion: activation.version,
          activationGeneration: activation.generation,
          judgedAt,
          policy: currentPolicy,
          lockOwner,
          replyLockSeconds: lockSeconds,
        });
        if (!finalCommit.ok) {
          await this.guard.finish(ticket, 'SUPPRESSED');
          return this.mapCommitBlockedReason(finalCommit.reason, verdict);
        }
        if (replyAbort.signal.aborted) {
          await this.guard.finish(ticket, 'SUPPRESSED');
          return this.result('commit_blocked', verdict);
        }
        if (await this.guard.isStreamHandled(message.messageId)) {
          await this.guard.finish(ticket, 'SUPPRESSED');
          return this.result('stream_handled', verdict);
        }
        let response: ActivationReplyResult;
        try {
          response = await reply(
            effectiveMessage,
            verdict,
            activation,
            replyAbort.signal,
            () => {
              deliveryMayHaveOccurred = true;
            },
            targetStaffId,
          );
        } catch (error) {
          await this.guard.finish(ticket, 'FAILED');
          this.logger?.warn(
            {
              conversationId: message.conversationId,
              messageId: message.messageId,
              error: error instanceof Error ? error.message : String(error),
            },
            'activation reply failed',
          );
          return this.result('reply_failed', verdict, deliveryMayHaveOccurred);
        }
        if (response.deliverySuppressed) {
          await this.guard.finish(ticket, 'SUPPRESSED');
          return this.result('stream_handled', verdict);
        }
        if (response.deliveryUnavailable) {
          await this.guard.finish(ticket, 'FAILED');
          return this.result('reply_failed', verdict, false);
        }
        if (!response.sent) {
          await this.guard.finish(ticket, 'SILENT');
          if (!deliveryMayHaveOccurred) {
            const latestPolicy =
              (await this.refreshPolicy?.(message.conversationId)) ??
              currentPolicy;
            if (isQaModeActive(latestPolicy, this.now())) {
              return this.result('reply_failed', verdict, false);
            }
          }
          return this.result('reply_failed', verdict);
        }
        this.observeReply(message, verdict);
        currentPolicy =
          (await this.refreshPolicy?.(message.conversationId)) ?? currentPolicy;
        const postSendDisabled = this.checkPolicyDisabledReason(currentPolicy);
        if (postSendDisabled) {
          await this.guard.finish(ticket, 'REPLIED');
          return this.result(postSendDisabled, verdict, true);
        }
        const committedActivation = await this.registry.getActive(
          message.conversationId,
        );
        if (
          !committedActivation ||
          committedActivation.generation !== activation.generation ||
          !(await this.guard.verifyReplyLock(
            message.conversationId,
            lockOwner,
          ))
        ) {
          await this.guard.finish(ticket, 'REPLIED');
          return this.result('commit_blocked', verdict);
        }
        const committed = await this.registry.recordReply(
          message.conversationId,
          {
            maxReplies: currentPolicy.activationMaxReplies,
            replyWindowSeconds: currentPolicy.activationReplyWindowSeconds,
            ttlSeconds: currentPolicy.activationTtlSeconds,
          },
          {
            replySnippet: response.text,
            targetNick: message.senderNick,
            targetStaffId: targetStaffId ?? undefined,
            expectedGeneration: activation.generation,
          },
        );
        await this.guard.finish(ticket, 'REPLIED');
        if (!committed) {
          return this.result('commit_blocked', verdict);
        }
        this.logger?.info(
          {
            conversationId: message.conversationId,
            messageId: message.messageId,
            confidence: verdict.confidence,
            intent: verdict.intent,
          },
          'activation reply committed',
        );
        return this.result('replied', verdict);
      } finally {
        clearInterval(renewalTimer);
        clearInterval(streamWatchTimer);
        await this.guard.releaseReplyLock(
          message.conversationId,
          lockOwner,
        );
      }
    } catch (error) {
      if (ticket) {
        await this.guard.finish(ticket, 'FAILED').catch(() => undefined);
      }
      this.logger?.warn(
        {
          conversationId: message.conversationId,
          messageId: message.messageId,
          error: error instanceof Error ? error.message : String(error),
        },
        'activation coordinator failed',
      );
      return this.result('reply_failed', undefined, deliveryMayHaveOccurred);
    }
  }

  private hydrateQuotedMessage(
    message: InboundMessage,
    recent: TranscriptEntry[],
  ): InboundMessage {
    const quoted = message.quotedMessage;
    if (!quoted?.messageId) return message;
    if (quoted.text?.trim() && quoted.senderNick?.trim()) return message;
    const matched = recent.find((entry) => entry.messageId === quoted.messageId);
    if (!matched) return message;
    return {
      ...message,
      quotedMessage: {
        ...quoted,
        ...(!quoted.senderStaffId && matched.senderStaffId
          ? { senderStaffId: matched.senderStaffId }
          : {}),
        ...(!quoted.senderNick?.trim() && matched.senderNick.trim()
          ? { senderNick: matched.senderNick }
          : {}),
        ...(!quoted.text?.trim() && matched.text.trim()
          ? { text: matched.text }
          : {}),
      },
    };
  }

  private observeOutcome(
    message: InboundMessage,
    policy: GroupBystanderPolicy,
    res: ActivationCoordinatorResult,
  ): void {
    if (!this.onOutcome) return;
    const shouldRecord =
      OBSERVED_OUTCOMES.has(res.reason) ||
      (res.reason === 'qa_mode' && res.verdict !== undefined);
    if (!shouldRecord) return;
    try {
      const snippet = message.text.replace(/\s+/gu, ' ').trim().slice(0, 120);
      this.onOutcome({
        at: this.now(),
        conversationId: message.conversationId,
        messageId: message.messageId,
        senderNick: message.senderNick,
        messageSnippet: snippet,
        outcome: res.reason,
        handled: res.handled,
        shadow:
          res.reason === 'shadow_mode' ||
          policy.activationShadowMode === true,
        ...(res.verdict
          ? {
              threshold: Math.min(
                1,
                Math.max(
                  0,
                  policy.activationConfidence ?? DEFAULT_ACTIVATION_CONFIDENCE,
                ),
              ),
              verdict: { ...res.verdict },
            }
          : {}),
      });
    } catch {
      // 观测日志失败不影响激活链路
    }
  }

  private async resolveTargetStaffId(
    message: InboundMessage,
  ): Promise<string | null> {
    if (!this.resolveStaffId) {
      return message.cardDeliverUserId || message.senderStaffId || null;
    }
    try {
      return await this.resolveStaffId(message);
    } catch {
      return null;
    }
  }

  private checkPolicyDisabledReason(
    policy: GroupBystanderPolicy,
  ): 'disabled' | 'muted' | 'qa_mode' | null {
    if (!isActivationEnabled(policy)) return 'disabled';
    if (!policy.bystanderEnabled || !policy.proactiveReplyEnabled) {
      return 'muted';
    }
    if (isQaModeActive(policy, this.now())) return 'qa_mode';
    return null;
  }

  private mapCommitBlockedReason(
    reason: string,
    verdict: ActivationVerdict,
  ): ActivationCoordinatorResult {
    if (reason === 'qa_mode') return this.result('qa_mode', verdict);
    if (reason === 'activation_expired') {
      return this.result('inactive', verdict, false);
    }
    if (reason === 'budget_exhausted') {
      return this.result('budget_exhausted', verdict, false);
    }
    return this.result('commit_blocked', verdict);
  }

  private observeReply(
    message: InboundMessage,
    verdict: ActivationVerdict,
  ): void {
    try {
      this.onReply?.({ message, verdict });
    } catch {
      // 指标失败不影响已发送回复的提交
    }
  }

  private observeVerdict(
    message: InboundMessage,
    verdict: ActivationVerdict,
    policy: GroupBystanderPolicy,
  ): void {
    try {
      this.onVerdict?.({
        message,
        verdict,
        threshold:
          policy.activationConfidence ?? DEFAULT_ACTIVATION_CONFIDENCE,
      });
    } catch {
      // 指标失败不影响判官结果
    }
  }

  private result(
    reason: ActivationCoordinatorResult['reason'],
    verdict?: ActivationVerdict,
    handled?: boolean,
  ): ActivationCoordinatorResult {
    return {
      handled:
        handled ??
        (reason !== 'disabled' &&
          reason !== 'muted' &&
          reason !== 'qa_mode' &&
          reason !== 'not_group' &&
          reason !== 'bot_message' &&
          reason !== 'empty_message' &&
          reason !== 'inactive' &&
          reason !== 'judge_error' &&
          reason !== 'circuit_open' &&
          reason !== 'not_directed' &&
          reason !== 'low_confidence' &&
          reason !== 'shadow_mode'),
      ...(verdict ? { verdict } : {}),
      reason,
    };
  }
}
