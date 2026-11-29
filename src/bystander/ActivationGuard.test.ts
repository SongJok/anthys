import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemorySharedStateStore } from '../cluster/SharedStateStore.js';
import type { InboundMessage } from '../types/core.js';
import type { GroupBystanderPolicy } from '../types/bystander-and-memory.js';
import {
  ActivationGuard,
  type ActivationCommitInput,
  type ActivationGuardEvent,
  type ActivationGuardTicket,
} from './ActivationGuard.js';
import { GroupActivationRegistry } from './GroupActivationRegistry.js';

const policy: GroupBystanderPolicy = {
  conversationId: 'group-1',
  bystanderEnabled: true,
  proactiveReplyEnabled: true,
  silentInvestigationEnabled: false,
  slidingWindowSize: 20,
  cooldownSeconds: 30,
  confidenceThreshold: 0.7,
  triggerTopics: [],
  activationMaxReplies: 2,
  activationReplyWindowSeconds: 60,
  activationJudgeTimeoutMs: 1_000,
};

function message(
  messageId: string,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    messageId,
    conversationId: 'group-1',
    conversationType: '2',
    senderStaffId: 'staff-1',
    senderNick: '张三',
    isAtBot: true,
    text: '线上报错了',
    rawPayload: { source: 'stream' },
    timestamp: 1_000,
    ...overrides,
  };
}

function dwsMessage(messageId: string, overrides: Partial<InboundMessage> = {}) {
  return message(messageId, {
    isAtBot: false,
    rawPayload: { source: 'dws' },
    ...overrides,
  });
}

async function ticketFor(
  guard: ActivationGuard,
  input = message('message-1'),
): Promise<ActivationGuardTicket> {
  const ticket = await guard.begin(input);
  if (!ticket) throw new Error('expected an activation ticket');
  return ticket;
}

