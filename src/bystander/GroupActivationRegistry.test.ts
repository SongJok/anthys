import { describe, expect, it, vi } from 'vitest';
import { MemorySharedStateStore } from '../cluster/SharedStateStore.js';
import {
  DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS,
  DEFAULT_ACTIVATION_TTL_SECONDS,
} from '../types/bystander-and-memory.js';
import { GroupActivationRegistry } from './GroupActivationRegistry.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe('GroupActivationRegistry', () => {
  it('使用默认 TTL，并在到期边界关闭激活', async () => {
    let now = 10_000;
    const registry = new GroupActivationRegistry({ now: () => now });
    await registry.touch('group-1', { source: 'at', senderNick: '张三' });

    const initial = await registry.getActive('group-1');
    expect(initial).toMatchObject({
      activatedAt: 10_000,
      expiresAt: 10_000 + DEFAULT_ACTIVATION_TTL_SECONDS * 1_000,
      lastTrigger: 'at',
      replyCount: 0,
      replyWindowStartedAt: 10_000,
      version: 1,
    });
    now = initial!.expiresAt - 1;
    await expect(registry.getActive('group-1')).resolves.not.toBeNull();
    now = initial!.expiresAt;
    await expect(registry.getActive('group-1')).resolves.toBeNull();
  });

  it('支持构造器和单次 touch 的自定义 TTL，且最小为一秒', async () => {
    let now = 1_000;
    const registry = new GroupActivationRegistry({ ttlSeconds: 30, now: () => now });
    await registry.touch('group-1', { source: 'at' });
    expect((await registry.getActive('group-1'))?.expiresAt).toBe(31_000);

    now = 2_000;
    await registry.touch('group-1', { source: 'at' }, 5);
    expect((await registry.getActive('group-1'))?.expiresAt).toBe(7_000);
    await registry.touch('group-1', { source: 'at' }, 0);
    expect((await registry.getActive('group-1'))?.expiresAt).toBe(3_000);
  });

  it('@ 与成功回复均续期，回复保留 @ 发送者并更新回复摘要', async () => {
    let now = 100_000;
    const registry = new GroupActivationRegistry({ ttlSeconds: 10, now: () => now });
    await registry.touch('group-1', {
      source: 'at',
      senderNick: '李四',
      senderStaffId: 'staff-li',
    });
    now += 9_000;
    await registry.touch('group-1', {
      source: 'at',
      senderNick: '李四',
      senderStaffId: 'staff-li',
    });
    expect(await registry.getActive('group-1')).toMatchObject({
      activatedAt: 100_000,
      expiresAt: 119_000,
      lastTrigger: 'at',
      version: 2,
    });

    now += 9_000;
    await registry.recordReply('group-1', {}, {
      replySnippet: '  已经\n处理  ',
      targetNick: '王五',
      targetStaffId: 'staff-wang',
    });
    expect(await registry.getActive('group-1')).toMatchObject({
      activatedAt: 100_000,
      expiresAt: 128_000,
      lastTrigger: 'reply',
      lastReplyAt: 118_000,
      lastReplySnippet: '已经 处理',
      lastTargetNick: '王五',
      lastTargetStaffId: 'staff-wang',
      lastAtSenderNick: '李四',
      lastAtSenderStaffId: 'staff-li',
      replyCount: 1,
      replyWindowStartedAt: 100_000,
      version: 3,
    });
  });

  it('回复预算窗口在边界重置，touch 与 recordReply 都遵循别名配置', async () => {
    let now = 20_000;
    const registry = new GroupActivationRegistry({ now: () => now });
    const limits = {
      activationMaxReplies: 2,
      activationReplyWindowSeconds: 10,
      activationTtlSeconds: 20,
    };
    await registry.touch('group-1', { source: 'at' });
    await registry.recordReply('group-1', limits);
    await registry.recordReply('group-1', limits);
    const full = (await registry.getActive('group-1'))!;
    expect(full.replyCount).toBe(2);
    expect(registry.canReply(full, limits)).toBe(false);

    now += 9_999;
    expect(registry.canReply(full, limits)).toBe(false);
    now += 1;
    expect(registry.canReply(full, limits)).toBe(true);
    await registry.recordReply('group-1', limits);
    expect(await registry.getActive('group-1')).toMatchObject({
      replyCount: 1,
      replyWindowStartedAt: 30_000,
      expiresAt: 50_000,
    });

    await registry.recordReply('group-1', limits);
    now += 10_000;
    await registry.touch('group-1', { source: 'at' }, 20, 10);
    expect(await registry.getActive('group-1')).toMatchObject({
      replyCount: 0,
      replyWindowStartedAt: 40_000,
      expiresAt: 60_000,
    });
  });

  it('默认回复窗口为十分钟，预算为零表示不限制', async () => {
    let now = 0;
    const registry = new GroupActivationRegistry({ ttlSeconds: 900, now: () => now });
    await registry.touch('group-1', { source: 'at' });
    const state = (await registry.getActive('group-1'))!;
    expect(state.replyWindowStartedAt).toBe(0);
    expect(registry.canReply({ ...state, replyCount: 999 })).toBe(true);
    now = DEFAULT_ACTIVATION_REPLY_WINDOW_SECONDS * 1_000;
    await registry.recordReply('group-1', { maxReplies: 1, replyWindowSeconds: 600 });
    expect((await registry.getActive('group-1'))?.replyCount).toBe(1);
  });

  it('close 删除共享状态，过期回复不会复活激活', async () => {
    let now = 1_000;
    const sharedState = new MemorySharedStateStore(() => now);
    const registry = new GroupActivationRegistry({ sharedState, now: () => now });
    await registry.touch('group-1', { source: 'at' }, 2);
    now += 2_000;
    await registry.recordReply('group-1');
    await expect(registry.getActive('group-1')).resolves.toBeNull();
    await expect(sharedState.getJson('activation:group-1')).resolves.toMatchObject({
      version: 1,
    });

    await registry.touch('group-1', { source: 'at' }, 2);
    await registry.close('group-1');
    await expect(registry.getActive('group-1')).resolves.toBeNull();
    await expect(sharedState.getJson('activation:group-1')).resolves.toBeNull();
  });

  it('同群 touch 串行执行，不会基于旧版本覆盖更新', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalGet = sharedState.getJson.bind(sharedState);
    const gate = deferred();
    const entered = deferred();
    let reads = 0;
    sharedState.getJson = async <T>(key: string): Promise<T | null> => {
      reads += 1;
      if (reads === 1) {
        entered.resolve();
        await gate.promise;
      }
      return originalGet<T>(key);
    };
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    const first = registry.touch('group-1', { source: 'at', senderNick: 'first' });
    await entered.promise;
    const second = registry.touch('group-1', { source: 'at', senderNick: 'second' });
    await settle();
    expect(reads).toBe(1);

    gate.resolve();
    await Promise.all([first, second]);
    expect(await registry.getActive('group-1')).toMatchObject({
      lastAtSenderNick: 'second',
      version: 2,
    });
  });

  it('close 与同群 touch 串行执行，后到的关闭不会被旧 touch 复活', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalGet = sharedState.getJson.bind(sharedState);
    const gate = deferred();
    const entered = deferred();
    let blocked = false;
    sharedState.getJson = async <T>(key: string): Promise<T | null> => {
      if (!blocked) {
        blocked = true;
        entered.resolve();
        await gate.promise;
      }
      return originalGet<T>(key);
    };
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    const touch = registry.touch('group-1', { source: 'at' });
    await entered.promise;
    const close = registry.close('group-1');
    await settle();

    gate.resolve();
    await Promise.all([touch, close]);
    await expect(registry.getActive('group-1')).resolves.toBeNull();
    await expect(sharedState.getJson('activation:group-1')).resolves.toBeNull();
  });

  it('停用前读取的旧代际不能在 close 后重新创建激活态', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const first = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    const second = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    const staleGeneration = await first.captureGeneration('group-1');
    await first.touch('group-1', { source: 'at' });
    await second.close('group-1');

    await expect(
      first.touch('group-1', {
        source: 'at',
        expectedGeneration: staleGeneration,
      }),
    ).resolves.toBe(false);
    await expect(first.getActive('group-1')).resolves.toBeNull();

    const currentGeneration = await first.captureGeneration('group-1');
    await expect(
      first.touch('group-1', {
        source: 'at',
        expectedGeneration: currentGeneration,
      }),
    ).resolves.toBe(true);
    await expect(first.getActive('group-1')).resolves.not.toBeNull();
  });

  it('多个 Registry 实例每次读取最新共享版本，而非本地缓存', async () => {
    let now = 5_000;
    const sharedState = new MemorySharedStateStore(() => now);
    const first = new GroupActivationRegistry({ sharedState, now: () => now });
    const second = new GroupActivationRegistry({ sharedState, now: () => now });
    await first.touch('group-1', { source: 'at' });
    expect((await second.getActive('group-1'))?.version).toBe(1);

    now += 1_000;
    await first.recordReply('group-1', {}, { replySnippet: '最新回复' });
    expect(await second.getActive('group-1')).toMatchObject({
      version: 2,
      lastReplySnippet: '最新回复',
    });

    await second.close('group-1');
    await expect(first.getActive('group-1')).resolves.toBeNull();
  });

  it('共享写锁原子写入 owner，并在写入前复核所有权', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const claimJson = vi.spyOn(sharedState, 'claimJson');
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });

    await registry.touch('group-1', { source: 'at' });

    expect(claimJson).toHaveBeenCalledWith(
      'activation:state-lock:group-1',
      { owner: expect.any(String) },
      15,
    );
    await expect(sharedState.getJson('activation:state-lock:group-1')).resolves.toBeNull();
  });

  it('共享写锁不可用时失败关闭，不无锁更新状态', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    sharedState.claimJson = async () => {
      throw new Error('db down');
    };
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });

    await expect(registry.touch('group-1', { source: 'at' })).rejects.toThrow('db down');
    await expect(registry.getActive('group-1')).resolves.toBeNull();
    await expect(sharedState.getJson('activation:group-1')).resolves.toBeNull();
  });

  it('共享状态写锁在成功和异常后均释放', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    await registry.touch('group-1', { source: 'at' });
    await expect(sharedState.getJson('activation:state-lock:group-1')).resolves.toBeNull();

    const originalSet = sharedState.setJson.bind(sharedState);
    sharedState.setJson = async (key, value, ttlSeconds) => {
      if (key === 'activation:group-1') throw new Error('write failed');
      return originalSet(key, value, ttlSeconds);
    };
    const warn = vi.fn();
    const failing = new GroupActivationRegistry({
      sharedState,
      now: () => 1_000,
      logger: { info: vi.fn(), warn },
    });
    await failing.recordReply('group-1');
    expect(warn).toHaveBeenCalled();
    await expect(sharedState.getJson('activation:state-lock:group-1')).resolves.toBeNull();
  });

  it('共享代际读取失败时拒绝激活，避免无保护写入', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalGet = sharedState.getJson.bind(sharedState);
    sharedState.getJson = async <T>(key: string): Promise<T | null> => {
      if (key.startsWith('activation:generation:')) throw new Error('db down');
      return originalGet<T>(key);
    };
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });

    await expect(registry.captureGeneration('group-1')).rejects.toThrow('db down');
    await expect(
      registry.touch('group-1', { source: 'at', expectedGeneration: 0 }),
    ).rejects.toThrow('db down');
    await expect(sharedState.getJson('activation:group-1')).resolves.toBeNull();
  });

  it('关闭时代际写入失败时保留原状态并拒绝完成关闭', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    await registry.touch('group-1', { source: 'at' }, 30);
    const originalSet = sharedState.setJson.bind(sharedState);
    sharedState.setJson = async (key, value, ttlSeconds) => {
      if (key.startsWith('activation:generation:')) throw new Error('write failed');
      return originalSet(key, value, ttlSeconds);
    };

    await expect(registry.close('group-1')).rejects.toThrow('write failed');
    await expect(registry.getActive('group-1')).resolves.not.toBeNull();
  });

  it('关闭墓碑即使状态删除失败也会阻止旧状态被重新激活', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    await registry.touch('group-1', { source: 'at' }, 30);
    const originalDelete = sharedState.delete.bind(sharedState);
    sharedState.delete = async (key: string) => {
      if (key === 'activation:group-1') throw new Error('delete failed');
      return originalDelete(key);
    };

    await registry.close('group-1');

    await expect(registry.getActive('group-1')).resolves.toBeNull();
    await expect(
      registry.touch('group-1', { source: 'at', expectedGeneration: 0 }),
    ).resolves.toBe(false);
  });

  it('releaseClaim 使用当前 owner，旧 owner 不能删除已替换的锁', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const originalSet = sharedState.setJson.bind(sharedState);
    const originalRelease = sharedState.releaseClaim!.bind(sharedState);
    const released: string[] = [];
    sharedState.setJson = async (key, value, ttlSeconds) => {
      await originalSet(key, value, ttlSeconds);
      if (key === 'activation:group-1') {
        await sharedState.delete('activation:state-lock:group-1');
        await originalSet('activation:state-lock:group-1', { owner: 'new-owner' }, 15);
      }
    };
    sharedState.releaseClaim = async (key, owner) => {
      if (key === 'activation:state-lock:group-1') released.push(owner);
      await originalRelease(key, owner);
    };
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    await registry.touch('group-1', { source: 'at' });

    expect(released).toHaveLength(1);
    expect(released[0]).not.toBe('new-owner');
    await expect(sharedState.getJson('activation:state-lock:group-1')).resolves.toEqual({
      owner: 'new-owner',
    });
  });

  it('旧代际的回复记录不能续期关闭后重新激活的新状态', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    await registry.touch('group-1', { source: 'at' }, 30);
    const oldGeneration = await registry.captureGeneration('group-1');
    await registry.close('group-1');
    await registry.touch('group-1', { source: 'at' }, 30);
    const current = (await registry.getActive('group-1'))!;

    await expect(
      registry.recordReply('group-1', {}, { expectedGeneration: oldGeneration }),
    ).resolves.toBe(false);
    await expect(registry.getActive('group-1')).resolves.toMatchObject({
      generation: current.generation,
      version: current.version,
      replyCount: 0,
    });
  });

  it('TTL 到期后重新激活递增代际，旧窗口在途回复不能污染新窗口', async () => {
    let now = 1_000;
    const registry = new GroupActivationRegistry({ now: () => now });
    await registry.touch('group-1', { source: 'at' }, 30);
    const oldGeneration = await registry.captureGeneration('group-1');

    now += 31_000;
    await registry.touch('group-1', { source: 'at', senderNick: '新用户' }, 30);
    const current = (await registry.getActive('group-1'))!;
    expect(current.generation).toBeGreaterThan(oldGeneration);

    await expect(
      registry.recordReply('group-1', {}, {
        expectedGeneration: oldGeneration,
        replySnippet: 'stale',
        targetNick: '旧用户',
      }),
    ).resolves.toBe(false);
    await expect(registry.getActive('group-1')).resolves.toMatchObject({
      generation: current.generation,
      lastAtSenderNick: '新用户',
      replyCount: 0,
    });
  });

  it('停用窗口内捕获的代际在重开后递增，旧在途回复不能污染新激活态', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry({ sharedState, now: () => 1_000 });
    await registry.touch('group-1', { source: 'at' }, 30);
    await registry.close('group-1');
    const staleGeneration = await registry.captureGeneration('group-1');

    await registry.touch('group-1', { source: 'at' }, 30);
    const current = (await registry.getActive('group-1'))!;
    expect(current.generation).toBeGreaterThan(staleGeneration);

    await expect(
      registry.recordReply('group-1', {}, {
        expectedGeneration: staleGeneration,
        replySnippet: 'stale',
      }),
    ).resolves.toBe(false);
    await expect(registry.getActive('group-1')).resolves.toMatchObject({
      generation: current.generation,
      version: current.version,
      replyCount: 0,
    });
  });

  it('TTL 到期后无论宽限期内还是共享键已被清理，重开均重置上下文并递增代际', async () => {
    let now = 1_000;
    const sharedState = new MemorySharedStateStore(() => now);
    const registry = new GroupActivationRegistry({ sharedState, now: () => now });
    await registry.touch(
      'group-1',
      { source: 'at', senderNick: '旧人', senderStaffId: 's-old' },
      30,
    );
    await registry.recordReply(
      'group-1',
      { ttlSeconds: 30 },
      { replySnippet: '旧回答摘要', targetNick: '旧人', targetStaffId: 's-old' },
    );
    const gen0 = await registry.captureGeneration('group-1');

    // 宽限期内（30s TTL < elapsed <= 90s）
    now += 35_000;
    await registry.touch('group-1', { source: 'at', senderNick: '新人A' }, 30);
    const reopenedInGrace = (await registry.getActive('group-1'))!;
    expect(reopenedInGrace.generation).toBeGreaterThan(gen0);
    expect(reopenedInGrace.activatedAt).toBe(now);
    expect(reopenedInGrace.version).toBe(1);
    expect(reopenedInGrace.replyCount).toBe(0);
    expect(reopenedInGrace.lastReplySnippet).toBeUndefined();
    expect(reopenedInGrace.lastTargetNick).toBeUndefined();

    // 超过 TTL + 60s 宽限期，共享 stateKey 已被清理
    now += 100_000;
    await registry.touch('group-1', { source: 'at', senderNick: '新人B' }, 30);
    const reopenedAfterEvict = (await registry.getActive('group-1'))!;
    expect(reopenedAfterEvict.generation).toBeGreaterThan(reopenedInGrace.generation);
    expect(reopenedAfterEvict.activatedAt).toBe(now);
    expect(reopenedAfterEvict.version).toBe(1);
    expect(
      await registry.recordReply('group-1', {}, { expectedGeneration: reopenedInGrace.generation }),
    ).toBe(false);
  });

  it('普通回复 touch(reply) 可激活空闲群并续期已过期群，且不消耗激活预算', async () => {
    let now = 1_000;
    const registry = new GroupActivationRegistry({ ttlSeconds: 30, now: () => now });

    await expect(
      registry.touch('group-1', {
        source: 'reply',
        replySnippet: '普通旁听主动回答',
        targetNick: '张三',
      }),
    ).resolves.toBe(true);
    const first = (await registry.getActive('group-1'))!;
    expect(first.replyCount).toBe(0);
    expect(first.lastTrigger).toBe('reply');
    expect(first.lastReplySnippet).toBe('普通旁听主动回答');

    now += 31_000;
    await expect(
      registry.touch('group-1', {
        source: 'reply',
        replySnippet: '长任务完成回答',
        targetNick: '张三',
      }),
    ).resolves.toBe(true);
    const second = (await registry.getActive('group-1'))!;
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(second.replyCount).toBe(0);
    expect(registry.canReply(second, { maxReplies: 1, replyWindowSeconds: 600 })).toBe(true);
  });

  it('recordReply 共享写入失败时返回 false 且不污染本地缓存', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const warn = vi.fn();
    const registry = new GroupActivationRegistry({
      sharedState,
      now: () => 1_000,
      logger: { info: vi.fn(), warn },
    });
    await registry.touch('group-1', { source: 'at' }, 30);

    const originalSet = sharedState.setJson.bind(sharedState);
    sharedState.setJson = async (key, value, ttlSeconds) => {
      if (key === 'activation:group-1') throw new Error('write failed');
      return originalSet(key, value, ttlSeconds);
    };

    await expect(
      registry.recordReply('group-1', {}, { replySnippet: '不应落本地' }),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalled();

    sharedState.setJson = originalSet;
    const active = await registry.getActive('group-1');
    expect(active?.replyCount).toBe(0);
    expect(active?.lastReplySnippet).toBeUndefined();
  });
});
