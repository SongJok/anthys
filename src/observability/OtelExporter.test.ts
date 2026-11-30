import { describe, expect, it, vi } from 'vitest';
import { MetricsRegistry } from '../admin-api/metrics.js';
import { OtelExporter, parseOtlpHeaders } from './OtelExporter.js';

describe('OtelExporter & Histogram Metrics', () => {
  it('stays a zero-cost no-op when endpoint is unset', async () => {
    const exporter = OtelExporter.fromEnv({});
    expect(exporter.isEnabled()).toBe(false);
    const span = exporter.startSpan('agent.turn', { step: 1 });
    span.end(true);
    expect(exporter.pendingCount()).toBe(0);
    expect(await exporter.flush()).toBe(0);
    await exporter.close();
  });

  it('batches spans and exports valid OTLP JSON payload', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    const exporter = new OtelExporter({
      endpoint: 'https://otel.example.com',
      serviceName: 'anthys-prod',
      headers: parseOtlpHeaders('Authorization=Bearer otel-123,X-Tenant=corp'),
      flushIntervalMs: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const parent = exporter.startSpan('react.run', { conversationId: 'c1' });
    const child = exporter.startSpan(
      'tool.call',
      { tool: 'dws_org_and_schedule' },
      parent,
    );
    child.end(true);
    parent.end(true);

    expect(exporter.pendingCount()).toBe(2);
    const sent = await exporter.flush();
    expect(sent).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://otel.example.com/v1/traces');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer otel-123',
    );
    const body = JSON.parse(String(init.body)) as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ parentSpanId?: string; name: string }> }>;
      }>;
    };
    const spans = body.resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(2);
    expect(spans[0].parentSpanId).toBe(parent.spanId);
    await exporter.close();
  });

  it('renders Prometheus histogram buckets, sum, and count cleanly', () => {
    const metrics = new MetricsRegistry();
    metrics.inc('requests_total');
    metrics.observe('llm_duration_seconds', 0.2, { model: 'qwen' }, [0.1, 0.5, 1]);
    metrics.observe('llm_duration_seconds', 0.8, { model: 'qwen' }, [0.1, 0.5, 1]);

    const rendered = metrics.render();
    expect(rendered).toContain('# TYPE llm_duration_seconds histogram');
    expect(rendered).toContain('llm_duration_seconds_bucket{le="0.1",model="qwen"} 0');
    expect(rendered).toContain('llm_duration_seconds_bucket{le="0.5",model="qwen"} 1');
    expect(rendered).toContain('llm_duration_seconds_bucket{le="+Inf",model="qwen"} 2');
    expect(rendered).toContain('llm_duration_seconds_sum{model="qwen"} 1');
    expect(rendered).toContain('llm_duration_seconds_count{model="qwen"} 2');
  });
});
