import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InteractiveCardBuilder } from './InteractiveCardBuilder.js';

describe('InteractiveCardBuilder', () => {
  it('builds streaming and approval Card 2.0 payloads', () => {
    const builder = new InteractiveCardBuilder('tpl-card-2');

    const streaming = builder.buildStreamingCard('track-1', {
      title: '日报汇总',
      content: '一切正常',
      thinking: '分析数据',
      isStreaming: true,
      traceId: 'tr-9',
    });
    expect(streaming.cardTemplateId).toBe('tpl-card-2');
    expect(streaming.cardData.cardParamMap.hasThinking).toBe('true');
    expect(streaming.cardData.cardParamMap.isStreaming).toBe('true');
    expect(streaming.cardData.cardParamMap.statusLabel).toBe('正在生成中...');

    const approval = builder.buildApprovalCard('track-2', {
      title: '取消日程确认',
      riskLevel: 'destructive',
      toolName: 'dws_calendar_cancel',
      summary: '将取消明天 10:00 的项目周会',
      actionToken: 'tok-123',
    });
    expect(approval.cardData.cardParamMap.riskBadge).toContain('高危');
    expect(approval.cardData.cardParamMap.pending).toBe('true');
  });

  it('parses callback payloads safely', () => {
    expect(
      InteractiveCardBuilder.parseCallbackAction({
        params: { action: 'feedback', rating: 'down', traceId: 't-1' },
      }),
    ).toEqual({ kind: 'feedback', rating: 'down', traceId: 't-1' });

    expect(
      InteractiveCardBuilder.parseCallbackAction({
        action: 'confirm',
        token: 'tok-9',
        decision: 'approve',
      }),
    ).toEqual({ kind: 'confirm', token: 'tok-9', decision: 'approve' });

    expect(
      InteractiveCardBuilder.parseCallbackAction({ action: 'stop', runId: 'r-1' }),
    ).toEqual({ kind: 'stop', runId: 'r-1' });

    expect(InteractiveCardBuilder.parseCallbackAction('bad')).toEqual({
      kind: 'unknown',
      raw: {},
    });
  });

  it('validates shipped Card 2.0 JSON templates', () => {
    const streamingTpl = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'deploy/card-templates/ai-streaming-card.json'),
        'utf8',
      ),
    ) as { schemaVersion: string; templateName: string };
    const approvalTpl = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'deploy/card-templates/approval-action-card.json'),
        'utf8',
      ),
    ) as { schemaVersion: string; templateName: string };

    expect(streamingTpl.schemaVersion).toBe('2.0');
    expect(approvalTpl.schemaVersion).toBe('2.0');
  });
});
