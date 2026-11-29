import { createHash, randomUUID } from 'node:crypto';
import type { SharedStateStore } from '../cluster/SharedStateStore.js';
import {
  DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS,
  isQaModeActive,
  type GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import type { InboundMessage } from '../types/core.js';
import type {
  ActivationReplyLimits,
  GroupActivationRegistry,
  GroupActivationState,
} from './GroupActivationRegistry.js';

export type ActivationProcessStatus =
  | 'RECEIVED'
  | 'JUDGING'
  | 'REPLIED'
  | 'SILENT'
  | 'FAILED'
  | 'SUPPRESSED';

export type ActivationMessageSource = 'stream' | 'dws' | 'unknown';

export interface ActivationGuardTicket {
  key: string;
  owner: string;
  conversationId: string;
  messageId: string;
  source: ActivationMessageSource;
}

export interface ActivationGuardEvent {
  type:
    | 'deduplicated'
    | 'duplicate_fingerprint'
    | 'lock_busy'
    | 'commit_stale'
    | 'commit_blocked'
    | 'circuit_open'
    | 'judge_failed';
  conversationId: string;
  messageId?: string;
  reason?: string;
}

export interface ActivationGuardOptions {
  sharedState?: SharedStateStore;
  registry: GroupActivationRegistry;
  now?: () => number;
  logger?: {
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  onEvent?: (event: ActivationGuardEvent) => void;
  dedupeTtlSeconds?: number;
  circuitFailureThreshold?: number;
  circuitWindowSeconds?: number;
  circuitOpenSeconds?: number;
}

interface ProcessState {
  conversationId: string;
  messageId: string;
  source: ActivationMessageSource;
  owner: string;
  status: ActivationProcessStatus;
  updatedAt: number;
}

interface FingerprintState {
  source: ActivationMessageSource;
  messageId: string;
  messageTimestamp?: number;
  updatedAt: number;
}

export interface ActivationCommitInput {
  ticket: ActivationGuardTicket;
  qaModeEnabled: boolean;
  qaModeExpiresAt?: number | null;
  activation: GroupActivationState | null;
  activationVersion: number;
  activationGeneration: number;
  judgedAt: number;
  policy: GroupBystanderPolicy;
  lockOwner: string;
  replyLockSeconds: number;
}

export interface ActivationCommitResult {
  ok: boolean;
  reason:
    | 'qa_mode'
    | 'activation_expired'
    | 'activation_changed'
    | 'budget_exhausted'
    | 'ticket_stale'
    | 'lock_lost'
    | 'judge_stale'
    | 'ok';
}

const PROCESS_PREFIX = 'activation:process:';
const FINGERPRINT_PREFIX = 'activation:fingerprint:';
const LOCK_PREFIX = 'activation:reply-lock:';
const DEFAULT_CIRCUIT_THRESHOLD = 3;
const DEFAULT_CIRCUIT_WINDOW_SECONDS = 60;
const DEFAULT_CIRCUIT_OPEN_SECONDS = 60;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalize(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function messageSource(message: InboundMessage): ActivationMessageSource {
  const raw = String(message.rawPayload.source ?? '').toLowerCase();
  if (raw.includes('dws')) return 'dws';
  if (message.isAtBot || raw.includes('stream')) return 'stream';
  return 'unknown';
}

function isProcessState(value: unknown): value is ProcessState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const state = value as Partial<ProcessState>;
  return (
    typeof state.conversationId === 'string' &&
    typeof state.messageId === 'string' &&
    (state.source === 'stream' ||
      state.source === 'dws' ||
      state.source === 'unknown') &&
    typeof state.owner === 'string' &&
    typeof state.status === 'string' &&
    typeof state.updatedAt === 'number'
  );
}

function isFingerprintState(value: unknown): value is FingerprintState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const state = value as Partial<FingerprintState>;
  return (
    (state.source === 'stream' ||
      state.source === 'dws' ||
      state.source === 'unknown') &&
    typeof state.messageId === 'string' &&
    state.messageId.length > 0 &&
    typeof state.updatedAt === 'number'
  );
}

export class ActivationGuard {
  private readonly sharedState?: SharedStateStore;
  private readonly registry: GroupActivationRegistry;
  private readonly now: () => number;
  private readonly logger?: ActivationGuardOptions['logger'];
  private readonly onEvent?: ActivationGuardOptions['onEvent'];
  private readonly dedupeTtlSeconds: number;
  private readonly localProcesses = new Map<
    string,
    { state: ProcessState; expiresAt: number }
  >();
  private readonly localClaims = new Map<string, number>();
  private readonly localFingerprints = new Map<string, FingerprintState>();
  private readonly localStreamHandled = new Map<string, number>();
  private readonly localLocks = new Map<string, { owner: string; expiresAt: number }>();
  private readonly circuits = new Map<
    string,
    { failures: number; windowStartedAt: number; openUntil: number }
  >();
  private readonly circuitFailureThreshold: number;
  private readonly circuitWindowSeconds: number;
  private readonly circuitOpenSeconds: number;
  private lastSweepAt = 0;

  constructor(options: ActivationGuardOptions) {
    this.sharedState = options.sharedState;
    this.registry = options.registry;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    this.onEvent = options.onEvent;
    this.dedupeTtlSeconds = Math.max(
      60,
      Math.trunc(options.dedupeTtlSeconds ?? 900),
    );
    this.circuitFailureThreshold = Math.max(
      1,
      Math.trunc(
        options.circuitFailureThreshold ?? DEFAULT_CIRCUIT_THRESHOLD,
      ),
    );
    this.circuitWindowSeconds = Math.max(
      1,
      Math.trunc(
        options.circuitWindowSeconds ?? DEFAULT_CIRCUIT_WINDOW_SECONDS,
      ),
    );
    this.circuitOpenSeconds = Math.max(
      1,
      Math.trunc(options.circuitOpenSeconds ?? DEFAULT_CIRCUIT_OPEN_SECONDS),
    );
    this.lastSweepAt = this.now();
  }

  public async begin(
    message: InboundMessage,
  ): Promise<ActivationGuardTicket | null> {
    const conversationId = message.conversationId.trim();
    const messageId = message.messageId.trim();
    if (!conversationId || !messageId) return null;
    this.sweepLocal();
    const source = messageSource(message);
    const owner = `${process.pid}-${randomUUID()}`;
    const key = `${PROCESS_PREFIX}${digest(`${conversationId}\0${messageId}`)}`;
    const state: ProcessState = {
      conversationId,
      messageId,
      source,
      owner,
      status: 'RECEIVED',
      updatedAt: this.now(),
    };
    const claimed = await this.claimJsonWithFallback(
      key,
      state,
      this.dedupeTtlSeconds,
    );
    if (!claimed) {
      this.emit('deduplicated', conversationId, messageId, 'exact messageId');
      return null;
    }
    if (!this.sharedState) {
      this.localProcesses.set(key, {
        state,
        expiresAt: this.now() + this.dedupeTtlSeconds * 1_000,
      });
    }
    const ticket: ActivationGuardTicket = {
      key,
      owner,
      conversationId,
      messageId,
      source,
    };

    const duplicate = await this.claimCrossSourceFingerprint(message, source);
    if (duplicate) {
      await this.finish(ticket, 'SUPPRESSED');
      this.emit(
        'duplicate_fingerprint',
        conversationId,
        messageId,
        duplicate,
      );
      return null;
    }
    return ticket;
  }

  public async claimMessageId(messageId: string): Promise<boolean> {
    const id = messageId.trim();
    if (!id) return false;
    this.sweepLocal();
    return this.claim(`${PROCESS_PREFIX}ingress:${digest(id)}`, this.dedupeTtlSeconds);
  }

  public markStreamHandled(messageId: string): void {
    const id = messageId.trim();
    if (!id) return;
    this.sweepLocal();
    this.localStreamHandled.set(
      id,
      this.now() + this.dedupeTtlSeconds * 1_000,
    );
  }

  public async isStreamHandled(messageId: string): Promise<boolean> {
    const id = messageId.trim();
    if (!id) return false;
    const localUntil = this.localStreamHandled.get(id);
    if (localUntil !== undefined) {
      if (localUntil > this.now()) return true;
      this.localStreamHandled.delete(id);
    }
    if (!this.sharedState) return false;
    try {
      return (
        (await this.sharedState.getJson<Record<string, unknown>>(
          `stream:${id}`,
        )) !== null
      );
    } catch (error) {
      this.warn('failed to read shared stream dedupe state', error, {
        messageId: id,
      });
      return true;
    }
  }

  public async markJudging(ticket: ActivationGuardTicket): Promise<void> {
    const state = await this.readProcess(ticket.key);
    if (!state || state.owner !== ticket.owner || state.status !== 'RECEIVED') {
      return;
    }
    await this.writeProcess(ticket.key, {
      ...state,
      status: 'JUDGING',
      updatedAt: this.now(),
    });
  }

  public async finish(
    ticket: ActivationGuardTicket,
    status: Exclude<ActivationProcessStatus, 'RECEIVED' | 'JUDGING'>,
  ): Promise<void> {
    const state = await this.readProcess(ticket.key);
    if (!state || state.owner !== ticket.owner) return;
    if (state.status === 'REPLIED' || state.status === 'SUPPRESSED') return;
    await this.writeProcess(ticket.key, {
      ...state,
      status,
      updatedAt: this.now(),
    });
  }

  public isJudgeCircuitOpen(conversationId: string): boolean {
    const circuit = this.circuits.get(conversationId);
    return Boolean(circuit && circuit.openUntil > this.now());
  }

  public recordJudgeSuccess(conversationId: string): void {
    this.circuits.delete(conversationId);
  }

  public recordJudgeFailure(conversationId: string): void {
    const now = this.now();
    const current = this.circuits.get(conversationId);
    const windowExpired =
      !current ||
      now - current.windowStartedAt >= this.circuitWindowSeconds * 1000;
    const failures = windowExpired ? 1 : current.failures + 1;
    const shouldOpen = failures >= this.circuitFailureThreshold;
    this.circuits.set(conversationId, {
      failures,
      windowStartedAt: windowExpired ? now : current.windowStartedAt,
      openUntil: shouldOpen ? now + this.circuitOpenSeconds * 1000 : 0,
    });
    if (shouldOpen) {
      this.emit('circuit_open', conversationId, undefined, `${failures} failures`);
    }
  }

  public async acquireReplyLock(
    conversationId: string,
    owner: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const key = this.lockKey(conversationId);
    const now = this.now();
    const seconds = Math.max(1, Math.trunc(ttlSeconds));
    if (this.sharedState) {
      if (!this.sharedState.claimJson || !this.sharedState.renewClaim) {
        this.emit('lock_busy', conversationId, undefined, 'shared lock unsupported');
        return false;
      }
      try {
        const claimed = await this.sharedState.claimJson(
          key,
          { owner },
          seconds,
        );
        if (!claimed) {
          this.emit('lock_busy', conversationId, undefined, owner);
        }
        return claimed;
      } catch (error) {
        this.warn('shared activation lock claim failed', error, { key });
        this.emit('lock_busy', conversationId, undefined, 'shared lock unavailable');
        return false;
      }
    }
    const claimed = await this.claim(key, seconds);
    if (!claimed) {
      this.emit('lock_busy', conversationId, undefined, owner);
      return false;
    }
    this.localLocks.set(key, { owner, expiresAt: now + seconds * 1_000 });
    return true;
  }

  public async releaseReplyLock(
    conversationId: string,
    owner: string,
  ): Promise<void> {
    const key = this.lockKey(conversationId);
    if (this.sharedState) {
      await this.sharedState.releaseClaim?.(key, owner);
      return;
    }
    const current = this.localLocks.get(key);
    if (current?.owner === owner && current.expiresAt > this.now()) {
      this.localLocks.delete(key);
      this.localClaims.delete(key);
    }
  }

  public async verifyReplyLock(
    conversationId: string,
    owner: string,
  ): Promise<boolean> {
    const lock = await this.readLock(conversationId);
    return lock?.owner === owner;
  }

  public async renewReplyLock(
    conversationId: string,
    owner: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const key = this.lockKey(conversationId);
    const seconds = Math.max(1, Math.trunc(ttlSeconds));
    if (this.sharedState) {
      if (!this.sharedState.renewClaim) return false;
      try {
        return await this.sharedState.renewClaim(key, owner, seconds);
      } catch (error) {
        this.warn('failed to renew shared activation reply lock', error, {
          conversationId,
        });
        return false;
      }
    }
    const current = this.localLocks.get(key);
    if (!current || current.owner !== owner || current.expiresAt <= this.now()) {
      return false;
    }
    current.expiresAt = this.now() + seconds * 1_000;
    this.localClaims.set(key, current.expiresAt);
    return true;
  }

  public async verifyCommit(
    input: ActivationCommitInput,
  ): Promise<ActivationCommitResult> {
    if (
      isQaModeActive(
        {
          qaModeEnabled: input.qaModeEnabled,
          qaModeExpiresAt: input.qaModeExpiresAt ?? undefined,
        },
        this.now(),
      )
    ) {
      return this.blocked('qa_mode', input.ticket);
    }
    if (!input.activation || input.activation.expiresAt <= this.now()) {
      return this.blocked('activation_expired', input.ticket);
    }
    if (
      input.activation.version !== input.activationVersion ||
      input.activation.generation !== input.activationGeneration
    ) {
      return this.blocked('activation_changed', input.ticket);
    }
    if (
      !this.registry.canReply(input.activation, {
        maxReplies: input.policy.activationMaxReplies,
        replyWindowSeconds: input.policy.activationReplyWindowSeconds,
      })
    ) {
      return this.blocked('budget_exhausted', input.ticket);
    }
    const process = await this.readProcess(input.ticket.key);
    if (
      !process ||
      process.owner !== input.ticket.owner ||
      process.status !== 'JUDGING'
    ) {
      return this.blocked('ticket_stale', input.ticket);
    }
    if (
      this.now() - input.judgedAt >
      Math.max(
        5_000,
        (input.policy.activationJudgeTimeoutMs ??
          DEFAULT_ACTIVATION_JUDGE_TIMEOUT_MS) + 2_000,
      )
    ) {
      return this.blocked('judge_stale', input.ticket);
    }
    const lock = await this.readLock(input.ticket.conversationId);
    if (lock?.owner !== input.lockOwner) return this.blocked('lock_lost', input.ticket);
    return { ok: true, reason: 'ok' };
  }

  private blocked(
    reason: Exclude<ActivationCommitResult['reason'], 'ok'>,
    ticket?: ActivationGuardTicket,
  ): ActivationCommitResult {
    this.emit(
      'commit_blocked',
      ticket?.conversationId ?? '',
      ticket?.messageId,
      reason,
    );
    return { ok: false, reason };
  }

  private async claimCrossSourceFingerprint(
    message: InboundMessage,
    source: ActivationMessageSource,
  ): Promise<string | null> {
    if (source === 'unknown') return null;
    const bucketMs = 3_000;
    const bucket = Math.floor(message.timestamp / bucketMs);
    const offset = ((message.timestamp % bucketMs) + bucketMs) % bucketMs;
    const fingerprintKey = (targetBucket: number): string =>
      `${FINGERPRINT_PREFIX}${digest(
        `${message.conversationId}\0${normalize(message.senderNick)}\0${normalize(message.text)}\0${targetBucket}`,
      )}`;
    const matchOpposite = (
      existing: FingerprintState | null,
      checkDelta: boolean,
    ): string | null => {
      if (
        existing &&
        existing.source !== 'unknown' &&
        existing.source !== source &&
        existing.messageId !== message.messageId &&
        (!checkDelta ||
          existing.messageTimestamp === undefined ||
          Math.abs(message.timestamp - existing.messageTimestamp) < bucketMs)
      ) {
        return `${existing.source}:${existing.messageId}`;
      }
      return null;
    };
    const neighborBucket = offset < bucketMs / 2 ? bucket - 1 : bucket + 1;
    const neighborMatch = matchOpposite(
      await this.readFingerprint(fingerprintKey(neighborBucket)),
      true,
    );
    if (neighborMatch) return neighborMatch;

    const key = fingerprintKey(bucket);
    const value: FingerprintState = {
      source,
      messageId: message.messageId,
      messageTimestamp: message.timestamp,
      updatedAt: this.now(),
    };
    if (!(await this.claimJsonWithFallback(key, value, 10))) {
      return matchOpposite(await this.readFingerprint(key), false);
    }
    if (!this.sharedState) {
      this.localFingerprints.set(key, value);
    }
    return null;
  }

  private async readFingerprint(
    key: string,
  ): Promise<FingerprintState | null> {
    if (!this.sharedState) {
      const value = this.localFingerprints.get(key);
      if (!value || value.updatedAt + 10_000 <= this.now()) {
        this.localFingerprints.delete(key);
        return null;
      }
      return value;
    }
    try {
      const value = await this.sharedState.getJson<unknown>(key);
      return isFingerprintState(value) ? value : null;
    } catch (error) {
      this.warn('failed to read activation fingerprint', error, {});
      return null;
    }
  }

  private async claimJsonWithFallback(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (this.sharedState) {
      if (this.sharedState.claimJson) {
        try {
          return await this.sharedState.claimJson(key, value, ttlSeconds);
        } catch (error) {
          this.warn('shared activation claim failed; rejecting message', error, {
            key,
          });
          throw error;
        }
      }
      const claimed = await this.claim(key, ttlSeconds);
      if (!claimed) return false;
      try {
        await this.sharedState.setJson(key, value, ttlSeconds);
      } catch (error) {
        this.warn('failed to persist shared activation claim payload', error, {
          key,
        });
      }
      return true;
    }
    return this.claim(key, ttlSeconds);
  }

  private async claim(key: string, ttlSeconds: number): Promise<boolean> {
    if (this.sharedState) {
      try {
        return await this.sharedState.claim(key, ttlSeconds);
      } catch (error) {
        this.warn('shared activation claim failed; rejecting message', error, {
          key,
        });
        throw error;
      }
    }
    const expiresAt = this.localClaims.get(key);
    if (expiresAt !== undefined && expiresAt > this.now()) return false;
    if (expiresAt !== undefined) this.localClaims.delete(key);
    this.localClaims.set(key, this.now() + Math.max(1, Math.trunc(ttlSeconds)) * 1000);
    return true;
  }

  private async writeProcess(
    key: string,
    value: ProcessState,
  ): Promise<void> {
    if (this.sharedState) {
      try {
        await this.sharedState.setJson(key, value, this.dedupeTtlSeconds);
        return;
      } catch (error) {
        this.warn('failed to persist activation process state', error, { key });
      }
    }
    this.localProcesses.set(key, {
      state: value,
      expiresAt: this.now() + this.dedupeTtlSeconds * 1_000,
    });
  }

  private async readProcess(key: string): Promise<ProcessState | null> {
    if (!this.sharedState) {
      const entry = this.localProcesses.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= this.now()) {
        this.localProcesses.delete(key);
        return null;
      }
      return entry.state;
    }
    try {
      const value = await this.sharedState.getJson<unknown>(key);
      return isProcessState(value) ? value : null;
    } catch (error) {
      this.warn('failed to read activation process state', error, { key });
      const entry = this.localProcesses.get(key);
      return entry && entry.expiresAt > this.now() ? entry.state : null;
    }
  }

  private async readLock(
    conversationId: string,
  ): Promise<{ owner: string } | null> {
    const key = this.lockKey(conversationId);
    if (!this.sharedState) {
      const value = this.localLocks.get(key);
      if (!value || value.expiresAt <= this.now()) {
        this.localLocks.delete(key);
        return null;
      }
      return value;
    }
    try {
      return await this.sharedState.getJson<{ owner: string }>(key);
    } catch {
      return null;
    }
  }

  private sweepLocal(): void {
    const now = this.now();
    if (now - this.lastSweepAt < 60_000) return;
    this.lastSweepAt = now;
    for (const [key, expiresAt] of this.localClaims) {
      if (expiresAt <= now) this.localClaims.delete(key);
    }
    for (const [key, expiresAt] of this.localStreamHandled) {
      if (expiresAt <= now) this.localStreamHandled.delete(key);
    }
    for (const [key, value] of this.localFingerprints) {
      if (value.updatedAt + 10_000 <= now) this.localFingerprints.delete(key);
    }
    for (const [key, entry] of this.localProcesses) {
      if (entry.expiresAt <= now) this.localProcesses.delete(key);
    }
    for (const [key, circuit] of this.circuits) {
      if (
        circuit.openUntil <= now &&
        now - circuit.windowStartedAt >= this.circuitWindowSeconds * 1_000
      ) {
        this.circuits.delete(key);
      }
    }
  }

  private lockKey(conversationId: string): string {
    return `${LOCK_PREFIX}${digest(conversationId)}`;
  }

  private emit(
    type: ActivationGuardEvent['type'],
    conversationId: string,
    messageId?: string,
    reason?: string,
  ): void {
    try {
      this.onEvent?.({ type, conversationId, messageId, reason });
    } catch {
      // 观测失败不能改变消息处理结果
    }
  }

  private warn(
    message: string,
    error: unknown,
    extra: Record<string, unknown>,
  ): void {
    this.logger?.warn(
      {
        ...extra,
        error: error instanceof Error ? error.message : String(error),
      },
      message,
    );
  }
}
