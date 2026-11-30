import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsRegistry } from '../admin-api/metrics.js';
import { ActivationCoordinator } from '../bystander/ActivationCoordinator.js';
import { ActivationGuard } from '../bystander/ActivationGuard.js';
import type { ActivationVerdict } from '../bystander/ActivationJudge.js';
import { GroupActivationRegistry } from '../bystander/GroupActivationRegistry.js';
import { GroupTranscriptBuffer } from '../bystander/GroupTranscriptBuffer.js';
import { MessageDeliveryArbiter } from '../bystander/MessageDeliveryArbiter.js';
import { MemorySharedStateStore } from '../cluster/SharedStateStore.js';
import { RunControlRegistry } from '../harness/RunControlRegistry.js';
import {
  createDefaultBystanderPolicy,
  type GroupBystanderPolicy,
} from '../types/bystander-and-memory.js';
import type { AgentStreamEvent, InboundMessage, RunResult } from '../types/core.js';
import type { MemoryAndBystanderContext } from './memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from './toolsAndGovernance.js';

const streamState = vi.hoisted(() => ({
  robotHandler: null as ((message: { headers?: { messageId?: string }; data: string }) => void) | null,
  dwsOnMessage: null as ((message: InboundMessage) => Promise<void>) | null,
  dwsAllowed: new Set<string>(),
  cards: [] as Array<{ outTrackId: string; userId: string; conversationId: string; params: Record<string, string> }>,
  updates: [] as Array<{ outTrackId: string; content: string; isFinalize: boolean }>,
}));

vi.mock('dingtalk-stream', () => ({
  DWClient: class FakeDWClient {
    registerCallbackListener(
      topic: string,
      handler: (message: { headers?: { messageId?: string }; data: string }) => void,
    ) {
      if (topic.includes('bot/message')) {
        streamState.robotHandler = handler;
      }
      return this;
    }
    socketCallBackResponse() {}
    async connect() {}
    disconnect() {}
  },
  TOPIC_ROBOT: '/v1.0/im/bot/message/callback',
  TOPIC_CARD: '/v1.0/card/instances/callback',
}));

vi.mock('../dingtalk/CardStreamer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dingtalk/CardStreamer.js')>();
  return {
    ...actual,
    OpenApiCardApi: class FakeOpenApiCardApi {
      async createAndDeliver(input: {
        outTrackId: string;
        params: Record<string, string>;
        deliver: { userId: string; conversationId: string };
      }) {
        streamState.cards.push({
          outTrackId: input.outTrackId,
          userId: input.deliver.userId,
          conversationId: input.deliver.conversationId,
          params: input.params,
        });
      }
      async streamingUpdate(update: {
        outTrackId: string;
        content: string;
        isFinalize: boolean;
      }) {
        streamState.updates.push({
          outTrackId: update.outTrackId,
          content: update.content,
          isFinalize: update.isFinalize,
        });
      }
    },
  };
});

vi.mock('../bystander/DwsGroupMessageListener.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bystander/DwsGroupMessageListener.js')>();
  return {
    ...actual,
    DwsGroupMessageListener: class FakeDwsGroupMessageListener {
      public isRunning = false;
      constructor(
        private readonly options: {
          onMessage: (message: InboundMessage) => Promise<void>;
        },
      ) {
        streamState.dwsOnMessage = options.onMessage;
      }
      start() {
        this.isRunning = true;
      }
      stop() {
        this.isRunning = false;
      }
      setAllowedConversations(ids: Iterable<string>) {
        streamState.dwsAllowed = new Set(ids);
      }
      addAllowedConversation(id: string): boolean {
        const trimmed = id.trim();
        if (!trimmed || streamState.dwsAllowed.has(trimmed)) return false;
        streamState.dwsAllowed.add(trimmed);
        return true;
      }
      get allowedConversations() {
        return [...streamState.dwsAllowed];
      }
      get allowedCount() {
        return streamState.dwsAllowed.size;
      }
    },
  };
});

import { setupDingTalkIngress } from './dingtalkIngress.js';

function streamRobotPayload(
  msgId: string,
  text: string,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    msgId,
    conversationId: 'cid-group-1',
    conversationType: '2',
    conversationTitle: '研发群',
    senderStaffId: 'staff-1',
    senderNick: '张三',
    isInAtList: true,
    msgtype: 'text',
    text: { content: `@小钉 ${text}` },
    createAt: Date.now(),
    ...overrides,
  });
}

