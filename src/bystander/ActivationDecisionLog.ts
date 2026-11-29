import type {
  ActivationCoordinatorResult,
} from './ActivationCoordinator.js';
import type { ActivationVerdict } from './ActivationJudge.js';

export interface ActivationDecisionRecord {
  at: number;
  conversationId: string;
  messageId: string;
  senderNick: string;
  messageSnippet: string;
  outcome: ActivationCoordinatorResult['reason'];
  handled: boolean;
  shadow: boolean;
  threshold?: number;
  verdict?: {
    directed: boolean;
    needsReply: boolean;
    confidence: number;
    intent: ActivationVerdict['intent'];
    reason: string;
  };
}

export interface ActivationDecisionLogOptions {
  maxPerGroup?: number;
  maxGroups?: number;
}

function cloneRecord(
  record: ActivationDecisionRecord,
): ActivationDecisionRecord {
  return record.verdict
    ? { ...record, verdict: { ...record.verdict } }
    : { ...record };
}

/**
 * 按群保留最近若干条群激活判官/协同结果，供影子模式评估、控制台排查与 ChatOps 只读诊断使用。
 */
export class ActivationDecisionLog {
  private readonly maxPerGroup: number;
  private readonly maxGroups: number;
  private readonly entries = new Map<string, ActivationDecisionRecord[]>();

  constructor(options: ActivationDecisionLogOptions = {}) {
    this.maxPerGroup = Math.max(1, Math.trunc(options.maxPerGroup ?? 20));
    this.maxGroups = Math.max(1, Math.trunc(options.maxGroups ?? 200));
  }

  public record(entry: ActivationDecisionRecord): void {
    const id = entry.conversationId.trim();
    if (!id) return;
    const existing = this.entries.get(id) ?? [];
    // Map 重新插入以按最近活跃刷新 LRU 顺序
    if (this.entries.has(id)) {
      this.entries.delete(id);
    } else if (this.entries.size >= this.maxGroups) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    const next = [cloneRecord({ ...entry, conversationId: id }), ...existing];
    if (next.length > this.maxPerGroup) {
      next.length = this.maxPerGroup;
    }
    this.entries.set(id, next);
  }

  public list(
    conversationId: string,
    limit = this.maxPerGroup,
  ): ActivationDecisionRecord[] {
    const id = conversationId.trim();
    if (!id) return [];
    const list = this.entries.get(id);
    if (!list || list.length === 0) return [];
    const bounded = Math.max(1, Math.min(Math.trunc(limit), this.maxPerGroup));
    return list.slice(0, bounded).map(cloneRecord);
  }

  public clear(conversationId?: string): void {
    if (conversationId === undefined) {
      this.entries.clear();
      return;
    }
    const id = conversationId.trim();
    if (id) this.entries.delete(id);
  }
}
