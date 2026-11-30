import { randomBytes } from 'node:crypto';

export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, string | number | boolean>;
  statusCode: 1 | 2;
  statusMessage?: string;
}

export interface OtelExporterOptions {
  endpoint?: string;
  serviceName?: string;
  headers?: Record<string, string>;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onError?: (error: Error) => void;
}

export function parseOtlpHeaders(
  raw: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw?.trim()) return out;
  for (const entry of raw.split(',')) {
    const idx = entry.indexOf('=');
    if (idx <= 0) continue;
    const key = entry.slice(0, idx).trim();
    const val = entry.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function toNanoString(ms: number): string {
  return (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
}

function toOtelAttributes(
  attrs: Record<string, string | number | boolean>,
): Array<{
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}> {
  return Object.entries(attrs).map(([key, val]) => {
    if (typeof val === 'boolean') return { key, value: { boolValue: val } };
    if (typeof val === 'number') {
      return Number.isInteger(val)
        ? { key, value: { intValue: String(val) } }
        : { key, value: { doubleValue: val } };
    }
    return { key, value: { stringValue: String(val) } };
  });
}

/**
 * 零外部依赖的轻量 OpenTelemetry OTLP/HTTP JSON Exporter：
 * 未配置 `OTEL_EXPORTER_OTLP_ENDPOINT` 时自动无开销退化（no-op）；
 * 配置后支持内存批量缓存、定时/定量推送到标准 OTLP `/v1/traces` 端点。
 */
export class OtelExporter {
  private readonly endpoint: string;
  private readonly serviceName: string;
  private readonly headers: Record<string, string>;
  private readonly maxBatchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onError?: (error: Error) => void;
  private readonly queue: OtelSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: OtelExporterOptions = {}) {
    this.endpoint = (options.endpoint ?? '').trim().replace(/\/+$/, '');
    this.serviceName = options.serviceName?.trim() || 'anthys-dingtalk-agent';
    this.headers = options.headers ?? {};
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? 32);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 5_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onError = options.onError;

    const intervalMs = options.flushIntervalMs ?? 5_000;
    if (this.isEnabled() && intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, intervalMs);
      this.timer.unref?.();
    }
  }

  public static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides: Partial<OtelExporterOptions> = {},
  ): OtelExporter {
    return new OtelExporter({
      endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
      serviceName: env.OTEL_SERVICE_NAME,
      headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
      ...overrides,
    });
  }

  public isEnabled(): boolean {
    return this.endpoint.length > 0;
  }

  public pendingCount(): number {
    return this.queue.length;
  }

  public recordSpan(span: OtelSpan): void {
    if (!this.isEnabled()) return;
    this.queue.push(span);
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  public startSpan(
    name: string,
    attributes: Record<string, string | number | boolean> = {},
    parent?: { traceId: string; spanId: string },
  ): {
    traceId: string;
    spanId: string;
    end: (ok?: boolean, message?: string) => void;
  } {
    const traceId = parent?.traceId ?? randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    const startMs = Date.now();
    return {
      traceId,
      spanId,
      end: (ok = true, message?: string) => {
        const endMs = Date.now();
        this.recordSpan({
          traceId,
          spanId,
          ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
          name,
          startTimeUnixNano: toNanoString(startMs),
          endTimeUnixNano: toNanoString(Math.max(startMs, endMs)),
          attributes,
          statusCode: ok ? 1 : 2,
          ...(message ? { statusMessage: message } : {}),
        });
      },
    };
  }

  public async flush(): Promise<number> {
    if (!this.isEnabled() || this.queue.length === 0) return 0;
    const batch = this.queue.splice(0, this.queue.length);
    const traceUrl = this.endpoint.endsWith('/v1/traces')
      ? this.endpoint
      : `${this.endpoint}/v1/traces`;

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: toOtelAttributes({ 'service.name': this.serviceName }),
          },
          scopeSpans: [
            {
              scope: { name: 'anthys.runtime', version: '0.1.0' },
              spans: batch.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: s.name,
                kind: 1,
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                attributes: toOtelAttributes(s.attributes),
                status: {
                  code: s.statusCode,
                  ...(s.statusMessage ? { message: s.statusMessage } : {}),
                },
              })),
            },
          ],
        },
      ],
    };

    try {
      const response = await this.fetchImpl(traceUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...this.headers,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`OTLP export failed with HTTP ${response.status}`);
      }
      return batch.length;
    } catch (error) {
      this.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
      return 0;
    }
  }

  public async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
