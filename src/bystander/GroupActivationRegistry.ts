import { randomUUID } from 'node:crypto';
import type { SharedStateStore } from '../cluster/SharedStateStore.js';
import {
  DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
  DEFAULT_ACTIVATION_TTL_SECONDS,
} from '../types/bystander-and-memory.js';

export interface GroupActivationState {
  conversationId: string;
  generation: number;
  activatedAt: number;
  expiresAt: number;
  lastTrigger: 'at' | 'reply';
  lastReplyAt?: number;
  lastReplySnippet?: string;
  lastTargetNick?: string;
  lastTargetStaffId?: string;
  lastAtSenderNick?: string;
  lastAtSenderStaffId?: string;
  replyCount: number;
  replyWindowStartedAt: number;
  version: number;
}

export interface ActivationTouchInput {
  source: 'at' | 'reply';
  senderNick?: string;
  senderStaffId?: string;
  replySnippet?: string;
  targetNick?: string;
  targetStaffId?: string;
  expectedGeneration?: number;
}

export interface ActivationReplyLimits {
  maxReplies?: number;
  replyWindowSeconds?: number;
  ttlSeconds?: number;
  activationMaxReplies?: number;
  activationReplyWindowSeconds?: number;
  activationTtlSeconds?: number;
}

export interface GroupActivationRegistryLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface GroupActivationRegistryOptions {
  sharedState?: SharedStateStore;
  ttlSeconds?: number;
  now?: () => number;
  logger?: GroupActivationRegistryLogger;
}

interface SharedLockLease {
  assertOwned(): Promise<void>;
}

interface ActivationGeneration {
  generation: number;
  closed: boolean;
}

interface LoadedGeneration extends ActivationGeneration {
  exists: boolean;
}

const STATE_PREFIX = 'activation:';
const STATE_LOCK_TTL_SECONDS = 15;
const LOCAL_SWEEP_INTERVAL_MS = 60_000;
const LOCK_ACQUIRE_ATTEMPTS = 40;
const LOCK_ACQUIRE_DELAY_MS = 50;

function stateKey(conversationId: string): string {
  return `${STATE_PREFIX}${conversationId}`;
}

function generationKey(conversationId: string): string {
  return `${STATE_PREFIX}generation:${conversationId}`;
}

function isGeneration(value: unknown): value is ActivationGeneration {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Partial<ActivationGeneration>;
  return (
    typeof record.generation === 'number' &&
    Number.isSafeInteger(record.generation) &&
    record.generation >= 0 &&
    typeof record.closed === 'boolean'
  );
}

function snippet(text: string | undefined): string | undefined {
  const value = text?.replace(/\s+/gu, ' ').trim();
  if (!value) return undefined;
  return value.length > 200 ? `${value.slice(0, 200)}…` : value;
}

function isState(value: unknown): value is GroupActivationState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const state = value as Partial<GroupActivationState>;
  return (
    typeof state.conversationId === 'string' &&
    (state.generation === undefined ||
      (Number.isSafeInteger(state.generation) && state.generation >= 0)) &&
    typeof state.activatedAt === 'number' &&
    Number.isFinite(state.activatedAt) &&
    typeof state.expiresAt === 'number' &&
    Number.isFinite(state.expiresAt) &&
    (state.lastTrigger === 'at' || state.lastTrigger === 'reply') &&
    typeof state.replyCount === 'number' &&
    Number.isInteger(state.replyCount) &&
    state.replyCount >= 0 &&
    typeof state.replyWindowStartedAt === 'number' &&
    Number.isFinite(state.replyWindowStartedAt) &&
    typeof state.version === 'number' &&
    Number.isInteger(state.version) &&
    state.version >= 0
  );
}

export class GroupActivationRegistry {
  private readonly sharedState?: SharedStateStore;
  private readonly ttlSeconds: number;
  private readonly now: () => number;
  private readonly logger?: GroupActivationRegistryLogger;
  private readonly local = new Map<string, GroupActivationState>();
  private readonly localGenerations = new Map<string, ActivationGeneration>();
  private readonly queues = new Map<string, Promise<void>>();
  private lastSweepAt = 0;

