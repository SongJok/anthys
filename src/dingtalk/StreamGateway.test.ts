import { describe, expect, it, vi } from 'vitest';
import { TOPIC_CARD, TOPIC_ROBOT } from 'dingtalk-stream';
import {
  StreamGateway,
  type StreamCallbackMessage,
  type StreamClient,
} from './StreamGateway.js';
import type { InboundMessage } from '../types/core.js';
import { GroupTranscriptBuffer } from '../bystander/GroupTranscriptBuffer.js';

class FakeClient implements StreamClient {
  public callback: ((message: StreamCallbackMessage) => void) | null = null;
  public topic: string | null = null;
  public callbacks = new Map<
    string,
    (message: StreamCallbackMessage) => void
  >();
  public acks: Array<[string, unknown]> = [];
  public connectCalls = 0;
  public disconnectCalls = 0;

  public registerCallbackListener(
    topic: string,
    callback: (message: StreamCallbackMessage) => void,
  ): unknown {
    this.topic = topic;
    this.callback = callback;
    this.callbacks.set(topic, callback);
    return this;
  }

  public socketCallBackResponse(messageId: string, result: unknown): void {
    this.acks.push([messageId, result]);
  }

  public async connect(): Promise<void> {
    this.connectCalls += 1;
  }

  public disconnect(): void {
    this.disconnectCalls += 1;
  }
}

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    msgId: 'msg-1',
    conversationId: 'cid-1',
    conversationType: '1',
    senderStaffId: 'staff-1',
    senderNick: '张三',
    msgtype: 'text',
    createAt: 1_700_000_000_000,
    text: { content: '你好' },
    ...overrides,
  });
}

