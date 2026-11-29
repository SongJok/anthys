import { createHash, randomUUID } from 'node:crypto';
import type { SharedStateStore } from '../cluster/SharedStateStore.js';

export type MessageDeliverySource = 'stream' | 'dws';

interface DeliveryLock {
  owner: string;
  source: MessageDeliverySource;
  status: 'SENDING' | 'DELIVERED';
  deliveredAt?: number;
}

export interface MessageDeliveryLease {
  verify(): Promise<boolean>;
  markDelivered(): Promise<boolean>;
  release(): Promise<void>;
}

export type MessageDeliveryAcquisition =
  | { kind: 'acquired'; lease: MessageDeliveryLease }
  | { kind: 'delivered' }
  | { kind: 'busy' }
  | { kind: 'unavailable' };

export interface MessageDeliveryArbiterOptions {
  sharedState?: SharedStateStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: {
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  lockTtlSeconds?: number;
  markerTtlSeconds?: number;
}

const LOCK_PREFIX = 'message:delivery-lock:';

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class MessageDeliveryArbiter {
  private readonly sharedState?: SharedStateStore;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger?: MessageDeliveryArbiterOptions['logger'];
  private readonly lockTtlSeconds: number;
  private readonly markerTtlSeconds: number;
  private readonly localLocks = new Map<
    string,
    { value: DeliveryLock; expiresAt: number }
  >();
  private lastLocalSweepAt = 0;

  constructor(options: MessageDeliveryArbiterOptions = {}) {
    this.sharedState = options.sharedState;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.logger = options.logger;
    this.lockTtlSeconds = Math.max(30, Math.trunc(options.lockTtlSeconds ?? 900));
    this.markerTtlSeconds = Math.max(60, Math.trunc(options.markerTtlSeconds ?? 900));
    this.lastLocalSweepAt = this.now();
  }

  public async acquire(
    messageId: string,
    source: MessageDeliverySource,
    options: { waitMs?: number } = {},
  ): Promise<MessageDeliveryAcquisition> {
    const id = messageId.trim();
    if (!id) return { kind: 'unavailable' };
    const lockKey = `${LOCK_PREFIX}${digest(id)}`;
    const owner = `${process.pid}-${source}-${randomUUID()}`;
    const deadline = this.now() + Math.max(0, Math.trunc(options.waitMs ?? 0));
    const value: DeliveryLock = { owner, source, status: 'SENDING' };
    this.sweepLocalLocks();

    try {
      while (true) {
        if (await this.hasMarker(lockKey)) return { kind: 'delivered' };
        const claimed = await this.claimLock(lockKey, value);
        if (claimed) {
          let marked: boolean;
          try {
            marked = await this.hasMarker(lockKey);
          } catch (error) {
            await this.releaseLock(lockKey, owner).catch(() => undefined);
            throw error;
          }
          if (marked) {
            await this.releaseLock(lockKey, owner);
            return { kind: 'delivered' };
          }
          return { kind: 'acquired', lease: this.createLease(lockKey, owner, source) };
        }
        if (this.now() >= deadline) return { kind: 'busy' };
        await this.sleep(Math.min(100, Math.max(1, deadline - this.now())));
      }
    } catch (error) {
      this.warn('message delivery arbitration unavailable', error, { messageId: id, source });
      return { kind: 'unavailable' };
    }
  }

  private createLease(
    lockKey: string,
    owner: string,
    source: MessageDeliverySource,
  ): MessageDeliveryLease {
    let released = false;
    let lost = false;
    let delivered = false;
    let markerAttempted = false;
    let renewing = false;
    const renew = async (): Promise<boolean> => {
      if (released || lost || renewing) return !lost;
      renewing = true;
      try {
        const renewed = await this.renewLock(lockKey, owner);
        if (!renewed) lost = true;
        return renewed;
      } catch (error) {
        lost = true;
        this.warn('message delivery lock renewal failed', error, { owner, source });
        return false;
      } finally {
        renewing = false;
      }
    };
    const renewalTimer = setInterval(() => void renew(), this.renewalIntervalMs());
    renewalTimer.unref?.();
    return {
      verify: async () => {
        if (released || lost) return false;
        try {
          const current = await this.readLock(lockKey);
          if (
            current?.value.owner !== owner ||
            (current.value.status !== 'SENDING' && !(delivered && current.value.status === 'DELIVERED'))
          ) {
            lost = true;
            return false;
          }
          return true;
        } catch (error) {
          lost = true;
          this.warn('message delivery ownership verification failed', error, { owner, source });
          return false;
        }
      },
      markDelivered: async () => {
        if (delivered) return true;
        if (released || lost) return false;
        markerAttempted = true;
        const marker: DeliveryLock = {
          owner,
          source,
          status: 'DELIVERED',
          deliveredAt: this.now(),
        };
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            if (!(await this.writeMarker(lockKey, owner, marker))) {
              lost = true;
              return false;
            }
            delivered = true;
            return true;
          } catch (error) {
            this.warn('failed to persist message delivery marker', error, { owner, source, attempt });
            if (attempt < 2) {
              await this.sleep(100 * (attempt + 1));
              if (!(await renew())) return false;
            }
          }
        }
        await renew();
        return false;
      },
      release: async () => {
        if (released) return;
        released = true;
        clearInterval(renewalTimer);
        if (delivered) return;
        if (markerAttempted || lost) return;
        if (!lost) await this.releaseLock(lockKey, owner).catch((error) => {
          this.warn('failed to release message delivery lock', error, { owner, source });
        });
      },
    };
  }

  private renewalIntervalMs(): number {
    const ttlSeconds = Math.min(this.lockTtlSeconds, this.markerTtlSeconds);
    return Math.max(1_000, Math.floor((ttlSeconds * 1_000) / 3));
  }

  private sweepLocalLocks(): void {
    if (this.sharedState) return;
    const now = this.now();
    if (now - this.lastLocalSweepAt < 60_000) return;
    this.lastLocalSweepAt = now;
    for (const [key, entry] of this.localLocks) {
      if (entry.expiresAt <= now) this.localLocks.delete(key);
    }
  }

  private async hasMarker(key: string): Promise<boolean> {
    return (await this.readLock(key))?.value.status === 'DELIVERED';
  }

  private async readLock(
    key: string,
  ): Promise<{ value: DeliveryLock; expiresAt: number } | null> {
    if (this.sharedState) {
      const value = await this.sharedState.getJson<DeliveryLock>(key);
      return value ? { value, expiresAt: 0 } : null;
    }
    const current = this.localLocks.get(key);
    if (!current) return null;
    if (current.expiresAt <= this.now()) {
      this.localLocks.delete(key);
      return null;
    }
    return current;
  }

  private async claimLock(key: string, value: DeliveryLock): Promise<boolean> {
    if (this.sharedState) {
      if (!this.sharedState.claimJson) throw new Error('shared delivery lock unsupported');
      return this.sharedState.claimJson(key, value, this.lockTtlSeconds);
    }
    const current = this.localLocks.get(key);
    if (current && current.expiresAt > this.now()) return false;
    this.localLocks.set(key, {
      value,
      expiresAt: this.now() + this.lockTtlSeconds * 1_000,
    });
    return true;
  }

  private async writeMarker(
    key: string,
    owner: string,
    value: DeliveryLock,
  ): Promise<boolean> {
    if (this.sharedState) {
      if (!this.sharedState.updateClaimJson) throw new Error('atomic delivery marker unsupported');
      return this.sharedState.updateClaimJson(key, owner, value, this.markerTtlSeconds);
    }
    const current = this.localLocks.get(key);
    if (!current || current.expiresAt <= this.now() || current.value.owner !== owner) {
      return false;
    }
    current.value = value;
    current.expiresAt = this.now() + this.markerTtlSeconds * 1_000;
    return true;
  }

  private async renewLock(key: string, owner: string): Promise<boolean> {
    const current = await this.readLock(key);
    if (current?.value.owner !== owner) return false;
    const ttlSeconds = current.value.status === 'DELIVERED'
      ? this.markerTtlSeconds
      : this.lockTtlSeconds;
    if (this.sharedState) {
      if (!this.sharedState.renewClaim) throw new Error('shared delivery lock renewal unsupported');
      return this.sharedState.renewClaim(key, owner, ttlSeconds);
    }
    if (!current || current.expiresAt <= this.now()) return false;
    current.expiresAt = this.now() + ttlSeconds * 1_000;
    return true;
  }

  private async releaseLock(key: string, owner: string): Promise<void> {
    if (this.sharedState) {
      const current = await this.sharedState.getJson<DeliveryLock>(key);
      if (current?.status === 'DELIVERED') return;
      await this.sharedState.releaseClaim?.(key, owner);
      return;
    }
    const current = this.localLocks.get(key);
    if (current?.value.owner === owner && current.value.status !== 'DELIVERED' && current.expiresAt > this.now()) {
      this.localLocks.delete(key);
    }
  }

  private warn(message: string, error: unknown, extra: Record<string, unknown>): void {
    this.logger?.warn(
      {
        ...extra,
        error: error instanceof Error ? error.message : String(error),
      },
      message,
    );
  }
}