function dwsInbound(
  messageId: string,
  text: string,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    messageId,
    conversationId: 'cid-group-1',
    conversationType: '2',
    conversationTitle: '研发群',
    senderStaffId: 'open-user-1',
    senderNick: '张三',
    cardDeliverUserId: '',
    isAtBot: false,
    text,
    rawPayload: { source: 'dws_event' },
    timestamp: Date.now(),
    ...overrides,
  };
}

const tempDirs: string[] = [];
const activeIngresses: Array<{ stopBystanderListener: () => void; stopGateway: () => void }> = [];

async function setupIngressHarness(options: {
  policyOverrides?: Partial<GroupBystanderPolicy>;
  defaultBystanderEnabled?: boolean;
  knownGroups?: Array<{ conversationId: string; title: string | null }>;
  syncFromDws?: () => Promise<unknown>;
  resolveStaffId?: (openId: string) => Promise<string | null>;
  verdict?: ActivationVerdict;
  handleBystanderAnswer?: string;
  onHandleMessage?: (
    msg: InboundMessage,
    emit: (e: AgentStreamEvent) => void,
    ctx: { policies: Map<string, GroupBystanderPolicy>; configCenter: EventEmitter },
  ) => Promise<void> | void;
  onHandleBystander?: (
    msg: InboundMessage,
    emit: (e: AgentStreamEvent) => void,
    ctx: { policies: Map<string, GroupBystanderPolicy>; configCenter: EventEmitter },
  ) => Promise<void> | void;
} = {}) {
  const hostDir = mkdtempSync(join(tmpdir(), 'dingtalk-ingress-act-'));
  tempDirs.push(hostDir);
  const sharedState = new MemorySharedStateStore();
  const activationRegistry = new GroupActivationRegistry({ sharedState });
  const activationGuard = new ActivationGuard({ sharedState, registry: activationRegistry });
  const deliveryArbiter = new MessageDeliveryArbiter({ sharedState });
  const transcriptBuffer = new GroupTranscriptBuffer();
  const policies = new Map<string, GroupBystanderPolicy>([
    [
      'cid-group-1',
      createDefaultBystanderPolicy('cid-group-1', {
        bystanderEnabled: true,
        proactiveReplyEnabled: true,
        activationEnabled: true,
        activationDebounceMs: 0,
        activationMaxReplies: 1,
        ...options.policyOverrides,
      }),
    ],
  ]);

  const authManager = Object.assign(new EventEmitter(), {
    pending: [] as Array<{ conversationId: string; messageId?: string; resume?: boolean }>,
    takePending() {
      const items = [...this.pending];
      this.pending = [];
      return items;
    },
    dispose() {},
  });
  const identityService = Object.assign(new EventEmitter(), {
    pendingByStaff: new Map<string, Array<{ conversationId: string; messageId?: string; resume?: boolean }>>(),
    takePending(staffId: string) {
      const items = [...(this.pendingByStaff.get(staffId) ?? [])];
      this.pendingByStaff.delete(staffId);
      return items;
    },
    status: async () => ({ linked: false }),
    dispose() {},
  });

  const configEmitter = new EventEmitter();
  const configCenter = Object.assign(configEmitter, {
    getDingTalkConfig: () => ({
      clientId: 'cid',
      clientSecret: 'secret',
      robotCode: 'robot-code',
      cardTemplateId: 'tpl-1',
      adminStaffIds: ['staff-1'],
      dwsCliEnabled: true,
      webSearchEnabled: false,
    }),
    getLLMConfig: () => ({
      provider: 'openai-compatible' as const,
      baseUrl: 'https://example.invalid',
      apiKey: 'k',
      model: 'm',
      temperature: 0,
      enableNativeReasoning: false,
      persona: { name: '小钉', rolePrompt: '', speakingStyle: '' },
    }),
    getBystanderConfig: () => ({
      ...createDefaultBystanderPolicy('default'),
      bystanderEnabled: options.defaultBystanderEnabled ?? true,
    }),
    isAdmin: (staffId: string) => staffId === 'staff-1',
    listGroupPolicies: async () => [...policies.values()],
    updateGroupPolicy: async (conversationId: string, patch: Partial<GroupBystanderPolicy>) => {
      const prev = policies.get(conversationId) ?? createDefaultBystanderPolicy(conversationId);
      const next = { ...prev, ...patch };
      policies.set(conversationId, next);
      return next;
    },
  });

  const handleMessageCalls: InboundMessage[] = [];
  const handleBystanderCalls: InboundMessage[] = [];
  const triageCalls: InboundMessage[] = [];

  const verdict: ActivationVerdict = options.verdict ?? {
    directed: true,
    needsReply: true,
    confidence: 0.92,
    intent: 'follow_up',
    reason: '继续刚才问题',
  };

  const resolveStaffIdFn = vi.fn(
    options.resolveStaffId ?? (async () => 'staff-1'),
  );

  const judgeFn = vi.fn(async () => verdict);
  const activationCoordinator = new ActivationCoordinator({
    registry: activationRegistry,
    guard: activationGuard,
    judge: { judge: judgeFn },
    buffer: transcriptBuffer,
    refreshPolicy: async (cid) => policies.get(cid) ?? createDefaultBystanderPolicy(cid),
    resolveStaffId: (message) => resolveStaffIdFn(message.senderStaffId),
  });

  const fakeResult = (answer: string): RunResult => ({
    answer,
    reasoning: '',
    usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, steps: 1, durationMs: 10 },
  });

  const memory = {
    transcriptBuffer,
    policyProvider: {
      getPolicy: async (cid: string) =>
        policies.get(cid) ?? createDefaultBystanderPolicy(cid),
    },
    triage: {
      evaluate: vi.fn(async (msg: InboundMessage) => {
        triageCalls.push(msg);
        return {
          action: 'SILENT' as const,
          confidence: 0,
          triggerReason: 'NONE' as const,
          extractedQuery: '',
          rationale: 'fallback',
        };
      }),
    },
    cooldown: { markReplied: vi.fn() },
    activationRegistry,
    activationGuard,
    activationCoordinator,
    deliveryArbiter,
    groupNotifyAll: {},
    groupReport: {},
    groupWorkspace: {},
    personIdentity: {
      resolve: async (msg: InboundMessage) => ({
        personKey: `staff:${msg.senderStaffId}`,
      }),
    },
    personIdentityStore: {},
    personSettings: {},
    personalMemory: {},
    repository: {
      ensureConversation: async () => ({
        id: 'conv-1',
        conversationKey: 'group:cid-group-1',
        conversationType: '2',
        createdAt: 0,
      }),
      clearMessages: async () => 0,
    },
    harness: {
      handleMessage: vi.fn(async (msg: InboundMessage, opts: { emit: (e: AgentStreamEvent) => void }) => {
        handleMessageCalls.push(msg);
        await options.onHandleMessage?.(msg, opts.emit, { policies, configCenter });
        const answer = `回复:${msg.text}`;
        opts.emit({ type: 'answer_delta', content: answer });
        return fakeResult(answer);
      }),
      handleBystanderMessage: vi.fn(async (msg: InboundMessage, opts: { emit: (e: AgentStreamEvent) => void }) => {
        handleBystanderCalls.push(msg);
        await options.onHandleBystander?.(msg, opts.emit, { policies, configCenter });
        const answer = options.handleBystanderAnswer ?? `激活回复:${msg.text}`;
        opts.emit({ type: 'answer_delta', content: answer });
        return fakeResult(answer);
      }),
      investigate: vi.fn(async () => null),
    },
  } as unknown as MemoryAndBystanderContext;

  const tools = {
    adminTextSender: { send: vi.fn(async () => ({ ok: true, failed: [] })) },
    mediaSender: { send: vi.fn(async () => ({ ok: true })) },
    pendingActions: { ttlSeconds: 300, put: vi.fn() },
    identityService,
    authManager,
    personalAssistant: {},
    executionPolicy: { allows: () => true },
    toolRegistry: {
      dwsAuthorizationGate: async () => null,
      assembleTools: async () => [],
      workspace: { hostDir, sandboxDir: '/workspace' },
    },
    testcaseWorkspaces: { resolveActiveForConversation: async () => null },
    transcriptArchiveEnabled: false,
    groupTranscriptArchive: { append: async () => undefined },
  } as unknown as ToolsAndGovernanceContext;

  const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const fakeDb = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
  };

  const ingress = await setupDingTalkIngress({
    db: fakeDb as never,
    configCenter: configCenter as never,
    traceStore: { append: async () => undefined, query: async () => ({ items: [], total: 0 }) } as never,
    feedbackStore: { append: async () => undefined },
    groupDirectory: {
      upsertGroupTitle: async () => undefined,
      getGroup: async () => null,
      listDistinctBotNames: async () => [],
      listGroups: async () => options.knownGroups ?? [],
      ...(options.syncFromDws ? { syncFromDws: options.syncFromDws } : {}),
    } as never,
    whitelistStore: { get: async () => null } as never,
    whitelist: {
      isStaffAllowed: async () => true,
      isOpenIdAllowed: async () => true,
      resolveStaffId: resolveStaffIdFn,
    } as never,
    runControl: new RunControlRegistry(Date.now, { maxActiveRuns: 2 }),
    metrics: new MetricsRegistry(),
    sharedState,
    clusterEnabled: false,
    isLeader: () => true,
    redactionEnabled: false,
    harnessLogger: silentLogger,
    gatewayLogger: silentLogger,
    cardLogger: silentLogger,
    tools,
    runtimes: { workerRegistry: {} } as never,
    memory,
    jobStore: {
      enqueue: vi.fn(),
      list: async () => [],
      cancel: async () => null,
      resume: async () => null,
      deleteCheckpoint: async () => undefined,
    } as never,
    getSchedulers: () => ({} as never),
    setActiveClient: () => undefined,
    resetTokenCache: () => undefined,
    getAccessToken: async () => 'token',
  });

  await ingress.startGateway();
  await ingress.startBystanderListener();
  activeIngresses.push(ingress);

  return {
    ingress,
    policies,
    configCenter,
    transcriptBuffer,
    activationRegistry,
    activationGuard,
    deliveryArbiter,
    authManager,
    identityService,
    handleMessageCalls,
    handleBystanderCalls,
    triageCalls,
    resolveStaffIdFn,
    judgeFn,
    tools,
    hostDir,
  };
}