  constructor(options: GroupActivationRegistryOptions = {}) {
    this.sharedState = options.sharedState;
    this.ttlSeconds = Math.max(
      1,
      Math.trunc(options.ttlSeconds ?? DEFAULT_ACTIVATION_TTL_SECONDS),
    );
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    this.lastSweepAt = this.now();
  }

  public async touch(
    conversationId: string,
    input: ActivationTouchInput,
    ttlSeconds = this.ttlSeconds,
    replyWindowSeconds = DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
  ): Promise<boolean> {
    const id = conversationId.trim();
    if (!id) return false;
    this.sweepLocal();
    const effectiveTtl = Math.max(1, Math.trunc(ttlSeconds));
    return this.serialize(id, () =>
      this.withSharedLock(id, async (lease) => {
        const generation = await this.loadGeneration(id);
        if (
          input.expectedGeneration !== undefined &&
          input.expectedGeneration !== generation.generation
        ) {
          return false;
        }
        const now = this.now();
        const previous = await this.load(id);
        const freshWindow =
          generation.closed || !previous || previous.expiresAt <= now;
        const shouldAdvance =
          generation.closed ||
          (previous !== null && previous.expiresAt <= now) ||
          (previous === null && generation.exists);
        const reopenedGeneration = shouldAdvance
          ? generation.generation + 1
          : generation.generation;
        if (shouldAdvance && !Number.isSafeInteger(reopenedGeneration)) {
          throw new Error('activation generation overflow');
        }
        const windowExpired =
          freshWindow ||
          now - previous.replyWindowStartedAt >=
            Math.max(1, Math.trunc(replyWindowSeconds)) * 1000;
        const base = freshWindow ? null : previous;
        const state: GroupActivationState = {
          conversationId: id,
          generation: reopenedGeneration,
          activatedAt: base?.activatedAt ?? now,
          expiresAt: now + effectiveTtl * 1000,
          lastTrigger: input.source,
          lastReplyAt:
            input.source === 'reply' ? now : base?.lastReplyAt,
          lastReplySnippet:
            input.source === 'reply'
              ? snippet(input.replySnippet)
              : base?.lastReplySnippet,
          lastTargetNick:
            input.source === 'reply'
              ? input.targetNick
              : base?.lastTargetNick,
          lastTargetStaffId:
            input.source === 'reply'
              ? input.targetStaffId
              : base?.lastTargetStaffId,
          lastAtSenderNick:
            input.source === 'at'
              ? input.senderNick
              : base?.lastAtSenderNick,
          lastAtSenderStaffId:
            input.source === 'at'
              ? input.senderStaffId
              : base?.lastAtSenderStaffId,
          replyCount: windowExpired ? 0 : (base?.replyCount ?? 0),
          replyWindowStartedAt: windowExpired
            ? now
            : (base?.replyWindowStartedAt ?? now),
          version: (base?.version ?? 0) + 1,
        };
        await lease.assertOwned();
        if (this.sharedState && (shouldAdvance || !generation.exists)) {
          await this.sharedState.setJson(
            stateKey(id),
            state,
            effectiveTtl + 60,
          );
          await this.persistGeneration(id, {
            generation: reopenedGeneration,
            closed: false,
          });
        } else if (this.sharedState) {
          const persisted = await this.persist(state, effectiveTtl);
          if (!persisted) return false;
        } else {
          this.localGenerations.set(id, {
            generation: reopenedGeneration,
            closed: false,
          });
        }
        this.local.set(id, state);
        this.logger?.info(
          {
            conversationId: id,
            source: input.source,
            expiresAt: state.expiresAt,
            version: state.version,
            generation: state.generation,
          },
          'activation touched',
        );
        return true;
      }),
    );
  }

  public async getActive(
    conversationId: string,
  ): Promise<GroupActivationState | null> {
    const id = conversationId.trim();
    if (!id) return null;
    this.sweepLocal();
    const now = this.now();
    const state = await this.load(id);
    if (!state || state.expiresAt <= now) {
      if (state) this.local.delete(id);
      return null;
    }
    this.local.set(id, state);
    return { ...state };
  }