async function commitFixture() {
  let now = 100_000;
  const sharedState = new MemorySharedStateStore(() => now);
  const registry = new GroupActivationRegistry({ sharedState, now: () => now });
  const guard = new ActivationGuard({ registry, sharedState, now: () => now });
  const ticket = await ticketFor(guard);
  await guard.markJudging(ticket);
  await registry.touch('group-1', { source: 'at' });
  const activation = (await registry.getActive('group-1'))!;
  await expect(guard.acquireReplyLock('group-1', 'reply-owner', 30)).resolves.toBe(true);
  const input: ActivationCommitInput = {
    ticket,
    qaModeEnabled: false,
    activation,
    activationVersion: activation.version,
    activationGeneration: activation.generation,
    judgedAt: now,
    policy,
    lockOwner: 'reply-owner',
    replyLockSeconds: 30,
  };
  return {
    guard,
    sharedState,
    input,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe('ActivationGuard 去重与状态推进', () => {
  it('按同群精确 messageId 去重，即使正文和来源不同', async () => {
    const guard = new ActivationGuard({ registry: new GroupActivationRegistry() });
    const first = await guard.begin(message('same-id'));
    const duplicate = await guard.begin(
      dwsMessage('same-id', { text: '不同正文', timestamp: 9_999 }),
    );
    expect(first).not.toBeNull();
    expect(duplicate).toBeNull();
  });

  it('双入口共用业务 messageId 领取，先到实例独占', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry();
    const first = new ActivationGuard({ registry, sharedState });
    const second = new ActivationGuard({ registry, sharedState });

    await expect(first.claimMessageId('shared-msg-1')).resolves.toBe(true);
    await expect(second.claimMessageId('shared-msg-1')).resolves.toBe(false);
    await expect(second.claimMessageId('shared-msg-2')).resolves.toBe(true);
  });

  it('同进程 Stream 接管标记可供激活判官查询', async () => {
    const guard = new ActivationGuard({ registry: new GroupActivationRegistry() });
    guard.markStreamHandled('msg-local-stream');
    await expect(guard.isStreamHandled('msg-local-stream')).resolves.toBe(true);
    await expect(guard.isStreamHandled('msg-other')).resolves.toBe(false);
  });

  it('查询其他实例 Stream 已领取的业务 messageId', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    await sharedState.claim('stream:msg-business-1', 600);
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
    });

    await expect(guard.isStreamHandled('msg-business-1')).resolves.toBe(true);
    await expect(guard.isStreamHandled('msg-business-2')).resolves.toBe(false);
  });

  it('共享 Stream 接管标记读取异常时失败关闭', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    sharedState.getJson = async () => {
      throw new Error('db down');
    };
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
    });

    await expect(guard.isStreamHandled('msg-1')).resolves.toBe(true);
  });

  it('同群同昵称同正文在三秒桶内跨来源去重，并标记 SUPPRESSED', async () => {
    const events: ActivationGuardEvent[] = [];
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
      now: () => 1_000,
      onEvent: (event) => events.push(event),
    });
    await expect(guard.begin(message('stream-1', { timestamp: 1_000 }))).resolves.not.toBeNull();
    const suppressed = await guard.begin(
      dwsMessage('dws-1', {
        senderNick: '  张三  ',
        text: '  线上报错了  ',
        timestamp: 2_999,
      }),
    );
    expect(suppressed).toBeNull();
    expect(events).toContainEqual({
      type: 'duplicate_fingerprint',
      conversationId: 'group-1',
      messageId: 'dws-1',
      reason: 'stream:stream-1',
    });
    const processKey = `activation:process:${createHash('sha256')
      .update('group-1\0dws-1')
      .digest('hex')}`;
    await expect(sharedState.getJson(processKey)).resolves.toMatchObject({
      status: 'SUPPRESSED',
    });
  });

  it('不同来源但昵称、正文或三秒桶不同时不去重', async () => {
    const guard = new ActivationGuard({ registry: new GroupActivationRegistry() });
    await expect(guard.begin(message('stream-1'))).resolves.not.toBeNull();
    await expect(guard.begin(dwsMessage('dws-1', { senderNick: '李四' }))).resolves.not.toBeNull();
    await expect(guard.begin(dwsMessage('dws-2', { text: '另一条正文' }))).resolves.not.toBeNull();
    await expect(guard.begin(dwsMessage('dws-3', { timestamp: 4_000 }))).resolves.not.toBeNull();
    await expect(guard.begin(dwsMessage('dws-4', { conversationId: 'group-2' }))).resolves.not.toBeNull();
  });

  it('同来源同指纹不去重，跨来源并发指纹 claim 只有一个成功', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry();
    const firstGuard = new ActivationGuard({ registry, sharedState, now: () => 1_000 });
    const secondGuard = new ActivationGuard({ registry, sharedState, now: () => 1_000 });
    await expect(firstGuard.begin(message('stream-1'))).resolves.not.toBeNull();
    await expect(secondGuard.begin(message('stream-2'))).resolves.not.toBeNull();

    const results = await Promise.all([
      firstGuard.begin(message('stream-3', { timestamp: 10_000 })),
      secondGuard.begin(dwsMessage('dws-3', { timestamp: 10_999 })),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('同源并发发送相同内容时不误判为跨来源指纹重复', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const registry = new GroupActivationRegistry();
    const guard = new ActivationGuard({ registry, sharedState, now: () => 1_000 });

    const [first, second] = await Promise.all([
      guard.begin(dwsMessage('dws-a', { text: '好的', timestamp: 10_000 })),
      guard.begin(dwsMessage('dws-b', { text: '好的', timestamp: 10_100 })),
    ]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
  });

  it('跨越三秒桶边界（如 2999ms 与 3001ms）仍可识别跨来源重复指纹', async () => {
    const sharedState = new MemorySharedStateStore(() => 3_001);
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
      now: () => 3_001,
    });

    await expect(
      guard.begin(message('stream-edge', { timestamp: 2_999 })),
    ).resolves.not.toBeNull();
    await expect(
      guard.begin(dwsMessage('dws-edge', { timestamp: 3_001 })),
    ).resolves.toBeNull();
  });

  it('begin 原子写入 ProcessState，畸形空对象不会被当成合法状态', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
      now: () => 1_000,
    });
    const ticket = await ticketFor(guard, message('atomic-1'));
    await expect(sharedState.getJson(ticket.key)).resolves.toMatchObject({
      status: 'RECEIVED',
      owner: ticket.owner,
    });

    await sharedState.setJson(ticket.key, {});
    await guard.markJudging(ticket);
    await expect(sharedState.getJson(ticket.key)).resolves.toEqual({});
  });

  it.each(['REPLIED', 'SILENT', 'FAILED', 'SUPPRESSED'] as const)(
    '状态按 RECEIVED -> JUDGING -> %s 推进',
    async (terminal) => {
      const sharedState = new MemorySharedStateStore(() => 2_000);
      const guard = new ActivationGuard({
        registry: new GroupActivationRegistry(),
        sharedState,
        now: () => 2_000,
      });
      const ticket = await ticketFor(guard);
      await expect(sharedState.getJson(ticket.key)).resolves.toMatchObject({
        status: 'RECEIVED',
        updatedAt: 2_000,
      });
      await guard.markJudging(ticket);
      await expect(sharedState.getJson(ticket.key)).resolves.toMatchObject({ status: 'JUDGING' });
      await guard.finish(ticket, terminal);
      await expect(sharedState.getJson(ticket.key)).resolves.toMatchObject({
        status: terminal,
        updatedAt: 2_000,
      });
    },
  );

  it('旧 owner 不能 markJudging 或 finish，终态也不会被降级覆盖', async () => {
    const sharedState = new MemorySharedStateStore(() => 1_000);
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
      now: () => 1_000,
    });
    const ticket = await ticketFor(guard);
    const current = (await sharedState.getJson<Record<string, unknown>>(ticket.key))!;
    await sharedState.setJson(ticket.key, { ...current, owner: 'new-owner', status: 'JUDGING' });
    await guard.markJudging(ticket);
    await guard.finish(ticket, 'FAILED');
    await expect(sharedState.getJson(ticket.key)).resolves.toMatchObject({
      owner: 'new-owner',
      status: 'JUDGING',
    });

    const currentTicket = { ...ticket, owner: 'new-owner' };
    await guard.finish(currentTicket, 'REPLIED');
    await guard.finish(currentTicket, 'FAILED');
    await expect(sharedState.getJson(ticket.key)).resolves.toMatchObject({ status: 'REPLIED' });
  });
});

