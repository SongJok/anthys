import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MemorySharedStateStore } from '../cluster/SharedStateStore.js';
import { MessageDeliveryArbiter } from './MessageDeliveryArbiter.js';

describe('MessageDeliveryArbiter', () => {
  it('同一消息只允许一个入口持有投递锁', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const stream = new MessageDeliveryArbiter({ sharedState });
    const dws = new MessageDeliveryArbiter({ sharedState });

    const first = await stream.acquire('msg-1', 'stream');
    const second = await dws.acquire('msg-1', 'dws');

    expect(first.kind).toBe('acquired');
    expect(second).toEqual({ kind: 'busy' });
  });

  it('DWS 已真实投递后，后到的 Stream @ 不再重复回复', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const dws = new MessageDeliveryArbiter({ sharedState });
    const stream = new MessageDeliveryArbiter({ sharedState });
    const lease = await dws.acquire('msg-1', 'dws');
    if (lease.kind !== 'acquired') throw new Error('expected lease');

    await expect(lease.lease.markDelivered()).resolves.toBe(true);
    await lease.lease.release();

    await expect(stream.acquire('msg-1', 'stream')).resolves.toEqual({
      kind: 'delivered',
    });
  });

  it('未投递即释放后，另一入口可以接管', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const stream = new MessageDeliveryArbiter({ sharedState });
    const dws = new MessageDeliveryArbiter({ sharedState });
    const first = await stream.acquire('msg-1', 'stream');
    if (first.kind !== 'acquired') throw new Error('expected lease');

    await first.lease.release();

    await expect(dws.acquire('msg-1', 'dws')).resolves.toMatchObject({
      kind: 'acquired',
    });
  });

  it('共享状态异常时返回 unavailable，由入口按权威性决定是否放行', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    sharedState.getJson = async () => {
      throw new Error('db down');
    };
    const arbiter = new MessageDeliveryArbiter({ sharedState });

    await expect(arbiter.acquire('msg-1', 'dws')).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('等待期间锁释放后可获得投递权', async () => {
    let now = 1_000;
    const sharedState = new MemorySharedStateStore(() => now);
    const stream = new MessageDeliveryArbiter({ sharedState });
    const dws = new MessageDeliveryArbiter({ sharedState });
    const first = await stream.acquire('msg-1', 'stream');
    if (first.kind !== 'acquired') throw new Error('expected lease');
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
      if (now >= 1_100) await first.lease.release();
    });
    const waiting = new MessageDeliveryArbiter({ sharedState, now: () => now, sleep });

    await expect(waiting.acquire('msg-1', 'dws', { waitMs: 500 })).resolves.toMatchObject({
      kind: 'acquired',
    });
    expect(sleep).toHaveBeenCalled();
  });

  it('投递标记持久化失败时保留锁，避免立即放行第二入口', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalUpdate = sharedState.updateClaimJson!.bind(sharedState);
    sharedState.updateClaimJson = async () => {
      throw new Error('db down');
    };
    const stream = new MessageDeliveryArbiter({ sharedState, sleep: async () => {} });
    const dws = new MessageDeliveryArbiter({ sharedState });
    const first = await stream.acquire('msg-1', 'stream');
    if (first.kind !== 'acquired') throw new Error('expected lease');

    await expect(first.lease.markDelivered()).resolves.toBe(false);
    await first.lease.release();

    await expect(dws.acquire('msg-1', 'dws')).resolves.toEqual({ kind: 'busy' });
    expect(originalUpdate).toBeTypeOf('function');
  });

  it('投递标记首次失败后可重试成功', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalUpdate = sharedState.updateClaimJson!.bind(sharedState);
    let attempts = 0;
    sharedState.updateClaimJson = async (...args) => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary failure');
      return originalUpdate(...args);
    };
    const arbiter = new MessageDeliveryArbiter({ sharedState, sleep: async () => {} });
    const first = await arbiter.acquire('msg-1', 'stream');
    if (first.kind !== 'acquired') throw new Error('expected lease');

    await expect(first.lease.markDelivered()).resolves.toBe(true);
    expect(attempts).toBe(2);
    await first.lease.release();
    await expect(arbiter.acquire('msg-1', 'dws')).resolves.toEqual({ kind: 'delivered' });
  });

  it('锁过期换主后，旧 owner 不能写投递标记或误判仍持有锁', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const stream = new MessageDeliveryArbiter({ sharedState, lockTtlSeconds: 30 });
    const dws = new MessageDeliveryArbiter({ sharedState, lockTtlSeconds: 30 });
    const first = await stream.acquire('msg-1', 'stream');
    if (first.kind !== 'acquired') throw new Error('expected lease');
    const lockKey = `message:delivery-lock:${createHash('sha256').update('msg-1').digest('hex')}`;
    await sharedState.delete(lockKey);
    const second = await dws.acquire('msg-1', 'dws');
    if (second.kind !== 'acquired') throw new Error('expected new lease');

    await expect(first.lease.verify()).resolves.toBe(false);
    await expect(first.lease.markDelivered()).resolves.toBe(false);
    await expect(second.lease.markDelivered()).resolves.toBe(true);
    await first.lease.release();
    await second.lease.release();
  });

  it('长任务持锁期间自动续租，不会因固定 TTL 到期被另一入口接管', async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const sharedState = new MemorySharedStateStore(() => now);
      const stream = new MessageDeliveryArbiter({
        sharedState,
        now: () => now,
        lockTtlSeconds: 30,
      });
      const dws = new MessageDeliveryArbiter({
        sharedState,
        now: () => now,
        lockTtlSeconds: 30,
      });
      const first = await stream.acquire('msg-1', 'stream');
      if (first.kind !== 'acquired') throw new Error('expected lease');

      for (let elapsed = 0; elapsed < 901_000; elapsed += 10_000) {
        now += 10_000;
        await vi.advanceTimersByTimeAsync(10_000);
      }

      await expect(dws.acquire('msg-1', 'dws')).resolves.toEqual({ kind: 'busy' });
      await expect(first.lease.markDelivered()).resolves.toBe(true);
      await first.lease.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('单实例已投递标记过期后会被清扫，不随消息量无界增长', async () => {
    let now = 1_000;
    const arbiter = new MessageDeliveryArbiter({ now: () => now });
    const localLocks = (arbiter as unknown as {
      localLocks: Map<string, unknown>;
    }).localLocks;

    for (let index = 0; index < 50; index += 1) {
      const lease = await arbiter.acquire(`msg-${index}`, 'stream');
      if (lease.kind !== 'acquired') throw new Error('expected lease');
      await lease.lease.markDelivered();
      await lease.lease.release();
    }
    expect(localLocks.size).toBe(50);

    now += 61_000 + 900_000;
    const next = await arbiter.acquire('msg-next', 'stream');
    if (next.kind !== 'acquired') throw new Error('expected lease');
    await next.lease.release();

    expect(localLocks.size).toBeLessThanOrEqual(1);
  });

  it('DELIVERED 标记按较短 markerTtl 续租，不会在租约存活期间过期', async () => {
    vi.useFakeTimers();
    try {
      const arbiter = new MessageDeliveryArbiter({
        lockTtlSeconds: 900,
        markerTtlSeconds: 60,
      });
      const first = await arbiter.acquire('msg-1', 'stream');
      if (first.kind !== 'acquired') throw new Error('expected lease');
      await expect(first.lease.markDelivered()).resolves.toBe(true);

      await vi.advanceTimersByTimeAsync(61_000);

      await expect(arbiter.acquire('msg-1', 'dws')).resolves.toEqual({
        kind: 'delivered',
      });
      await first.lease.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('领取锁后复查标记异常时释放已领取锁，避免孤立 SENDING 锁', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalGetJson = sharedState.getJson.bind(sharedState);
    let calls = 0;
    sharedState.getJson = async (key: string) => {
      calls += 1;
      if (calls === 2) throw new Error('transient read failure');
      return originalGetJson(key);
    };
    const arbiter = new MessageDeliveryArbiter({ sharedState });

    await expect(arbiter.acquire('msg-1', 'stream')).resolves.toEqual({
      kind: 'unavailable',
    });
    const retry = await arbiter.acquire('msg-1', 'dws');
    expect(retry.kind).toBe('acquired');
    if (retry.kind === 'acquired') await retry.lease.release();
  });
});