  public canReply(
    state: GroupActivationState,
    limits: ActivationReplyLimits = {},
  ): boolean {
    const maxReplies = Math.max(
      0,
      Math.trunc(
        ('maxReplies' in limits
          ? limits.maxReplies
          : limits.activationMaxReplies) ?? 0,
      ),
    );
    if (maxReplies === 0) return true;
    const windowSeconds = Math.max(
      1,
      Math.trunc(
        ('replyWindowSeconds' in limits
          ? limits.replyWindowSeconds
          : limits.activationReplyWindowSeconds) ??
          DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
      ),
    );
    const now = this.now();
    if (now - state.replyWindowStartedAt >= windowSeconds * 1000) return true;
    return state.replyCount < maxReplies;
  }

  public async recordReply(
    conversationId: string,
    limits: ActivationReplyLimits = {},
    details: {
      replySnippet?: string;
      targetNick?: string;
      targetStaffId?: string;
      expectedGeneration?: number;
    } = {},
  ): Promise<boolean> {
    const id = conversationId.trim();
    if (!id) return false;
    return this.serialize(id, () =>
      this.withSharedLock(id, async (lease) => {
        const generation = await this.loadGeneration(id);
        if (
          details.expectedGeneration !== undefined &&
          details.expectedGeneration !== generation.generation
        ) {
          return false;
        }
        const now = this.now();
        const previous = await this.load(id);
        if (!previous || previous.expiresAt <= now) return false;
        const effectiveTtl = Math.max(
          1,
          Math.trunc(
            limits.ttlSeconds ??
              limits.activationTtlSeconds ??
              this.ttlSeconds,
          ),
        );
        const windowSeconds = Math.max(
          1,
          Math.trunc(
            limits.replyWindowSeconds ??
              limits.activationReplyWindowSeconds ??
              DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
          ),
        );
        const windowExpired =
          now - previous.replyWindowStartedAt >= windowSeconds * 1000;
        const state: GroupActivationState = {
          ...previous,
          expiresAt: now + effectiveTtl * 1000,
          lastTrigger: 'reply',
          lastReplyAt: now,
          lastReplySnippet: snippet(details.replySnippet),
          lastTargetNick: details.targetNick,
          lastTargetStaffId: details.targetStaffId,
          replyCount: windowExpired ? 1 : previous.replyCount + 1,
          replyWindowStartedAt: windowExpired
            ? now
            : previous.replyWindowStartedAt,
          version: previous.version + 1,
        };
        await lease.assertOwned();
        const persisted = await this.persist(state, effectiveTtl);
        if (!persisted) return false;
        this.local.set(id, state);
        return true;
      }),
    );
  }

  public conversationIds(): string[] {
    return [...this.local.keys()];
  }

  public async captureGeneration(conversationId: string): Promise<number> {
    const id = conversationId.trim();
    if (!id) return 0;
    return (await this.loadGeneration(id)).generation;
  }

  public async close(conversationId: string): Promise<void> {
    const id = conversationId.trim();
    if (!id) return;
    await this.serialize(id, () =>
      this.withSharedLock(id, async (lease) => {
        await lease.assertOwned();
        const current = await this.loadGeneration(id);
        const next = current.generation + 1;
        if (!Number.isSafeInteger(next)) {
          throw new Error('activation generation overflow');
        }
        await this.persistGeneration(id, {
          generation: next,
          closed: true,
        });
        this.local.delete(id);
        try {
          await this.sharedState?.delete(stateKey(id));
        } catch (error) {
          this.warn('failed to close shared activation state', error, {
            conversationId: id,
          });
        }
      }),
    );
  }

  private async load(
    conversationId: string,
  ): Promise<GroupActivationState | null> {
    const generation = await this.loadGeneration(conversationId);
    if (generation.closed) {
      this.local.delete(conversationId);
      return null;
    }
    const cached = this.local.get(conversationId);
    if (!this.sharedState) return cached ?? null;
    try {
      const value = await this.sharedState.getJson<unknown>(
        stateKey(conversationId),
      );
      if (!isState(value) || value.conversationId !== conversationId) {
        this.local.delete(conversationId);
        return null;
      }
      const state: GroupActivationState = {
        ...value,
        generation: value.generation ?? 0,
      };
      if (state.generation !== generation.generation) {
        this.local.delete(conversationId);
        return null;
      }
      this.local.set(conversationId, state);
      return state;
    } catch (error) {
      this.warn('failed to load shared activation state', error, {
        conversationId,
      });
      const fallback = cached;
      if (
        !fallback ||
        fallback.expiresAt <= this.now() ||
        fallback.generation !== generation.generation
      ) {
        this.local.delete(conversationId);
        return null;
      }
      return fallback;
    }
  }

