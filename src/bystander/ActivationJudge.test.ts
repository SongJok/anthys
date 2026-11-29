import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundUsageRecord } from '../billing/backgroundUsage.js';
import type {
  ChatCompletionRequest,
  ChatModel,
  ChatStreamChunk,
} from '../types/core.js';
import { ActivationJudge, type ActivationJudgeInput } from './ActivationJudge.js';
import type { GroupActivationState } from './GroupActivationRegistry.js';

const activation: GroupActivationState = {
  conversationId: 'cid-g',
  generation: 0,
  activatedAt: 1_000,
  expiresAt: 301_000,
  lastTrigger: 'at',
  lastAtSenderNick: '王五',
  lastAtSenderStaffId: 'staff-a',
  lastReplyAt: 2_000,
  lastReplySnippet: '可以检查网关和接口两个方向',
  lastTargetNick: '王五',
  replyCount: 1,
  replyWindowStartedAt: 1_000,
  version: 2,
};

const input: ActivationJudgeInput = {
  conversationId: 'cid-g',
  current: {
    conversationId: 'cid-g',
    messageId: 'm-current',
    senderStaffId: 'staff-a',
    senderNick: '王五',
    text: '第二个方向具体怎么做？',
    isAtBot: false,
    timestamp: 3_000,
  },
  window: [
    {
      conversationId: 'cid-g',
      messageId: 'm-at',
      senderStaffId: 'staff-a',
      senderNick: '王五',
      text: '@小钉 接口 504 怎么排查？',
      isAtBot: true,
      timestamp: 1_000,
    },
    {
      conversationId: 'cid-g',
      messageId: 'm-bot',
      senderStaffId: 'robot',
      senderNick: '小钉',
      text: '可以检查网关和接口两个方向',
      isAtBot: false,
      timestamp: 2_000,
    },
    inputEntry(),
  ],
  activation,
};

function inputEntry() {
  return {
    conversationId: 'cid-g',
    messageId: 'm-current',
    senderStaffId: 'staff-a',
    senderNick: '王五',
    text: '第二个方向具体怎么做？',
    isAtBot: false,
    timestamp: 3_000,
  };
}