describe('ActivationGuard 回复锁', () => {
  it('单群竞争只有唯一 owner，释放必须匹配 owner', async () => {
    const sharedState = new MemorySharedStateStore(() => 10_000);
    const registry = new GroupActivationRegistry();
    const first = new ActivationGuard({ registry, sharedState, now: () => 10_000 });
    const second = new ActivationGuard({ registry, sharedState, now: () => 10_000 });
    await expect(first.acquireReplyLock('group-1', 'owner-a', 10)).resolves.toBe(true);
    await expect(second.acquireReplyLock('group-1', 'owner-b', 10)).resolves.toBe(false);
    await second.releaseReplyLock('group-1', 'owner-b');
    await expect(first.acquireReplyLock('group-1', 'owner-c', 10)).resolves.toBe(false);
    await first.releaseReplyLock('group-1', 'owner-a');
    await expect(second.acquireReplyLock('group-1', 'owner-b', 10)).resolves.toBe(true);
  });

  it('共享锁领取异常时失败关闭，不回退本地锁', async () => {
    const sharedState = new MemorySharedStateStore(() => 10_000);
    sharedState.claimJson = async () => {
      throw new Error('db down');
    };
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
    });

    await expect(guard.acquireReplyLock('group-1', 'owner-a', 10)).resolves.toBe(false);
    await expect(guard.verifyReplyLock('group-1', 'owner-a')).resolves.toBe(false);
  });

  it('共享去重领取异常时失败关闭，不回退本地放行', async () => {
    const sharedState = new MemorySharedStateStore(() => 10_000);
    sharedState.claim = async () => {
      throw new Error('db down');
    };
    sharedState.claimJson = async () => {
      throw new Error('db down');
    };
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
    });

    await expect(guard.claimMessageId('msg-1')).rejects.toThrow('db down');
    await expect(guard.begin(message('msg-2'))).rejects.toThrow('db down');
  });

  it('本地锁不允许过期 owner 释放新 owner 的锁', async () => {
    let now = 10_000;
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      now: () => now,
    });
    await expect(guard.acquireReplyLock('group-1', 'old-owner', 1)).resolves.toBe(true);
    now += 1_000;
    await expect(guard.acquireReplyLock('group-1', 'new-owner', 10)).resolves.toBe(true);
    await guard.releaseReplyLock('group-1', 'old-owner');
    await expect(guard.acquireReplyLock('group-1', 'third-owner', 10)).resolves.toBe(false);

    await guard.releaseReplyLock('group-1', 'new-owner');
    await expect(guard.acquireReplyLock('group-1', 'third-owner', 10)).resolves.toBe(true);
  });

  it('回复锁可由同一 owner 续租，过期后不可复活', async () => {
    let now = 10_000;
    const sharedState = new MemorySharedStateStore(() => now);
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      sharedState,
      now: () => now,
    });
    await expect(guard.acquireReplyLock('group-1', 'owner-a', 1)).resolves.toBe(true);

    now += 500;
    await expect(guard.renewReplyLock('group-1', 'owner-a', 10)).resolves.toBe(true);
    await expect(guard.renewReplyLock('group-1', 'owner-b', 10)).resolves.toBe(false);
    now += 9_500;
    await expect(guard.verifyReplyLock('group-1', 'owner-a')).resolves.toBe(true);
    now += 1_000;
    await expect(guard.renewReplyLock('group-1', 'owner-a', 10)).resolves.toBe(false);
    await expect(guard.verifyReplyLock('group-1', 'owner-a')).resolves.toBe(false);
  });

  it('本地续租同步延长 claim，释放后可立即重新竞争', async () => {
    let now = 10_000;
    const registry = new GroupActivationRegistry();
    const guard = new ActivationGuard({ registry, now: () => now });
    await expect(guard.acquireReplyLock('group-1', 'owner-a', 1)).resolves.toBe(true);

    now += 500;
    await expect(guard.renewReplyLock('group-1', 'owner-a', 10)).resolves.toBe(true);
    now += 1_000;
    await expect(guard.acquireReplyLock('group-1', 'owner-b', 10)).resolves.toBe(false);
    await guard.releaseReplyLock('group-1', 'owner-a');
    await expect(guard.acquireReplyLock('group-1', 'owner-b', 10)).resolves.toBe(true);
  });

  it('共享锁不允许过期 owner 释放新 owner 的锁', async () => {
    let now = 10_000;
    const sharedState = new MemorySharedStateStore(() => now);
    const registry = new GroupActivationRegistry();
    const guard = new ActivationGuard({ registry, sharedState, now: () => now });
    await expect(guard.acquireReplyLock('group-1', 'old-owner', 1)).resolves.toBe(true);
    now += 1_000;
    await expect(guard.acquireReplyLock('group-1', 'new-owner', 10)).resolves.toBe(true);
    await guard.releaseReplyLock('group-1', 'old-owner');

    const competitor = new ActivationGuard({ registry, sharedState, now: () => now });
    await expect(competitor.acquireReplyLock('group-1', 'third-owner', 10)).resolves.toBe(false);
    await guard.releaseReplyLock('group-1', 'new-owner');
    const next = new ActivationGuard({ registry, sharedState, now: () => now });
    await expect(next.acquireReplyLock('group-1', 'third-owner', 10)).resolves.toBe(true);
  });
});