  private async loadGeneration(
    conversationId: string,
  ): Promise<LoadedGeneration> {
    const fallback: LoadedGeneration = {
      generation: 0,
      closed: false,
      exists: false,
    };
    if (!this.sharedState) {
      const stored = this.localGenerations.get(conversationId);
      return stored ? { ...stored, exists: true } : fallback;
    }
    try {
      const value = await this.sharedState.getJson<unknown>(
        generationKey(conversationId),
      );
      if (value === null) return fallback;
      if (!isGeneration(value)) {
        throw new Error('invalid shared activation generation');
      }
      this.localGenerations.set(conversationId, value);
      return { ...value, exists: true };
    } catch (error) {
      this.warn('failed to load shared activation generation', error, {
        conversationId,
      });
      throw error;
    }
  }

  private async persistGeneration(
    conversationId: string,
    generation: ActivationGeneration,
  ): Promise<void> {
    if (!this.sharedState) {
      this.localGenerations.set(conversationId, generation);
      return;
    }
    await this.sharedState.setJson(
      generationKey(conversationId),
      generation,
    );
    this.localGenerations.set(conversationId, generation);
  }

  private async persist(
    state: GroupActivationState,
    ttlSeconds = this.ttlSeconds,
  ): Promise<boolean> {
    if (!this.sharedState) return true;
    try {
      await this.sharedState.setJson(
        stateKey(state.conversationId),
        state,
        ttlSeconds + 60,
      );
      return true;
    } catch (error) {
      this.warn('failed to persist activation state', error, {
        conversationId: state.conversationId,
      });
      return false;
    }
  }

  private async withSharedLock<T>(
    conversationId: string,
    task: (lease: SharedLockLease) => Promise<T>,
  ): Promise<T> {
    if (!this.sharedState) {
      return task({ assertOwned: async () => undefined });
    }
    const store = this.sharedState;
    if (!store.claimJson || !store.renewClaim || !store.releaseClaim) {
      throw new Error('shared activation state store lacks atomic lock capabilities');
    }
    const key = `activation:state-lock:${conversationId}`;
    const owner = `${process.pid}-${randomUUID()}`;
    for (let attempt = 0; attempt < LOCK_ACQUIRE_ATTEMPTS; attempt += 1) {
      let claimed: boolean;
      try {
        claimed = await store.claimJson(key, { owner }, STATE_LOCK_TTL_SECONDS);
      } catch (error) {
        this.warn('activation state lock failed', error, { conversationId });
        throw error;
      }
      if (!claimed) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, LOCK_ACQUIRE_DELAY_MS),
        );
        continue;
      }

      let lost = false;
      const renewalTimer = setInterval(() => {
        void store.renewClaim!(key, owner, STATE_LOCK_TTL_SECONDS).then(
          (renewed) => {
            if (!renewed) lost = true;
          },
          () => {
            lost = true;
          },
        );
      }, Math.floor((STATE_LOCK_TTL_SECONDS * 1_000) / 3));
      renewalTimer.unref?.();
      const lease: SharedLockLease = {
        assertOwned: async () => {
          if (lost) throw new Error('activation state lock ownership lost');
          const current = await store.getJson<{ owner?: string }>(key);
          if (current?.owner !== owner) {
            lost = true;
            throw new Error('activation state lock ownership lost');
          }
        },
      };
      try {
        return await task(lease);
      } finally {
        clearInterval(renewalTimer);
        try {
          await store.releaseClaim(key, owner);
        } catch (error) {
          this.warn('failed to release activation state lock', error, {
            conversationId,
          });
        }
      }
    }
    this.warn('activation state lock busy', 'timeout', { conversationId });
    throw new Error('activation state lock busy');
  }

  private sweepLocal(): void {
    const now = this.now();
    if (now - this.lastSweepAt < LOCAL_SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = now;
    for (const [id, state] of this.local) {
      if (state.expiresAt <= now) this.local.delete(id);
    }
  }

  private serialize<T>(
    conversationId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(conversationId, settled);
    void current.finally(() => {
      if (this.queues.get(conversationId) === settled) {
        this.queues.delete(conversationId);
      }
    }).catch(() => undefined);
    return current;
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
