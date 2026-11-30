import type {
  ChatCompletionRequest,
  ChatModel,
  ChatStreamChunk,
} from '../types/core.js';

export interface FallbackChatModelOptions {
  primary: ChatModel;
  fallbacks: ChatModel[];
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
  onFallback?: (info: {
    fromModel: string;
    toModel: string;
    reason: string;
  }) => void;
}

function isRetryableBeforeOutputError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (error.name === 'AbortError') return false;
  const msg = error.message.toLowerCase();
  if (
    msg.includes('400') ||
    msg.includes('invalid_request') ||
    msg.includes('context_length')
  ) {
    return false;
  }
  return true;
}

/**
 * 多模型自动降级与熔断包装器：
 * 按 `primary -> fallbacks[0] -> ...` 顺序尝试流式对话；
 * 仅在首个内容/工具分片输出前发生可恢复错误时切换备选模型，
 * 并对连续失败的后端触发短暂熔断冷却。
 */
export class FallbackChatModel implements ChatModel {
  private readonly primary: ChatModel;
  private readonly fallbacks: ChatModel[];
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onFallback?: FallbackChatModelOptions['onFallback'];
  private readonly circuitState = new Map<
    string,
    { failures: number; openUntilMs: number }
  >();

  constructor(options: FallbackChatModelOptions) {
    this.primary = options.primary;
    this.fallbacks = options.fallbacks;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 30_000);
    this.now = options.now ?? Date.now;
    this.onFallback = options.onFallback;
  }

  public get modelName(): string {
    return this.primary.modelName;
  }

  private isCircuitOpen(candidate: ChatModel): boolean {
    const entry = this.circuitState.get(candidate.modelName);
    if (!entry) return false;
    return this.now() < entry.openUntilMs;
  }

  private recordSuccess(candidate: ChatModel): void {
    this.circuitState.delete(candidate.modelName);
  }

  private recordFailure(candidate: ChatModel): void {
    const prev = this.circuitState.get(candidate.modelName) ?? {
      failures: 0,
      openUntilMs: 0,
    };
    const failures = prev.failures + 1;
    const openUntilMs =
      failures >= this.failureThreshold ? this.now() + this.cooldownMs : 0;
    this.circuitState.set(candidate.modelName, { failures, openUntilMs });
  }

  public async *streamChat(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ChatStreamChunk> {
    const ordered = [this.primary, ...this.fallbacks];
    const active = ordered.filter((m) => !this.isCircuitOpen(m));
    const candidates = active.length > 0 ? active : ordered;

    let lastError: unknown;
    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx];
      let emitted = false;
      try {
        for await (const chunk of candidate.streamChat(request, signal)) {
          if (
            chunk.contentDelta ||
            chunk.reasoningDelta ||
            Boolean(chunk.toolCallDelta) ||
            chunk.finishReason
          ) {
            emitted = true;
          }
          yield chunk;
        }
        this.recordSuccess(candidate);
        return;
      } catch (error) {
        lastError = error;
        this.recordFailure(candidate);
        const hasNext = idx < candidates.length - 1;
        if (emitted || !hasNext || !isRetryableBeforeOutputError(error)) {
          throw error;
        }
        const next = candidates[idx + 1];
        this.onFallback?.({
          fromModel: candidate.modelName,
          toModel: next.modelName,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('All LLM candidates failed');
  }
}