describe('ActivationGuard verifyCommit', () => {
  it.each([
    ['qa_mode', (input: ActivationCommitInput) => { input.qaModeEnabled = true; }],
    ['activation_expired', (input: ActivationCommitInput) => { input.activation = null; }],
    ['activation_changed', (input: ActivationCommitInput) => { input.activationVersion += 1; }],
    ['activation_changed', (input: ActivationCommitInput) => { input.activationGeneration += 1; }],
    ['budget_exhausted', (input: ActivationCommitInput) => {
      input.activation = { ...input.activation!, replyCount: input.policy.activationMaxReplies! };
    }],
    ['ticket_stale', (input: ActivationCommitInput) => { input.ticket = { ...input.ticket, owner: 'old-owner' }; }],
    ['lock_lost', (input: ActivationCommitInput) => { input.lockOwner = 'other-owner'; }],
  ] as const)('阻断 %s', async (reason, mutate) => {
    const { guard, input } = await commitFixture();
    mutate(input);
    await expect(guard.verifyCommit(input)).resolves.toEqual({ ok: false, reason });
  });

  it('activation 在 expiresAt 边界视为过期', async () => {
    const { guard, input, setNow } = await commitFixture();
    setNow(input.activation!.expiresAt);
    await expect(guard.verifyCommit(input)).resolves.toEqual({
      ok: false,
      reason: 'activation_expired',
    });
  });

  it('ticket 未进入 JUDGING 时阻断', async () => {
    const { guard, input, sharedState } = await commitFixture();
    const current = (await sharedState.getJson<Record<string, unknown>>(input.ticket.key))!;
    await sharedState.setJson(input.ticket.key, { ...current, status: 'RECEIVED' });
    await expect(guard.verifyCommit(input)).resolves.toEqual({ ok: false, reason: 'ticket_stale' });
  });

  it('判官耗时超过 timeout 加两秒（至少五秒）时阻断', async () => {
    const { guard, input } = await commitFixture();
    input.judgedAt -= 5_001;
    await expect(guard.verifyCommit(input)).resolves.toEqual({
      ok: false,
      reason: 'judge_stale',
    });
  });

  it('所有条件有效且 judgedAt 恰好五秒前时允许提交', async () => {
    const { guard, input } = await commitFixture();
    input.judgedAt -= 5_000;
    await expect(guard.verifyCommit(input)).resolves.toEqual({ ok: true, reason: 'ok' });
  });

  it('已过期的答疑模式不阻断提交', async () => {
    const { guard, input } = await commitFixture();
    input.qaModeEnabled = true;
    input.qaModeExpiresAt = 99_999;
    await expect(guard.verifyCommit(input)).resolves.toEqual({ ok: true, reason: 'ok' });
  });
});