describe('dingtalkIngress 群激活集成装配', () => {
  beforeEach(() => {
    streamState.robotHandler = null;
    streamState.dwsOnMessage = null;
    streamState.dwsAllowed = new Set();
    streamState.cards = [];
    streamState.updates = [];
  });

  afterEach(() => {
    while (activeIngresses.length > 0) {
      const item = activeIngresses.pop()!;
      item.stopBystanderListener();
      item.stopGateway();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    vi.useRealTimers();
  });

  it('群聊 @ 后执行 /retry 与 DWS 授权自动续跑，不会被 MessageDeliveryArbiter 误抑制', async () => {
    const h = await setupIngressHarness();

    streamState.robotHandler?.({
      headers: { messageId: 'cb-1' },
      data: streamRobotPayload('biz-1', '帮我看下昨天报错'),
    });
    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(1);
    });

    streamState.robotHandler?.({
      headers: { messageId: 'cb-2' },
      data: streamRobotPayload('biz-2', '/retry'),
    });
    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(2);
    });

    h.authManager.pending.push({
      conversationId: 'cid-group-1',
      messageId: 'biz-1',
      resume: true,
    });
    h.authManager.emit('login-success', { staffId: 'staff-1', status: { userName: '张三' } });
    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(3);
    });

    h.identityService.pendingByStaff.set('staff-1', [
      { conversationId: 'cid-group-1', messageId: 'biz-1', resume: true },
    ]);
    h.identityService.emit('login-success', {
      staffId: 'staff-1',
      status: { record: { userName: '张三', profile: 'default' } },
    });
    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(4);
    });
  });

  it('activationMaxReplies=1 时 @ 正常回复不消耗预算，首次非 @ 续接成功、第二次命中预算上限回退旁听', async () => {
    const h = await setupIngressHarness({
      policyOverrides: { activationMaxReplies: 1 },
    });

    streamState.robotHandler?.({
      headers: { messageId: 'cb-at' },
      data: streamRobotPayload('biz-at', '查下订单服务'),
    });
    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(1);
    });

    const afterAt = await h.activationRegistry.getActive('cid-group-1');
    expect(afterAt?.replyCount).toBe(0);

    await streamState.dwsOnMessage?.(dwsInbound('dws-follow-1', '继续看下日志'));
    expect(h.handleBystanderCalls).toHaveLength(1);
    expect(h.triageCalls).toHaveLength(0);
    expect(streamState.cards.at(-1)?.userId).toBe('staff-1');

    const afterFirstFollow = await h.activationRegistry.getActive('cid-group-1');
    expect(afterFirstFollow?.replyCount).toBe(1);

    await streamState.dwsOnMessage?.(dwsInbound('dws-follow-2', '还有别的问题吗'));
    expect(h.handleBystanderCalls).toHaveLength(1);
    expect(h.triageCalls).toHaveLength(1);
  });

  it('resolveStaffId 抛错时安全降级为纯文本 @昵称，不阻塞激活回复', async () => {
    const h = await setupIngressHarness({
      resolveStaffId: async () => {
        throw new Error('directory unavailable');
      },
    });
    await h.activationRegistry.touch('cid-group-1', { source: 'at', senderNick: '张三' });

    await streamState.dwsOnMessage?.(dwsInbound('dws-err-staff', '继续查一下'));

    expect(h.handleBystanderCalls).toHaveLength(1);
    expect(streamState.cards.at(-1)?.userId).toBe('');
    expect(streamState.updates.at(-1)?.content).toContain('@张三');
  });

  it('refreshBystanderListenGroups 不再订阅 bystanderEnabled=false 且 activationEnabled=true 的群', async () => {
    const h = await setupIngressHarness();
    h.policies.set(
      'cid-disabled-bystander',
      createDefaultBystanderPolicy('cid-disabled-bystander', {
        bystanderEnabled: false,
        activationEnabled: true,
      }),
    );

    await h.ingress.refreshBystanderListenGroups();

    const listening = new Set(h.ingress.getAllowedListenConversations());
    expect(listening.has('cid-group-1')).toBe(true);
    expect(listening.has('cid-disabled-bystander')).toBe(false);
  });

  it('同 messageId 同时经 Stream @ 与 DWS 到达时只执行一次且不重复投递', async () => {
    const h = await setupIngressHarness();
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });

    await Promise.all([
      Promise.resolve().then(() =>
        streamState.robotHandler?.({
          headers: { messageId: 'cb-dup-1' },
          data: streamRobotPayload('dup-msg-1', '继续看这个异常'),
        }),
      ),
      streamState.dwsOnMessage?.(dwsInbound('dup-msg-1', '继续看这个异常')),
    ]);

    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(1);
    });
    expect(h.handleBystanderCalls).toHaveLength(0);
    expect(h.triageCalls).toHaveLength(0);
  });

  it('群策略关闭群激活后通过 groupPolicy:changed 生命周期自动关闭当前激活窗口', async () => {
    const h = await setupIngressHarness();
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });
    expect(await h.activationRegistry.getActive('cid-group-1')).not.toBeNull();

    const before = h.policies.get('cid-group-1')!;
    const after = createDefaultBystanderPolicy('cid-group-1', {
      bystanderEnabled: true,
      proactiveReplyEnabled: true,
      activationEnabled: false,
    });
    h.policies.set('cid-group-1', after);
    h.configCenter.emit('groupPolicy:changed', {
      scope: 'groupPolicy',
      before,
      after,
      at: Date.now(),
    });

    await vi.waitFor(async () => {
      expect(await h.activationRegistry.getActive('cid-group-1')).toBeNull();
    });
  });

  it('答疑模式优先于 activationEnabled，不调用激活判官并走原旁听/答疑链路', async () => {
    const h = await setupIngressHarness({
      policyOverrides: {
        qaModeEnabled: true,
        qaModeExpiresAt: Date.now() + 60_000,
        activationEnabled: true,
      },
    });
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });

    await streamState.dwsOnMessage?.(
      dwsInbound('dws-qa-precedence', '请问这个报错码是什么意思？'),
    );

    expect(h.judgeFn).not.toHaveBeenCalled();
    expect(h.handleBystanderCalls).toHaveLength(0);
    expect(h.triageCalls).toHaveLength(1);
  });

  it('超长回答导出文档附件前若 deliveryLease 已失效，则取消调用 mediaSender.send', async () => {
    const h = await setupIngressHarness({
      handleBystanderAnswer: '详细排查步骤：'.repeat(400),
    });
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });

    let leaseRevoked = false;
    const origAcquire = h.deliveryArbiter.acquire.bind(h.deliveryArbiter);
    vi.spyOn(h.deliveryArbiter, 'acquire').mockImplementation(
      async (messageId, source, opts) => {
        const res = await origAcquire(messageId, source, opts);
        if (res.kind !== 'acquired') return res;
        const origLease = res.lease;
        return {
          ...res,
          lease: {
            verify: async () =>
              !leaseRevoked && (await origLease.verify()),
            markDelivered: () => origLease.markDelivered(),
            release: () => origLease.release(),
          },
        };
      },
    );

    const workspace = (
      h.tools.toolRegistry as unknown as { workspace: { hostDir: string } }
    ).workspace;
    const realHostDir = workspace.hostDir;
    Object.defineProperty(workspace, 'hostDir', {
      get() {
        // tryDeliverOverflowDocument 读取 hostDir 生成文档，随后校验 lease，此处模拟投递租约刚好被抢占失效
        leaseRevoked = true;
        return realHostDir;
      },
    });

    await streamState.dwsOnMessage?.(
      dwsInbound('dws-overflow-lease', '把完整方案展开发一下'),
    );

    expect(h.handleBystanderCalls).toHaveLength(1);
    expect(h.tools.mediaSender.send).not.toHaveBeenCalled();
  });

  it('激活窗口内的 DWS 引用回复自动回填原文并注入【引用消息】上下文', async () => {
    const h = await setupIngressHarness();
    h.transcriptBuffer.append({
      conversationId: 'cid-group-1',
      messageId: 'bot-reply-1',
      senderStaffId: 'robot-code',
      senderNick: '小钉',
      text: '已查到昨天 502 来自 upstream 超时',
      isAtBot: false,
      timestamp: Date.now() - 2_000,
    });
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });

    await streamState.dwsOnMessage?.(
      dwsInbound('dws-quote-1', '这个超时值在哪里改？', {
        quotedMessage: { messageId: 'bot-reply-1' },
      }),
    );

    expect(h.handleBystanderCalls).toHaveLength(1);
    const passed = h.handleBystanderCalls[0]!;
    expect(passed.quotedMessage).toMatchObject({
      messageId: 'bot-reply-1',
      senderNick: '小钉',
      text: '已查到昨天 502 来自 upstream 超时',
    });
    expect(passed.text).toContain('【引用消息（小钉）】\n已查到昨天 502 来自 upstream 超时');
    expect(passed.text).toContain('这个超时值在哪里改？');
  });

  it('群内执行 /reset 或 /stop 会自动结束当前激活窗口', async () => {
    const h = await setupIngressHarness();
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });
    expect(await h.activationRegistry.getActive('cid-group-1')).not.toBeNull();

    streamState.robotHandler?.({
      headers: { messageId: 'cb-reset-1' },
      data: streamRobotPayload('biz-reset-1', '/reset'),
    });
    await vi.waitFor(async () => {
      expect(await h.activationRegistry.getActive('cid-group-1')).toBeNull();
    });

    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });
    expect(await h.activationRegistry.getActive('cid-group-1')).not.toBeNull();

    streamState.robotHandler?.({
      headers: { messageId: 'cb-stop-1' },
      data: streamRobotPayload('biz-stop-1', '/stop'),
    });
    await vi.waitFor(async () => {
      expect(await h.activationRegistry.getActive('cid-group-1')).toBeNull();
    });
  });

  it('激活状态下不用 @ 也可调用 group_qa_mode 开启答疑模式并正常发卡通知', async () => {
    const h = await setupIngressHarness({
      handleBystanderAnswer: '已开启本群答疑模式，持续 120 分钟。',
      onHandleBystander: (_msg, emit, { policies, configCenter }) => {
        const prev = policies.get('cid-group-1')!;
        const next = {
          ...prev,
          qaModeEnabled: true,
          qaModeExpiresAt: Date.now() + 7_200_000,
        };
        policies.set('cid-group-1', next);
        configCenter.emit('groupPolicy:changed', {
          scope: 'groupPolicy',
          before: prev,
          after: next,
          at: Date.now(),
        });
        emit({
          type: 'tool_end',
          toolName: 'group_qa_mode',
          summary: '已开启本群答疑模式',
          isError: false,
        });
      },
    });
    await h.activationRegistry.touch('cid-group-1', {
      source: 'at',
      senderNick: '张三',
    });

    await streamState.dwsOnMessage?.(
      dwsInbound('dws-qa-enable-1', '开启答疑模式'),
    );

    expect(h.handleBystanderCalls).toHaveLength(1);
    expect(h.triageCalls).toHaveLength(0);
    expect(streamState.cards).toHaveLength(1);
    expect(streamState.updates.at(-1)?.content).toContain('已开启本群答疑模式');
    // 开启答疑后不再以 reply 续期激活或消费预算，后续非 @ 直接走答疑路径
    const afterEnable = await h.activationRegistry.getActive('cid-group-1');
    expect(afterEnable?.version).toBe(1);
    expect(afterEnable?.replyCount).toBe(0);
    expect(afterEnable?.lastTrigger).toBe('at');

    h.judgeFn.mockClear();
    await streamState.dwsOnMessage?.(
      dwsInbound('dws-qa-follow-1', '答疑开启后接口为什么返回 500？'),
    );
    expect(h.judgeFn).not.toHaveBeenCalled();
    expect(h.triageCalls).toHaveLength(1);
  });

  it('群里 @ 机器人同样可开启答疑模式且不再以 reply 续期激活窗口', async () => {
    const h = await setupIngressHarness({
      onHandleMessage: (_msg, _emit, { policies, configCenter }) => {
        const prev = policies.get('cid-group-1')!;
        const next = {
          ...prev,
          qaModeEnabled: true,
          qaModeExpiresAt: Date.now() + 7_200_000,
        };
        policies.set('cid-group-1', next);
        configCenter.emit('groupPolicy:changed', {
          scope: 'groupPolicy',
          before: prev,
          after: next,
          at: Date.now(),
        });
      },
    });

    streamState.robotHandler?.({
      headers: { messageId: 'cb-at-qa-1' },
      data: streamRobotPayload('biz-at-qa-1', '开启答疑模式'),
    });

    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(1);
    });
    expect(streamState.cards).toHaveLength(1);
    const afterAtQa = await h.activationRegistry.getActive('cid-group-1');
    expect(afterAtQa?.lastTrigger).toBe('at');
    expect(afterAtQa?.replyCount).toBe(0);

    // 后续非 @ 消息直接跳过激活判官进入原旁听/答疑链路
    await streamState.dwsOnMessage?.(
      dwsInbound('dws-after-at-qa', '请问这个报错怎么处理？'),
    );
    expect(h.judgeFn).not.toHaveBeenCalled();
    expect(h.triageCalls).toHaveLength(1);
  });

  it('默认全组织群自动订阅监听：纳入未单独配策略的已知机器人群，保留显式关闭的群', async () => {
    const h = await setupIngressHarness({
      knownGroups: [
        { conversationId: 'cid-bigdata', title: '大数据组' },
        { conversationId: 'cid-muted', title: '静音测试群' },
      ],
    });
    h.policies.set(
      'cid-muted',
      createDefaultBystanderPolicy('cid-muted', { bystanderEnabled: false }),
    );

    await h.ingress.refreshBystanderListenGroups();
    const listening = new Set(h.ingress.getAllowedListenConversations());
    expect(listening.has('cid-group-1')).toBe(true);
    expect(listening.has('cid-bigdata')).toBe(true);
    expect(listening.has('cid-muted')).toBe(false);

    // 全局默认旁听关闭时，不再自动纳入未单独覆盖策略的群
    const hDisabled = await setupIngressHarness({
      defaultBystanderEnabled: false,
      knownGroups: [{ conversationId: 'cid-bigdata', title: '大数据组' }],
    });
    await hDisabled.ingress.refreshBystanderListenGroups();
    expect(hDisabled.ingress.getAllowedListenConversations()).not.toContain(
      'cid-bigdata',
    );
  });

  it('全新未来群首次收到 @ 时立即纳入 DWS 监听名单，且 /unmute 恢复激活能力', async () => {
    const h = await setupIngressHarness();
    expect(h.ingress.getAllowedListenConversations()).not.toContain('cid-future-1');

    streamState.robotHandler?.({
      headers: { messageId: 'cb-future-1' },
      data: streamRobotPayload('biz-future-1', '在吗', {
        conversationId: 'cid-future-1',
        conversationTitle: '新业务群',
      }),
    });

    await vi.waitFor(() => {
      expect(h.handleMessageCalls).toHaveLength(1);
    });
    expect(h.ingress.getAllowedListenConversations()).toContain('cid-future-1');
    expect(await h.activationRegistry.getActive('cid-future-1')).not.toBeNull();

    // /mute 后再 /unmute 恢复旁听、主动回复与群激活
    streamState.robotHandler?.({
      headers: { messageId: 'cb-mute-1' },
      data: streamRobotPayload('biz-mute-1', '/mute', {
        conversationId: 'cid-future-1',
      }),
    });
    await vi.waitFor(() => {
      expect(h.policies.get('cid-future-1')?.bystanderEnabled).toBe(false);
    });
    expect(h.policies.get('cid-future-1')?.activationEnabled).toBe(false);

    streamState.robotHandler?.({
      headers: { messageId: 'cb-unmute-1' },
      data: streamRobotPayload('biz-unmute-1', '/unmute', {
        conversationId: 'cid-future-1',
      }),
    });
    await vi.waitFor(() => {
      expect(h.policies.get('cid-future-1')?.bystanderEnabled).toBe(true);
    });
    expect(h.policies.get('cid-future-1')?.proactiveReplyEnabled).toBe(true);
    expect(h.policies.get('cid-future-1')?.activationEnabled).toBe(true);
  });

  it('启动后自动定时同步组织群目录并刷新 DWS 监听名单', async () => {
    vi.useFakeTimers();
    const prevSyncSeconds = process.env.GROUP_DIRECTORY_AUTO_SYNC_SECONDS;
    process.env.GROUP_DIRECTORY_AUTO_SYNC_SECONDS = '60';
    const dynamicKnown: Array<{ conversationId: string; title: string | null }> = [];
    const syncFromDws = vi.fn(async () => {
      dynamicKnown.push({ conversationId: 'cid-auto-discovered', title: '新拉机器人群' });
      return { total: 1, created: 1, updated: 0, unchanged: 0, withBots: 1, syncedAt: '' };
    });
    try {
      const h = await setupIngressHarness({
        knownGroups: dynamicKnown,
        syncFromDws,
      });
      expect(h.ingress.isBystanderListenRunning()).toBe(true);
      await vi.advanceTimersByTimeAsync(10_500);
      expect(syncFromDws).toHaveBeenCalledTimes(1);
      expect(h.ingress.getAllowedListenConversations()).toContain(
        'cid-auto-discovered',
      );
      h.ingress.stopBystanderListener();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(syncFromDws).toHaveBeenCalledTimes(1);
    } finally {
      if (prevSyncSeconds === undefined) {
        delete process.env.GROUP_DIRECTORY_AUTO_SYNC_SECONDS;
      } else {
        process.env.GROUP_DIRECTORY_AUTO_SYNC_SECONDS = prevSyncSeconds;
      }
    }
  });

  it('dws_event 群消息在旁听入口把 openDingTalkId 归一为真实 staffId，并保留 rawPayload.senderOpenDingTalkId', async () => {
    const h = await setupIngressHarness({
      resolveStaffId: async (openId) =>
        openId === 'open-user-1' ? '013526256623740528' : null,
    });
    await h.activationRegistry.touch('cid-group-1', { source: 'at', senderNick: '张三' });

    await streamState.dwsOnMessage?.(
      dwsInbound('dws-norm-1', '向我发起授权吧', {
        rawPayload: {
          source: 'dws_event',
          senderOpenDingTalkId: 'open-user-1',
        },
      }),
    );

    expect(h.handleBystanderCalls).toHaveLength(1);
    const received = h.handleBystanderCalls[0]!;
    expect(received.senderStaffId).toBe('013526256623740528');
    expect(received.cardDeliverUserId).toBe('013526256623740528');
    expect(received.rawPayload.senderStaffId).toBe('013526256623740528');
    expect(received.rawPayload.senderOpenDingTalkId).toBe('open-user-1');
  });

  it('dws_event 群消息无法解析 openDingTalkId 时保持未解析态，不误把 openId 当 staffId', async () => {
    const h = await setupIngressHarness({
      resolveStaffId: async () => null,
    });
    await h.activationRegistry.touch('cid-group-1', { source: 'at', senderNick: '张三' });

    await streamState.dwsOnMessage?.(
      dwsInbound('dws-unresolved-1', '继续查一下', {
        rawPayload: {
          source: 'dws_event',
          senderOpenDingTalkId: 'open-user-1',
        },
      }),
    );

    expect(h.handleBystanderCalls).toHaveLength(1);
    const received = h.handleBystanderCalls[0]!;
    expect(received.senderStaffId).toBe('open-user-1');
    expect(received.cardDeliverUserId).toBe('');
    expect(received.rawPayload.senderStaffId).toBeUndefined();
    expect(received.rawPayload.senderOpenDingTalkId).toBe('open-user-1');
  });
});