describe('StreamGateway', () => {
  it('注册 TOPIC_ROBOT 并建立连接', async () => {
    const client = new FakeClient();
    const gateway = new StreamGateway({
      client,
      handler: async () => undefined,
    });
    await gateway.start();
    expect(client.topic).toBe(TOPIC_ROBOT);
    expect(client.connectCalls).toBe(1);

    gateway.stop();
    expect(client.disconnectCalls).toBe(1);
  });

  it('共享去重命中时跳过处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const claim = vi.fn(async () => false);
    const gateway = new StreamGateway({
      client,
      handler,
      dedupeStore: { claim },
    });
    await gateway.start();

    await gateway.dispatch(payload(), 'msg-9');

    expect(claim).toHaveBeenCalledWith('stream:msg-9', 600);
    expect(handler).not.toHaveBeenCalled();
  });

  it('业务 messageId 已被 DWS 领取时，真实 @ 消息仍由 Stream 主链处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const claimMessage = vi.fn(async () => false);
    const gateway = new StreamGateway({ client, handler, claimMessage });

    await gateway.dispatch(
      payload({
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 你好' },
      }),
      'msg-header-1',
    );

    expect(claimMessage).toHaveBeenCalledWith('msg-1');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({ isAtBot: true });
  });

  it('业务 messageId 已被 DWS 领取时，非 @ 旁听副本不进入任一处理链', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const bystanderHandler = vi.fn(async () => undefined);
    const claimMessage = vi.fn(async () => false);
    const gateway = new StreamGateway({
      client,
      handler,
      bystanderHandler,
      claimMessage,
    });

    await gateway.dispatch(
      payload({ conversationType: '2', atUsers: [] }),
      'msg-header-1',
    );

    expect(handler).not.toHaveBeenCalled();
    expect(bystanderHandler).not.toHaveBeenCalled();
  });

  it('共享 ingress 领取异常时，真实 @ 仍由 Stream 权威主链处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const claimMessage = vi.fn(async () => {
      throw new Error('db down');
    });
    const gateway = new StreamGateway({ client, handler, claimMessage });

    await gateway.dispatch(
      payload({
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 你好' },
      }),
      'msg-header-claim-error',
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({ isAtBot: true });
  });

  it('共享 ingress 领取异常时，非 @ 旁听副本失败关闭', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const bystanderHandler = vi.fn(async (_message: InboundMessage) => undefined);
    const claimMessage = vi.fn(async () => {
      throw new Error('db down');
    });
    const gateway = new StreamGateway({
      client,
      handler,
      bystanderHandler,
      claimMessage,
    });

    await gateway.dispatch(
      payload({ conversationType: '2', atUsers: [] }),
      'msg-header-claim-error',
    );

    expect(handler).not.toHaveBeenCalled();
    expect(bystanderHandler).not.toHaveBeenCalled();
  });

  it('共享去重异常时回退到本地去重', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const claim = vi.fn(async () => {
      throw new Error('db down');
    });
    const gateway = new StreamGateway({
      client,
      handler,
      dedupeStore: { claim },
    });
    await gateway.start();

    await gateway.dispatch(payload(), 'msg-10');
    await gateway.dispatch(payload(), 'msg-10');

    expect(handler).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(claim).toHaveBeenNthCalledWith(1, 'stream:msg-10', 600);
    expect(claim).toHaveBeenNthCalledWith(2, 'stream:msg-1', 600);
  });

  it('收到回调先 ACK 再异步处理', async () => {
    const client = new FakeClient();
    const gate: { release?: () => void } = {};
    const handled: InboundMessage[] = [];
    const handler = vi.fn(
      (message: InboundMessage) =>
        new Promise<void>((resolve) => {
          handled.push(message);
          gate.release = resolve;
        }),
    );
    const gateway = new StreamGateway({ client, handler });
    await gateway.start();

    client.callback?.({
      headers: { messageId: 'msg-1' },
      data: payload(),
    });

    expect(client.acks).toEqual([
      ['msg-1', { status: 'SUCCESS' }],
    ]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handled[0]?.text).toBe('你好');

    gate.release?.();
    await Promise.resolve();
  });

  it('群聊未 @ 机器人的消息直接忽略', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({ client, handler });

    await gateway.dispatch(
      payload({ conversationType: '2', atUsers: [] }),
      'msg-group-1',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('群聊 @ 机器人的消息正常处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const gateway = new StreamGateway({ client, handler });

    await gateway.dispatch(
      payload({
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 你好' },
      }),
      'msg-group-2',
    );
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({
      conversationType: '2',
      isAtBot: true,
      text: '你好',
    });
  });

  it('hasSeen 覆盖业务 msgId，并共享登记给其他实例的 DWS 去重', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const claim = vi.fn(async () => true);
    const gateway = new StreamGateway({
      client,
      handler,
      dedupeStore: { claim },
    });

    await gateway.dispatch(
      payload({
        msgId: 'msg-business-1',
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 你好' },
      }),
      'header-1',
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(gateway.hasSeen('header-1')).toBe(true);
    expect(gateway.hasSeen('msg-business-1')).toBe(true);
    expect(claim).toHaveBeenNthCalledWith(1, 'stream:header-1', 600);
    expect(claim).toHaveBeenNthCalledWith(2, 'stream:msg-business-1', 600);
  });

  it('DWS 已领取且业务 messageId 共享去重异常时，真实 @ 仍进入权威主链', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const claimMessage = vi.fn(async () => false);
    const claim = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('db down'));
    const gateway = new StreamGateway({
      client,
      handler,
      claimMessage,
      dedupeStore: { claim },
    });

    await gateway.dispatch(
      payload({
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 你好' },
      }),
      'msg-header-shared-error',
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenNthCalledWith(2, 'stream:msg-1', 600);
  });

  it('业务 msgId 已被其他实例领取时跳过处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const claim = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const gateway = new StreamGateway({
      client,
      handler,
      dedupeStore: { claim },
    });

    await gateway.dispatch(
      payload({ msgId: 'msg-business-claimed' }),
      'header-business-claimed',
    );

    expect(handler).not.toHaveBeenCalled();
    expect(claim).toHaveBeenNthCalledWith(2, 'stream:msg-business-claimed', 600);
  });

  it('群聊只有 @ 没有正文的消息仍交给主处理链路', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const gateway = new StreamGateway({ client, handler });

    await gateway.dispatch(
      payload({
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 ' },
      }),
      'msg-group-mention-only',
    );
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({
      conversationType: '2',
      isAtBot: true,
      text: '',
      mentionOnly: true,
    });
  });

  it('相同 messageId 只处理一次（钉钉重推去重）', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({ client, handler });

    await gateway.dispatch(payload(), 'msg-dup');
    await gateway.dispatch(payload(), 'msg-dup');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('非法 JSON 与非文本消息被忽略', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({ client, handler });

    await gateway.dispatch('{not-json', 'msg-bad');
    await gateway.dispatch(payload({ msgtype: 'picture' }), 'msg-pic');
    expect(handler).not.toHaveBeenCalled();
  });

  it('单聊文档分享卡片进入主处理链路且先执行白名单', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const isStaffAllowed = vi.fn(async () => true);
    const gateway = new StreamGateway({
      client,
      handler,
      whitelist: { isStaffAllowed },
    });
    const url = 'https://alidocs.dingtalk.com/i/nodes/gateway-doc';

    await gateway.dispatch(
      payload({
        msgtype: 'interactiveCard',
        interactiveCard: {
          cardData: JSON.stringify({
            title: '需求文档',
            url,
          }),
        },
      }),
      'msg-doc-card',
    );

    expect(isStaffAllowed).toHaveBeenCalledWith('staff-1', '张三');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({
      text: '[钉钉文档]',
      documentReferences: [{ url, title: '需求文档' }],
    });
  });

  it('群聊文档卡片未 @ 机器人时仍交给旁听链路', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async (_message: InboundMessage) => undefined);
    const bystanderHandler = vi.fn(async (_message: InboundMessage) => undefined);
    const transcriptBuffer = new GroupTranscriptBuffer();
    const gateway = new StreamGateway({
      client,
      handler,
      bystanderHandler,
      transcriptBuffer,
    });
    const url = 'https://alidocs.dingtalk.com/i/nodes/group-doc';

    await gateway.dispatch(
      payload({
        conversationType: '2',
        atUsers: [],
        msgtype: 'interactiveCard',
        interactiveCard: {
          title: '群内需求文档',
          url,
        },
      }),
      'msg-group-doc',
    );

    expect(handler).not.toHaveBeenCalled();
    expect(bystanderHandler).toHaveBeenCalledTimes(1);
    expect(transcriptBuffer.snapshot('cid-1')?.entries[0]?.text).toContain(url);
  });

  it('缺少 messageId 时不 ACK 也不处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({ client, handler });
    await gateway.start();

    client.callback?.({ headers: { messageId: '' }, data: payload() });

    expect(client.acks).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  it('handler 抛错时不让 dispatch 失败', async () => {
    const client = new FakeClient();
    const gateway = new StreamGateway({
      client,
      handler: async () => {
        throw new Error('db down');
      },
    });
    await expect(gateway.dispatch(payload(), 'msg-err')).resolves.toBeUndefined();
  });

  it('注册卡片回调并把按钮动作转成指令', async () => {
    const client = new FakeClient();
    const actions: Array<{ command: string; conversationId: string }> = [];
    const gateway = new StreamGateway({
      client,
      handler: async () => undefined,
      cardActionHandler: async (action) => {
        actions.push(action);
      },
    });
    await gateway.start();
    expect(client.callbacks.has(TOPIC_CARD)).toBe(true);

    const cardCallback = client.callbacks.get(TOPIC_CARD);
    cardCallback?.({
      headers: { messageId: 'card-1' },
      data: JSON.stringify({
        type: 'actionCallback',
        data: {
          outTrackId: 'track-1',
          conversationId: 'cid-1',
          conversationType: 2,
          userId: 'staff-1',
          cardPrivateData: { actionIds: ['stop'] },
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.acks).toContainEqual(['card-1', { status: 'SUCCESS' }]);
    expect(actions[0]).toMatchObject({
      command: '/stop',
      conversationId: 'cid-1',
      conversationType: '2',
    });
  });

  it('白名单拒绝的消息不写旁听缓冲、不回调处理链路', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const bystanderHandler = vi.fn(async () => undefined);
    const transcriptBuffer = new GroupTranscriptBuffer();
    const isStaffAllowed = vi.fn(async () => false);
    const gateway = new StreamGateway({
      client,
      handler,
      bystanderHandler,
      transcriptBuffer,
      whitelist: { isStaffAllowed },
    });

    await gateway.dispatch(
      payload({ conversationType: '2', atUsers: [] }),
      'msg-denied',
    );
    expect(isStaffAllowed).toHaveBeenCalledWith('staff-1', '张三');
    expect(handler).not.toHaveBeenCalled();
    expect(bystanderHandler).not.toHaveBeenCalled();
    expect(transcriptBuffer.snapshot('cid-1')?.entries ?? []).toHaveLength(0);
  });

  it('白名单判定异常按拒绝处理', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({
      client,
      handler,
      whitelist: {
        isStaffAllowed: async () => {
          throw new Error('db down');
        },
      },
    });

    await gateway.dispatch(payload(), 'msg-error');
    expect(handler).not.toHaveBeenCalled();
  });

  it('白名单放行后正常进入主处理链路', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({
      client,
      handler,
      whitelist: { isStaffAllowed: async () => true },
    });

    await gateway.dispatch(payload(), 'msg-allowed');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('未识别的卡片动作被忽略', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const gateway = new StreamGateway({
      client,
      handler: async () => undefined,
      cardActionHandler: handler,
    });
    await gateway.dispatchCardAction(
      JSON.stringify({
        data: { conversationId: 'cid-1', cardPrivateData: { actionIds: ['unknown'] } },
      }),
      'card-2',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('Stream 非@群旁听副本不登记 stream-handled，避免自我抑制', async () => {
    const client = new FakeClient();
    const bystanderHandler = vi.fn(async () => undefined);
    const markStreamHandled = vi.fn();
    const gateway = new StreamGateway({
      client,
      handler: async () => undefined,
      bystanderHandler,
      markStreamHandled,
    });

    await gateway.dispatch(
      payload({ conversationType: '2', atUsers: [] }),
      'msg-header-group',
    );

    expect(bystanderHandler).toHaveBeenCalledTimes(1);
    expect(markStreamHandled).not.toHaveBeenCalled();
  });

  it('Stream 群@主链仍登记 stream-handled，供 DWS 副本让渡', async () => {
    const client = new FakeClient();
    const handler = vi.fn(async () => undefined);
    const markStreamHandled = vi.fn();
    const gateway = new StreamGateway({
      client,
      handler,
      markStreamHandled,
    });

    await gateway.dispatch(
      payload({
        conversationType: '2',
        isInAtList: true,
        text: { content: '@小钉 你好' },
      }),
      'msg-header-at',
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(markStreamHandled).toHaveBeenCalledWith('msg-1');
  });
});
