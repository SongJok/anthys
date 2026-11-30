export interface StreamingCardVariables {
  title?: string;
  statusLabel?: string;
  thinking?: string;
  content: string;
  traceId?: string;
  runId?: string;
  isStreaming?: boolean;
}

export interface ApprovalCardVariables {
  title: string;
  riskLevel: 'read' | 'write' | 'destructive';
  toolName: string;
  summary: string;
  actionToken: string;
  pending?: boolean;
}

export interface Card2Payload {
  cardTemplateId: string;
  outTrackId: string;
  cardData: {
    cardParamMap: Record<string, string>;
  };
  callbackType: 'STREAM';
}

export type ParsedCard2Action =
  | {
      kind: 'feedback';
      rating: 'up' | 'down';
      traceId?: string;
    }
  | {
      kind: 'stop';
      runId?: string;
    }
  | {
      kind: 'confirm';
      token: string;
      decision: 'approve' | 'reject';
    }
  | {
      kind: 'unknown';
      raw: Record<string, unknown>;
    };

/**
 * 钉钉互动卡片 2.0 构建与回调解析器：
 * 配合 `deploy/card-templates/*.json` 模板使用，生成强类型 `cardParamMap` 并解析按钮回调载荷。
 */
export class InteractiveCardBuilder {
  constructor(private readonly defaultTemplateId: string) {}

  public buildStreamingCard(
    outTrackId: string,
    vars: StreamingCardVariables,
    templateId = this.defaultTemplateId,
  ): Card2Payload {
    const tid = templateId.trim();
    if (!tid) {
      throw new Error('构建 Card 2.0 载荷缺少 cardTemplateId');
    }
    const thinking = (vars.thinking ?? '').trim();
    return {
      cardTemplateId: tid,
      outTrackId: outTrackId.trim(),
      callbackType: 'STREAM',
      cardData: {
        cardParamMap: {
          title: (vars.title ?? '智能助手回复').trim(),
          statusLabel:
            vars.statusLabel ??
            (vars.isStreaming ? '正在生成中...' : '已完成'),
          thinking,
          hasThinking: thinking ? 'true' : 'false',
          content: vars.content,
          traceId: vars.traceId ?? '',
          runId: vars.runId ?? '',
          isStreaming: vars.isStreaming ? 'true' : 'false',
        },
      },
    };
  }

  public buildApprovalCard(
    outTrackId: string,
    vars: ApprovalCardVariables,
    templateId = this.defaultTemplateId,
  ): Card2Payload {
    const tid = templateId.trim();
    if (!tid) {
      throw new Error('构建审批 Card 2.0 载荷缺少 cardTemplateId');
    }
    const riskBadge =
      vars.riskLevel === 'destructive'
        ? '⚠️ 高危操作待确认'
        : vars.riskLevel === 'write'
          ? '✏️ 写操作待确认'
          : 'ℹ️ 操作确认';
    return {
      cardTemplateId: tid,
      outTrackId: outTrackId.trim(),
      callbackType: 'STREAM',
      cardData: {
        cardParamMap: {
          title: vars.title.trim(),
          riskBadge,
          toolName: vars.toolName,
          summary: vars.summary,
          actionToken: vars.actionToken,
          pending: vars.pending === false ? 'false' : 'true',
        },
      },
    };
  }

  public static parseCallbackAction(rawBody: unknown): ParsedCard2Action {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return { kind: 'unknown', raw: {} };
    }
    const record = rawBody as Record<string, unknown>;
    const params =
      record.params && typeof record.params === 'object' && !Array.isArray(record.params)
        ? (record.params as Record<string, unknown>)
        : record;
    const action = typeof params.action === 'string' ? params.action : '';

    if (action === 'feedback') {
      const rating = params.rating === 'down' ? 'down' : 'up';
      const traceId =
        typeof params.traceId === 'string' && params.traceId
          ? params.traceId
          : undefined;
      return { kind: 'feedback', rating, ...(traceId ? { traceId } : {}) };
    }
    if (action === 'stop') {
      const runId =
        typeof params.runId === 'string' && params.runId
          ? params.runId
          : undefined;
      return { kind: 'stop', ...(runId ? { runId } : {}) };
    }
    if (action === 'confirm') {
      const token = typeof params.token === 'string' ? params.token : '';
      const decision = params.decision === 'reject' ? 'reject' : 'approve';
      if (token) {
        return { kind: 'confirm', token, decision };
      }
    }
    return { kind: 'unknown', raw: record };
  }
}