describe('ActivationGuard 判官熔断', () => {
  it('达到失败阈值后打开，到期关闭，成功重置且群之间隔离', () => {
    let now = 1_000;
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      now: () => now,
      circuitFailureThreshold: 2,
      circuitWindowSeconds: 10,
      circuitOpenSeconds: 5,
    });
    guard.recordJudgeFailure('group-1');
    expect(guard.isJudgeCircuitOpen('group-1')).toBe(false);
    guard.recordJudgeFailure('group-1');
    expect(guard.isJudgeCircuitOpen('group-1')).toBe(true);
    expect(guard.isJudgeCircuitOpen('group-2')).toBe(false);
    now = 5_999;
    expect(guard.isJudgeCircuitOpen('group-1')).toBe(true);
    now = 6_000;
    expect(guard.isJudgeCircuitOpen('group-1')).toBe(false);

    guard.recordJudgeFailure('group-1');
    guard.recordJudgeSuccess('group-1');
    guard.recordJudgeFailure('group-1');
    expect(guard.isJudgeCircuitOpen('group-1')).toBe(false);
  });

  it('失败计数在窗口边界重置', () => {
    let now = 0;
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      now: () => now,
      circuitFailureThreshold: 2,
      circuitWindowSeconds: 10,
    });
    guard.recordJudgeFailure('group-1');
    now = 10_000;
    guard.recordJudgeFailure('group-1');
    expect(guard.isJudgeCircuitOpen('group-1')).toBe(false);
  });

  it('单实例本地去重缓存过期后被清扫，不随消息量无界增长', async () => {
    let now = 1_000;
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      now: () => now,
    });
    for (let index = 0; index < 50; index += 1) {
      await guard.claimMessageId(`message-${index}`);
      guard.markStreamHandled(`message-${index}`);
    }
    const locals = guard as unknown as {
      localClaims: Map<string, unknown>;
      localStreamHandled: Map<string, unknown>;
    };
    expect(locals.localClaims.size).toBe(50);
    expect(locals.localStreamHandled.size).toBe(50);

    now += 900_000 + 61_000;
    await guard.claimMessageId('message-next');

    expect(locals.localClaims.size).toBeLessThanOrEqual(1);
    expect(locals.localStreamHandled.size).toBeLessThanOrEqual(1);
  });

  it('提交阻断事件携带群与消息标识，便于归因', async () => {
    const events: ActivationGuardEvent[] = [];
    const guard = new ActivationGuard({
      registry: new GroupActivationRegistry(),
      now: () => 1_000,
      onEvent: (event) => events.push(event),
    });
    const ticket: ActivationGuardTicket = {
      key: 'process-key',
      owner: 'owner-1',
      conversationId: 'group-1',
      messageId: 'message-1',
      source: 'stream',
    };
    const input: ActivationCommitInput = {
      ticket,
      qaModeEnabled: false,
      activation: null,
      activationVersion: 0,
      activationGeneration: 0,
      judgedAt: 1_000,
      policy,
      lockOwner: 'owner-1',
      replyLockSeconds: 10,
    };

    await expect(guard.verifyCommit(input)).resolves.toMatchObject({
      ok: false,
      reason: 'activation_expired',
    });
    expect(events.find((event) => event.type === 'commit_blocked')).toMatchObject({
      conversationId: 'group-1',
      messageId: 'message-1',
      reason: 'activation_expired',
    });
  });
});
