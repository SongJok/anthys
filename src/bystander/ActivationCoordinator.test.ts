import { describe, expect, it, vi } from 'vitest';
import { MemorySharedStateStore } from '../cluster/SharedStateStore.js';
import {
  createDefaultBystanderPolicy,
  type GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import type { InboundMessage } from '../types/core.js';
import { ActivationCoordinator } from './ActivationCoordinator.js';
import type { ActivationDecisionRecord } from './ActivationDecisionLog.js';
import { ActivationGuard } from './ActivationGuard.js';
import type {
  ActivationJudgeInput,
  ActivationVerdict,
} from './ActivationJudge.js';
import { GroupActivationRegistry } from './GroupActivationRegistry.js';
import { GroupTranscriptBuffer } from './GroupTranscriptBuffer.js';

const BASE_TIME = Date.UTC(2026, 10, 28, 6, 0, 0);

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId: 'activation-message-1',
    conversationId: 'cid-activation',
    conversationType: '2',
    senderStaffId: 'open-dingtalk-user',
    senderNick: '王五',
    isAtBot: false,
    text: '那第二个问题呢？',
    rawPayload: { source: 'dws' },
    timestamp: BASE_TIME,
    ...overrides,
  };
}

const DIRECTED: ActivationVerdict = {
  directed: true,
  needsReply: true,
  confidence: 0.93,
  intent: 'follow_up',
  reason: '承接机器人刚才列出的两个问题',
};

function setup(options: {
  policy?: Partial<GroupBystanderPolicy>;
  verdict?: ActivationVerdict | Error;
  active?: boolean;
  refreshPolicy?: () => Promise<GroupBystanderPolicy | null>;
  resolveStaffId?: () => Promise<string | null>;
  isBotSender?: (input: InboundMessage) => boolean;
  onOutcome?: (record: ActivationDecisionRecord) => void;
} = {}) {
  const clock = { now: BASE_TIME };
  const sharedState = new MemorySharedStateStore(() => clock.now);
  const registry = new GroupActivationRegistry({
    sharedState,
    now: () => clock.now,
  });
  const guard = new ActivationGuard({
    sharedState,
    registry,
    now: () => clock.now,
  });
  const buffer = new GroupTranscriptBuffer({ defaultWindowSize: 20 });
  const policy = createDefaultBystanderPolicy('cid-activation', {
    activationEnabled: true,
    activationDebounceMs: 0,
    ...options.policy,
  });
  const judgeFn = vi.fn(async (_input: ActivationJudgeInput) => {
    const verdict = options.verdict ?? DIRECTED;
    if (verdict instanceof Error) throw verdict;
    return verdict;
  });
  const coordinator = new ActivationCoordinator({
    registry,
    guard,
    buffer,
    judge: { judge: judgeFn },
    now: () => clock.now,
    ...(options.refreshPolicy ? { refreshPolicy: options.refreshPolicy } : {}),
    ...(options.isBotSender ? { isBotSender: options.isBotSender } : {}),
    ...(options.onOutcome ? { onOutcome: options.onOutcome } : {}),
    resolveStaffId: options.resolveStaffId ?? (async () => 'resolved-staff-id'),
  });
  return {
    clock,
    sharedState,
    registry,
    guard,
    buffer,
    coordinator,
    policy,
    judge: judgeFn,
    activate: async () => {
      if (options.active === false) return;
      await registry.touch(policy.conversationId, {
        source: 'at',
        senderNick: '王五',
        senderStaffId: 'sender-staff-id',
      });
    },
  };
}