function model(
  chunks: ChatStreamChunk[],
  requests: ChatCompletionRequest[] = [],
  modelName = 'judge-model',
): ChatModel {
  return {
    modelName,
    async *streamChat(request) {
      requests.push(request);
      for (const chunk of chunks) yield chunk;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ActivationJudge', () => {
  it('使用无工具、低温度、关闭原生思维链的快判请求并归入 activation 用量', async () => {
    const requests: ChatCompletionRequest[] = [];
    const usage: BackgroundUsageRecord[] = [];
    const judge = new ActivationJudge({
      model: model(
        [
          {
            contentDelta:
              '{"directed":true,"needsReply":true,"confidence":1.4,"intent":"follow_up","reason":"承接上一条回答"}',
            usage: { totalTokens: 31, inputTokens: 21, outputTokens: 10 },
          },
        ],
        requests,
      ),
      onUsage: (record) => {
        usage.push(record);
      },
      now: (() => {
        let now = 10_000;
        return () => (now += 5);
      })(),
    });

    await expect(judge.judge(input)).resolves.toEqual({
      directed: true,
      needsReply: true,
      confidence: 1,
      intent: 'follow_up',
      reason: '承接上一条回答',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      tools: [],
      toolChoice: 'none',
      temperature: 0,
      enableNativeReasoning: false,
    });
    expect(requests[0]?.messages[1]?.content).toContain('最近一次 @ 发起人：王五');
    expect(requests[0]?.messages[1]?.content).toContain(
      '机器人最近回复：可以检查网关和接口两个方向',
    );
    expect(usage[0]).toMatchObject({
      worker: 'activation',
      model: 'judge-model',
      conversationId: 'cid-g',
      senderStaffId: 'staff-a',
      totalTokens: 31,
    });
  });

  it('畸形 confidence 不被强转为高置信，boolean/array 一律按 0 处理', async () => {
    const judge = new ActivationJudge({
      model: model([
        {
          contentDelta:
            '{"directed":true,"needsReply":true,"confidence":true,"intent":"follow_up","reason":"x"}',
        },
      ]),
    });
    await expect(judge.judge(input)).resolves.toMatchObject({
      directed: true,
      needsReply: true,
      confidence: 0,
    });

    const arrayJudge = new ActivationJudge({
      model: model([
        {
          contentDelta:
            '{"directed":true,"needsReply":true,"confidence":[0.9],"intent":"follow_up","reason":"x"}',
        },
      ]),
    });
    await expect(arrayJudge.judge(input)).resolves.toMatchObject({
      confidence: 0,
    });
  });

  it('按策略选择 proactive 或 default 模型角色', async () => {
    const roles: string[] = [];
    const judge = new ActivationJudge({
      model: (role) => {
        roles.push(role);
        return model([
          {
            contentDelta:
              '{"directed":false,"needsReply":true,"confidence":"bad","intent":"unknown","reason":""}',
          },
        ], [], role);
      },
    });

    await judge.judge(input, 4_000, 'proactive');
    await judge.judge(input, 4_000, 'default');

    expect(roles).toEqual(['proactive', 'default']);
  });

  it('保守解析非法输出：非定向、不需回复、零置信', async () => {
    const judge = new ActivationJudge({
      model: model([
        {
          contentDelta:
            '```json\n{"directed":"yes","needsReply":true,"confidence":null,"intent":"question"}\n```',
        },
      ]),
    });

    await expect(judge.judge(input)).resolves.toMatchObject({
      directed: false,
      needsReply: false,
      confidence: 0,
      intent: 'question',
    });
  });

  it.each(['not json', '[]', '{broken'])('非法响应 %s 抛出异常', async (raw) => {
    const judge = new ActivationJudge({ model: model([{ contentDelta: raw }]) });
    await expect(judge.judge(input)).rejects.toThrow();
  });

  it('超时后拒绝并记录告警', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const hanging: ChatModel = {
      modelName: 'slow-model',
      async *streamChat() {
        await new Promise<void>(() => undefined);
        yield { contentDelta: '{}' } satisfies ChatStreamChunk;
      },
    };
    const judge = new ActivationJudge({ model: hanging, logger: { warn } });
    const pending = judge.judge(input, 50);
    const assertion = expect(pending).rejects.toThrow('timeout after 50ms');

    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(warn).toHaveBeenCalledOnce();
  });

  it('超时后中止底层模型流，避免继续消耗 token', async () => {
    vi.useFakeTimers();
    let captured: AbortSignal | undefined;
    let aborted = false;
    const hanging: ChatModel = {
      modelName: 'slow-model',
      async *streamChat(_request, signal) {
        captured = signal;
        signal?.addEventListener('abort', () => {
          aborted = true;
        });
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { contentDelta: '{}' } satisfies ChatStreamChunk;
      },
    };
    const judge = new ActivationJudge({ model: hanging });
    const pending = judge.judge(input, 50);
    const assertion = expect(pending).rejects.toThrow('timeout after 50ms');

    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(captured).toBeDefined();
    expect(aborted).toBe(true);
  });

  it('未传单次 timeoutMs 时遵循构造器配置的 timeoutMs', async () => {
    vi.useFakeTimers();
    const hanging: ChatModel = {
      modelName: 'slow-model',
      async *streamChat() {
        await new Promise<void>(() => undefined);
        yield { contentDelta: '{}' } satisfies ChatStreamChunk;
      },
    };
    const judge = new ActivationJudge({ model: hanging, timeoutMs: 25 });
    const pending = judge.judge(input);
    const assertion = expect(pending).rejects.toThrow('timeout after 25ms');

    await vi.advanceTimersByTimeAsync(25);
    await assertion;
  });

  it('传入 quotedMessage 时将引用上下文注入判官提示，未传时省略', async () => {
    const requests: ChatCompletionRequest[] = [];
    const judge = new ActivationJudge({
      model: model(
        [
          {
            contentDelta: JSON.stringify({
              directed: true,
              needs_reply: true,
              confidence: 0.91,
              intent: 'follow_up',
              reason: '引用了机器人回复继续追问',
            }),
          },
        ],
        requests,
      ),
    });

    await judge.judge({
      ...input,
      quotedMessage: {
        messageId: 'q-1',
        senderNick: '小钉',
        text: '请先看 gateway 日志',
      },
    });
    expect(requests[0]?.messages[1]?.content).toContain(
      '最新消息引用了：[小钉] 请先看 gateway 日志',
    );

    await judge.judge(input);
    expect(requests[1]?.messages[1]?.content).not.toContain('最新消息引用了');
  });

  it('支持注入当前机器人名称（静态或 getter），并要求区分点名其他机器人', async () => {
    let activeName = '小钉助手';
    const requests: ChatCompletionRequest[] = [];
    const judge = new ActivationJudge({
      model: model(
        [
          {
            contentDelta: JSON.stringify({
              directed: false,
              needs_reply: false,
              confidence: 0.94,
              intent: 'side_chat',
              reason: '点名的是另一个机器人点仔',
            }),
          },
        ],
        requests,
      ),
      botName: () => activeName,
    });

    await judge.judge(input);
    expect(requests[0]?.messages[0]?.content).toContain('其他群成员或其他机器人');
    expect(requests[0]?.messages[0]?.content).toContain('开启或关闭答疑模式');
    expect(requests[0]?.messages[1]?.content).toContain('当前机器人名称：小钉助手');

    activeName = '研发小钉';
    await judge.judge({ ...input, botName: '覆盖名称' });
    expect(requests[1]?.messages[1]?.content).toContain('当前机器人名称：覆盖名称');
  });
});
