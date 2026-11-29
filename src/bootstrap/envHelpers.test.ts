import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendTextFallback } from '../dingtalk/TextFallback.js';
import type { InboundMessage } from '../types/core.js';
import { sendSessionWebhook, surfaceSilentInvestigation } from './envHelpers.js';

vi.mock('../dingtalk/TextFallback.js', () => ({
  sendTextFallback: vi.fn(),
}));

function message(webhook?: string): InboundMessage {
  return {
    messageId: 'message-1',
    conversationId: 'group-1',
    conversationType: '2',
    senderStaffId: 'staff-1',
    senderNick: '张三',
    isAtBot: false,
    text: '问题',
    rawPayload: {
      source: 'dws_event',
      ...(webhook ? { sessionWebhook: webhook } : {}),
    },
    timestamp: 1_000,
  };
}

describe('sendSessionWebhook', () => {
  beforeEach(() => {
    vi.mocked(sendTextFallback).mockReset();
  });

  it('没有 sessionWebhook 时明确返回未投递', async () => {
    const logger = { warn: vi.fn() };

    await expect(
      sendSessionWebhook(message(), '回答', logger),
    ).resolves.toBe(false);
    expect(sendTextFallback).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { messageId: 'message-1' },
      'no sessionWebhook available for text fallback',
    );
  });

  it('全部分片发送成功时返回已投递', async () => {
    vi.mocked(sendTextFallback).mockResolvedValue({ ok: true, chunks: 2 });

    await expect(
      sendSessionWebhook(message('https://example.invalid/webhook'), '回答', {
        warn: vi.fn(),
      }),
    ).resolves.toBe(true);
  });

  it('部分或全部分片失败时返回未完整投递', async () => {
    vi.mocked(sendTextFallback).mockResolvedValue({
      ok: false,
      chunks: 2,
      error: '1/2 个分片发送失败',
    });

    await expect(
      sendSessionWebhook(message('https://example.invalid/webhook'), '回答', {
        warn: vi.fn(),
      }),
    ).resolves.toBe(false);
  });
});

describe('surfaceSilentInvestigation', () => {
  beforeEach(() => {
    vi.mocked(sendTextFallback).mockReset();
  });

  it('webhook 发送失败时抛错，避免误记浮出成功', async () => {
    vi.mocked(sendTextFallback).mockResolvedValue({
      ok: false,
      chunks: 1,
      error: '发送失败',
    });

    await expect(
      surfaceSilentInvestigation(
        message('https://example.invalid/webhook'),
        '答案',
        { warn: vi.fn() },
        () => {
          throw new Error('不应创建卡片');
        },
      ),
    ).rejects.toThrow('发送失败');
  });

  it('webhook 成功时直接返回，不创建卡片', async () => {
    vi.mocked(sendTextFallback).mockResolvedValue({ ok: true, chunks: 1 });
    const createStreamer = vi.fn();

    await expect(
      surfaceSilentInvestigation(
        message('https://example.invalid/webhook'),
        '答案',
        { warn: vi.fn() },
        createStreamer,
      ),
    ).resolves.toBeUndefined();
    expect(createStreamer).not.toHaveBeenCalled();
  });

  it('无 webhook 且卡片不可用时抛错', async () => {
    const streamer = {
      start: vi.fn(async () => undefined),
      handle: vi.fn(),
      finish: vi.fn(async () => undefined),
      isAvailable: false,
    };

    await expect(
      surfaceSilentInvestigation(message(), '答案', { warn: vi.fn() }, () => streamer),
    ).rejects.toThrow('卡片创建失败');
    expect(streamer.start).toHaveBeenCalledOnce();
    expect(streamer.finish).toHaveBeenCalledOnce();
  });
});
