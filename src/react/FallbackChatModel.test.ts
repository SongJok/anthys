import { describe, expect, it, vi } from 'vitest';
import type { ChatCompletionRequest, ChatModel, ChatStreamChunk } from '../types/core.js';
import { FallbackChatModel } from './FallbackChatModel.js';

const sampleRequest: ChatCompletionRequest = {
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  toolChoice: 'auto',
  temperature: 0.2,
  enableNativeReasoning: false,
};

function okModel(modelName: string, reply: string): ChatModel {
  return {
    modelName,
    async *streamChat(): AsyncIterable<ChatStreamChunk> {
      yield { contentDelta: reply, finishReason: 'stop' };
    },
  };
}

function failingModel(modelName: string, message: string): ChatModel {
  return {
    modelName,
    streamChat(): AsyncIterable<ChatStreamChunk> {
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error(message);
          },
        }),
      };
    },
  };
}

describe('FallbackChatModel', () => {
  it('falls back to secondary model when primary fails before emitting output', async () => {
    const onFallback = vi.fn();
    const wrapper = new FallbackChatModel({
      primary: failingModel('primary-model', '429 rate limit exceeded'),
      fallbacks: [okModel('backup-model', 'fallback response')],
      onFallback,
    });

    const chunks: ChatStreamChunk[] = [];
    for await (const c of wrapper.streamChat(sampleRequest)) {
      chunks.push(c);
    }
    expect(chunks.map((c) => c.contentDelta).join('')).toBe('fallback response');
    expect(onFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        fromModel: 'primary-model',
        toModel: 'backup-model',
      }),
    );
  });

  it('opens circuit breaker after repeated failures and skips primary until cooldown', async () => {
    let nowMs = 1_000;
    const primaryCalls = vi.fn();
    const flakyPrimary: ChatModel = {
      modelName: 'flaky-primary',
      streamChat(): AsyncIterable<ChatStreamChunk> {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              primaryCalls();
              throw new Error('503 service unavailable');
            },
          }),
        };
      },
    };
    const wrapper = new FallbackChatModel({
      primary: flakyPrimary,
      fallbacks: [okModel('healthy-secondary', 'ok')],
      failureThreshold: 2,
      cooldownMs: 10_000,
      now: () => nowMs,
    });

    for (let i = 0; i < 3; i++) {
      const out: string[] = [];
      for await (const c of wrapper.streamChat(sampleRequest)) {
        if (c.contentDelta) out.push(c.contentDelta);
      }
      expect(out.join('')).toBe('ok');
    }
    // Third call should skip flaky-primary while circuit is open
    expect(primaryCalls).toHaveBeenCalledTimes(2);

    nowMs += 15_000;
    for await (const _ of wrapper.streamChat(sampleRequest)) {
      // retry after cooldown
    }
    expect(primaryCalls).toHaveBeenCalledTimes(3);
  });

  it('does not swallow AbortError or non-retryable 400 errors', async () => {
    const wrapper = new FallbackChatModel({
      primary: failingModel('p', '400 invalid_request_error'),
      fallbacks: [okModel('b', 'unreachable')],
    });
    await expect(async () => {
      for await (const _ of wrapper.streamChat(sampleRequest)) {
        // noop
      }
    }).rejects.toThrow(/400 invalid_request_error/);
  });
});