describe('ActivationCoordinator', () => {
  it.each([
    ['disabled', { activationEnabled: false }],
    ['muted', { bystanderEnabled: false }],
    ['muted', { proactiveReplyEnabled: false }],
    ['qa_mode', { qaModeEnabled: true, qaModeExpiresAt: BASE_TIME + 60_000 }],
  ] as const)('%s 时完全旁路激活分支并回退原链路', async (reason, override) => {
    const context = setup({ policy: override });
    await context.activate();
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toEqual({ handled: false, reason });
    expect(context.judge).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('未激活或消息过期时不调用判官', async () => {
    const inactive = setup({ active: false });
    const stale = setup();
    await stale.activate();
    const reply = vi.fn();

    await expect(
      inactive.coordinator.handle(
        { message: message(), policy: inactive.policy },
        reply,
      ),
    ).resolves.toEqual({ handled: false, reason: 'inactive' });
    await expect(
      stale.coordinator.handle(
        {
          message: message({ timestamp: BASE_TIME - 31_000 }),
          policy: stale.policy,
        },
        reply,
      ),
    ).resolves.toEqual({ handled: true, reason: 'stale_message' });
    expect(inactive.judge).not.toHaveBeenCalled();
    expect(stale.judge).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('定向消息解析 staffId、回复并续期，重复投递只处理一次', async () => {
    const context = setup();
    await context.activate();
    const reply = vi.fn(async () => ({ sent: true, text: '第二个问题是…' }));

    const first = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );
    const duplicate = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );
    const state = await context.registry.getActive('cid-activation');

    expect(first).toEqual({ handled: true, reason: 'replied', verdict: DIRECTED });
    expect(duplicate).toEqual({ handled: true, reason: 'duplicate' });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(state?.replyCount).toBe(1);
    expect(state?.lastReplySnippet).toBe('第二个问题是…');
    expect(state?.lastTargetStaffId).toBe('resolved-staff-id');
    expect(state?.expiresAt).toBe(BASE_TIME + 300_000);
  });

  it('判官熔断后回退原旁听，不吞消息', async () => {
    const context = setup();
    await context.activate();
    context.guard.recordJudgeFailure('cid-activation');
    context.guard.recordJudgeFailure('cid-activation');
    context.guard.recordJudgeFailure('cid-activation');
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toEqual({ handled: false, reason: 'circuit_open' });
    expect(context.judge).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('长回复期间持续续租群锁，其他实例不能并发进入', async () => {
    vi.useFakeTimers();
    try {
      const context = setup({ policy: { activationReplyLockSeconds: 1 } });
      await context.activate();
      const renew = vi.spyOn(context.guard, 'renewReplyLock');
      let releaseReply!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pendingReply = new Promise<void>((resolve) => {
        releaseReply = resolve;
      });
      const reply = vi.fn(async () => {
        markStarted();
        await pendingReply;
        return { sent: true, text: '长回复完成' };
      });

      const handling = context.coordinator.handle(
        { message: message(), policy: context.policy },
        reply,
      );
      await started;
      for (let elapsed = 0; elapsed < 5; elapsed += 1) {
        context.clock.now += 400;
        await vi.advanceTimersByTimeAsync(400);
      }

      expect(renew).toHaveBeenCalled();
      const competitor = new ActivationGuard({
        registry: context.registry,
        sharedState: context.sharedState,
        now: () => context.clock.now,
      });
      await expect(
        competitor.acquireReplyLock('cid-activation', 'competitor', 10),
      ).resolves.toBe(false);

      releaseReply();
      await expect(handling).resolves.toMatchObject({ reason: 'replied' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('回复锁续租失败会中止在途回复且不续期', async () => {
    vi.useFakeTimers();
    try {
      const context = setup({ policy: { activationReplyLockSeconds: 1 } });
      await context.activate();
      const before = await context.registry.getActive('cid-activation');
      const renew = vi.spyOn(context.guard, 'renewReplyLock');
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const reply = vi.fn(
        async (_message: InboundMessage, _verdict: ActivationVerdict, _state: unknown, signal: AbortSignal) => {
          markStarted();
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { sent: false };
        },
      );

      const handling = context.coordinator.handle(
        { message: message(), policy: context.policy },
        reply,
      );
      await started;
      renew.mockResolvedValue(false);
      context.clock.now += 400;
      await vi.advanceTimersByTimeAsync(400);

      await expect(handling).resolves.toMatchObject({ reason: 'reply_failed' });
      expect((await context.registry.getActive('cid-activation'))?.version).toBe(before?.version);
    } finally {
      vi.useRealTimers();
    }
  });

  it('DWS 与 Stream 的同文案跨来源重复消息被抑制', async () => {
    const context = setup();
    await context.activate();
    const reply = vi.fn(async () => ({ sent: true }));

    await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );
    const duplicate = await context.coordinator.handle(
      {
        message: message({
          messageId: 'stream-copy',
          rawPayload: { source: 'stream' },
        }),
        policy: context.policy,
      },
      reply,
    );

    expect(duplicate).toEqual({ handled: true, reason: 'duplicate' });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'not_directed',
      { ...DIRECTED, directed: false, needsReply: false, intent: 'side_chat' as const },
      false,
    ],
    ['low_confidence', { ...DIRECTED, confidence: 0.2 }, false],
    ['shadow_mode', DIRECTED, false],
    ['judge_error', new Error('模型不可用'), false],
  ] as const)('%s 保留原旁听回退语义', async (reason, verdict, handled) => {
    const context = setup({
      verdict,
      ...(reason === 'shadow_mode'
        ? { policy: { activationShadowMode: true } }
        : {}),
    });
    await context.activate();
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result.handled).toBe(handled);
    expect(result.reason).toBe(reason);
    expect(reply).not.toHaveBeenCalled();
  });

  it('对机器人说话但无需回复时结束激活判定，不重复进入旁听', async () => {
    const context = setup({
      verdict: { ...DIRECTED, needsReply: false, intent: 'thanks' },
    });
    await context.activate();
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: true, reason: 'no_reply_needed' });
    expect(reply).not.toHaveBeenCalled();
  });

  it('回复预算耗尽后不调用判官', async () => {
    const context = setup({
      policy: { activationMaxReplies: 1, activationReplyWindowSeconds: 600 },
    });
    await context.activate();
    await context.registry.recordReply('cid-activation', context.policy, {
      replySnippet: '上一条回复',
    });
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toEqual({ handled: false, reason: 'budget_exhausted' });
    expect(context.judge).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it.each([
    {
      reason: 'qa_mode',
      patch: {
        qaModeEnabled: true,
        qaModeExpiresAt: BASE_TIME + 60_000,
      },
    },
    { reason: 'disabled', patch: { activationEnabled: false } },
    { reason: 'muted', patch: { bystanderEnabled: false } },
    { reason: 'muted', patch: { proactiveReplyEnabled: false } },
  ] as const)('判官期间切换为 $reason，提交前阻断激活回复', async ({ reason, patch }) => {
    let currentPolicy: GroupBystanderPolicy;
    const context = setup({
      refreshPolicy: async () => currentPolicy,
    });
    currentPolicy = context.policy;
    await context.activate();
    context.judge.mockImplementation(async () => {
      currentPolicy = { ...currentPolicy, ...patch };
      return DIRECTED;
    });
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: false, reason });
    expect(reply).not.toHaveBeenCalled();
    expect((await context.registry.getActive('cid-activation'))?.replyCount).toBe(0);
  });

  it('解析投递身份期间开启 QA 时，发送前再次阻断', async () => {
    let currentPolicy: GroupBystanderPolicy;
    const context = setup({
      refreshPolicy: async () => currentPolicy,
      resolveStaffId: async () => {
        currentPolicy = {
          ...currentPolicy,
          qaModeEnabled: true,
          qaModeExpiresAt: BASE_TIME + 60_000,
        };
        return 'resolved-staff-id';
      },
    });
    currentPolicy = context.policy;
    await context.activate();
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: false, reason: 'qa_mode' });
    expect(reply).not.toHaveBeenCalled();
    expect((await context.registry.getActive('cid-activation'))?.replyCount).toBe(0);
  });

  it('投递前开启 QA 且未发送时回退原链路，不吞掉消息', async () => {
    let currentPolicy: GroupBystanderPolicy;
    const context = setup({ refreshPolicy: async () => currentPolicy });
    currentPolicy = context.policy;
    await context.activate();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      async () => {
        currentPolicy = {
          ...currentPolicy,
          qaModeEnabled: true,
          qaModeExpiresAt: BASE_TIME + 60_000,
        };
        return { sent: false };
      },
    );

    expect(result).toMatchObject({ handled: false, reason: 'reply_failed' });
    expect((await context.registry.getActive('cid-activation'))?.replyCount).toBe(0);
  });

  it('判官期间 Stream 接管真实 @ 主链时，DWS 激活副本不再回复', async () => {
    const context = setup();
    await context.activate();
    context.judge.mockImplementation(async () => {
      context.guard.markStreamHandled('activation-message-1');
      return DIRECTED;
    });
    const reply = vi.fn();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: true, reason: 'stream_handled' });
    expect(reply).not.toHaveBeenCalled();
  });

  it('回复已投递后开启 QA 时不再续期，也不回退产生第二回复', async () => {
    let currentPolicy: GroupBystanderPolicy;
    const context = setup({ refreshPolicy: async () => currentPolicy });
    currentPolicy = context.policy;
    await context.activate();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      async () => {
        currentPolicy = {
          ...currentPolicy,
          qaModeEnabled: true,
          qaModeExpiresAt: BASE_TIME + 60_000,
        };
        return { sent: true, text: '已投递回复' };
      },
    );

    expect(result).toMatchObject({ handled: true, reason: 'qa_mode' });
    expect((await context.registry.getActive('cid-activation'))?.replyCount).toBe(0);
  });

  it('投递前异常回退原旁听，不把消息标成已处理', async () => {
    const context = setup();
    await context.activate();
    const reply = vi.fn(async () => {
      throw new Error('身份解析失败');
    });

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toEqual({ handled: false, reason: 'reply_failed', verdict: DIRECTED });
    expect((await context.registry.getActive('cid-activation'))?.replyCount).toBe(0);
  });

  it('已尝试投递后异常不回退原旁听，避免第二回复', async () => {
    const context = setup();
    await context.activate();
    const before = await context.registry.getActive('cid-activation');
    const reply = vi.fn(async (_message: InboundMessage, _verdict: ActivationVerdict, _state: unknown, _signal: AbortSignal, markDeliveryAttempt: () => void) => {
      markDeliveryAttempt();
      throw new Error('卡片发送失败');
    });

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );
    const after = await context.registry.getActive('cid-activation');

    expect(result).toMatchObject({ handled: true, reason: 'reply_failed' });
    expect(after?.version).toBe(before?.version);
    expect(after?.replyCount).toBe(0);
  });

  it('已尝试投递后即使正常返回 sent=false 也不回退原旁听', async () => {
    const context = setup();
    await context.activate();
    const reply = vi.fn(async (_message: InboundMessage, _verdict: ActivationVerdict, _state: unknown, _signal: AbortSignal, markDeliveryAttempt: () => void) => {
      markDeliveryAttempt();
      return { sent: false };
    });

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: true, reason: 'reply_failed' });
  });

  it('另一入口已接管投递时抑制激活且不回退原旁听', async () => {
    const context = setup();
    await context.activate();
    const reply = vi.fn(async () => ({ sent: false, deliverySuppressed: true }));

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: true, reason: 'stream_handled' });
  });

  it('回复锁竞争时有界等待，锁释放后继续处理', async () => {
    const context = setup();
    await context.activate();
    const originalAcquire = context.guard.acquireReplyLock.bind(context.guard);
    const acquire = vi.spyOn(context.guard, 'acquireReplyLock');
    acquire
      .mockImplementationOnce(async () => false)
      .mockImplementation(originalAcquire);
    const reply = vi.fn(async () => ({ sent: true, text: '等待后回复' }));

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      reply,
    );

    expect(result).toMatchObject({ handled: true, reason: 'replied' });
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('发送前共享状态读取异常时回退原旁听链路', async () => {
    const context = setup();
    await context.activate();
    const originalGetActive = context.registry.getActive.bind(context.registry);
    let firstRead = true;
    context.registry.getActive = async (conversationId: string) => {
      if (firstRead) {
        firstRead = false;
        throw new Error('db down');
      }
      return originalGetActive(conversationId);
    };
    const reply = vi.fn();

    await expect(
      context.coordinator.handle(
        { message: message(), policy: context.policy },
        reply,
      ),
    ).resolves.toEqual({ handled: false, reason: 'reply_failed' });
    expect(context.judge).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('共享去重领取异常时回退原旁听链路', async () => {
    const context = setup();
    await context.activate();
    context.sharedState.claim = async () => {
      throw new Error('db down');
    };
    context.sharedState.claimJson = async () => {
      throw new Error('db down');
    };
    const reply = vi.fn();

    await expect(
      context.coordinator.handle(
        { message: message(), policy: context.policy },
        reply,
      ),
    ).resolves.toEqual({ handled: false, reason: 'reply_failed' });
    expect(context.judge).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('等回复锁超时过久触发 judge_stale 阻断（judgedAt 在等锁前记录）', async () => {
    const clock = { now: BASE_TIME };
    const sharedState = new MemorySharedStateStore(() => clock.now);
    const registry = new GroupActivationRegistry({ sharedState, now: () => clock.now });
    const guard = new ActivationGuard({ sharedState, registry, now: () => clock.now });
    const buffer = new GroupTranscriptBuffer({ defaultWindowSize: 20 });
    const policy = createDefaultBystanderPolicy('cid-activation', {
      activationEnabled: true,
      activationDebounceMs: 0,
      activationJudgeTimeoutMs: 4_000,
    });
    let attempts = 0;
    vi.spyOn(guard, 'acquireReplyLock').mockImplementation(async () => {
      attempts += 1;
      return attempts >= 2;
    });
    const coordinator = new ActivationCoordinator({
      registry,
      guard,
      buffer,
      judge: { judge: vi.fn(async () => DIRECTED) },
      now: () => clock.now,
      sleep: async () => {
        clock.now += 7_000;
      },
      resolveStaffId: async () => 'resolved-staff-id',
    });
    await registry.touch(policy.conversationId, { source: 'at', senderNick: '王五' });
    const reply = vi.fn();

    const result = await coordinator.handle({ message: message(), policy }, reply);

    expect(result).toMatchObject({ handled: true, reason: 'commit_blocked' });
    expect(reply).not.toHaveBeenCalled();
  });

  it('等回复锁期间群内出现新消息时抑制回复（context_moved）', async () => {
    const clock = { now: BASE_TIME };
    const sharedState = new MemorySharedStateStore(() => clock.now);
    const registry = new GroupActivationRegistry({ sharedState, now: () => clock.now });
    const guard = new ActivationGuard({ sharedState, registry, now: () => clock.now });
    const buffer = new GroupTranscriptBuffer({ defaultWindowSize: 20 });
    const policy = createDefaultBystanderPolicy('cid-activation', {
      activationEnabled: true,
      activationDebounceMs: 0,
    });
    let attempts = 0;
    vi.spyOn(guard, 'acquireReplyLock').mockImplementation(async () => {
      attempts += 1;
      return attempts >= 2;
    });
    const coordinator = new ActivationCoordinator({
      registry,
      guard,
      buffer,
      judge: { judge: vi.fn(async () => DIRECTED) },
      now: () => clock.now,
      sleep: async () => {
        buffer.append({
          conversationId: 'cid-activation',
          messageId: 'newer-msg',
          senderStaffId: 'other',
          senderNick: '李四',
          text: '插一句',
          isAtBot: false,
          timestamp: clock.now + 100,
        });
      },
    });
    await registry.touch(policy.conversationId, { source: 'at', senderNick: '王五' });
    const reply = vi.fn();

    const result = await coordinator.handle({ message: message(), policy }, reply);

    expect(result).toMatchObject({ handled: true, reason: 'context_moved' });
    expect(reply).not.toHaveBeenCalled();
  });

  it('已尝试投递后返回 sent=false 且期间开启 QA，仍不回退避免双回复', async () => {
    let currentPolicy: GroupBystanderPolicy;
    const context = setup({ refreshPolicy: async () => currentPolicy });
    currentPolicy = context.policy;
    await context.activate();

    const result = await context.coordinator.handle(
      { message: message(), policy: context.policy },
      async (
        _msg,
        _verdict,
        _state,
        _signal,
        markDeliveryAttempt,
      ) => {
        markDeliveryAttempt();
        currentPolicy = {
          ...currentPolicy,
          qaModeEnabled: true,
          qaModeExpiresAt: BASE_TIME + 60_000,
        };
        return { sent: false };
      },
    );

    expect(result).toMatchObject({ handled: true, reason: 'reply_failed' });
  });

  it('发送期间同代际并发 @ 推进 version，已发送回复仍记账并触发 onReply', async () => {
    const onReply = vi.fn();
    const clock = { now: BASE_TIME };
    const sharedState = new MemorySharedStateStore(() => clock.now);
    const registry = new GroupActivationRegistry({ sharedState, now: () => clock.now });
    const guard = new ActivationGuard({ sharedState, registry, now: () => clock.now });
    const buffer = new GroupTranscriptBuffer({ defaultWindowSize: 20 });
    const policy = createDefaultBystanderPolicy('cid-activation', {
      activationEnabled: true,
      activationDebounceMs: 0,
      activationMaxReplies: 2,
    });
    const coordinator = new ActivationCoordinator({
      registry,
      guard,
      buffer,
      judge: { judge: vi.fn(async () => DIRECTED) },
      now: () => clock.now,
      resolveStaffId: async () => 'staff-wang',
      onReply,
    });
    await registry.touch(policy.conversationId, { source: 'at', senderNick: '王五' });
    let capturedStaffId: string | null | undefined;

    const result = await coordinator.handle(
      { message: message(), policy },
      async (_msg, _verdict, _state, _signal, markAttempt, resolvedStaffId) => {
        capturedStaffId = resolvedStaffId;
        markAttempt();
        await registry.touch(policy.conversationId, { source: 'at', senderNick: '李四' });
        return { sent: true, text: '已发送答案' };
      },
    );

    expect(capturedStaffId).toBe('staff-wang');
    expect(result).toMatchObject({ handled: true, reason: 'replied' });
    expect(onReply).toHaveBeenCalledOnce();
    const active = await registry.getActive(policy.conversationId);
    expect(active?.replyCount).toBe(1);
    expect(active?.lastReplySnippet).toBe('已发送答案');
  });

  it('确认未发送后的策略读取异常仍回退原旁听链路', async () => {
    let refreshCalls = 0;
    const context = setup({
      refreshPolicy: async () => {
        refreshCalls += 1;
        if (refreshCalls === 3) throw new Error('db down');
        return contextPolicy;
      },
    });
    await context.activate();
    const contextPolicy = context.policy;
    const reply = vi.fn(async () => ({ sent: false }));

    await expect(
      context.coordinator.handle(
        { message: message(), policy: context.policy },
        reply,
      ),
    ).resolves.toEqual({ handled: false, reason: 'reply_failed' });
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('机器人自身、空正文和非群消息不进入判官', async () => {
    const context = setup({ isBotSender: (input) => input.senderStaffId === 'robot' });
    await context.activate();
    const reply = vi.fn();

    for (const [input, reason] of [
      [message({ senderStaffId: 'robot' }), 'bot_message'],
      [message({ text: '  ' }), 'empty_message'],
      [message({ conversationType: '1' }), 'not_group'],
      [message({ isAtBot: true }), 'not_group'],
    ] as const) {
      await expect(
        context.coordinator.handle({ message: input, policy: context.policy }, reply),
      ).resolves.toEqual({ handled: false, reason });
    }
    expect(context.judge).not.toHaveBeenCalled();
  });

  it('引用消息仅有 messageId 时从 GroupTranscriptBuffer 回填发送者与正文并透传给判官与回复器', async () => {
    const context = setup();
    await context.activate();
    context.buffer.append({
      conversationId: 'cid-activation',
      messageId: 'bot-msg-99',
      senderStaffId: 'robot',
      senderNick: '小钉',
      text: '建议先排查连接池超时设置',
      isAtBot: false,
      timestamp: BASE_TIME - 1_000,
    });
    const reply = vi.fn(async (msg: InboundMessage) => ({
      sent: true,
      text: msg.quotedMessage?.text ?? '',
    }));

    const res = await context.coordinator.handle(
      {
        message: message({
          messageId: 'quote-follow-1',
          text: '怎么调整这个参数？',
          quotedMessage: { messageId: 'bot-msg-99' },
        }),
        policy: context.policy,
      },
      reply,
    );

    expect(res.reason).toBe('replied');
    expect(context.judge.mock.calls[0]?.[0]?.quotedMessage).toEqual({
      messageId: 'bot-msg-99',
      senderStaffId: 'robot',
      senderNick: '小钉',
      text: '建议先排查连接池超时设置',
    });
    expect(reply.mock.calls[0]?.[0]?.quotedMessage?.text).toBe(
      '建议先排查连接池超时设置',
    );
  });

  it('onOutcome 记录实质判定结果（含影子、低置信、非对机器人），跳过未激活与禁用噪声', async () => {
    const outcomes: ActivationDecisionRecord[] = [];
    const inactiveCtx = setup({ onOutcome: (rec) => outcomes.push(rec) });
    await inactiveCtx.coordinator.handle(
      { message: message({ messageId: 'skip-inactive' }), policy: inactiveCtx.policy },
      vi.fn(async () => ({ sent: true, text: 'ok' })),
    );
    await inactiveCtx.coordinator.handle(
      {
        message: message({ messageId: 'skip-disabled' }),
        policy: createDefaultBystanderPolicy('cid-activation', { activationEnabled: false }),
      },
      vi.fn(async () => ({ sent: true, text: 'ok' })),
    );
    expect(outcomes).toHaveLength(0);

    const shadowCtx = setup({
      policy: { activationShadowMode: true },
      onOutcome: (rec) => outcomes.push(rec),
    });
    await shadowCtx.activate();
    await shadowCtx.coordinator.handle(
      { message: message({ messageId: 'hit-shadow', text: '那接下来看哪里？' }), policy: shadowCtx.policy },
      vi.fn(),
    );

    const lowCtx = setup({
      verdict: {
        directed: true,
        needsReply: true,
        confidence: 0.4,
        intent: 'question',
        reason: '不确定是否在问机器人',
      },
      onOutcome: (rec) => outcomes.push(rec),
    });
    await lowCtx.activate();
    await lowCtx.coordinator.handle(
      { message: message({ messageId: 'hit-low', text: '你们看下' }), policy: lowCtx.policy },
      vi.fn(),
    );

    const activeCtx = setup({ onOutcome: (rec) => outcomes.push(rec) });
    await activeCtx.activate();
    await activeCtx.coordinator.handle(
      { message: message({ messageId: 'hit-replied', text: '再看下错误率' }), policy: activeCtx.policy },
      vi.fn(async () => ({ sent: true, text: 'ok' })),
    );

    expect(outcomes.map((item) => [item.messageId, item.outcome, item.shadow])).toEqual([
      ['hit-shadow', 'shadow_mode', true],
      ['hit-low', 'low_confidence', false],
      ['hit-replied', 'replied', false],
    ]);
    expect(outcomes[0]?.verdict?.intent).toBe('follow_up');
  });
});
