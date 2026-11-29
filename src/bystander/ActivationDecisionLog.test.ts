import { describe, expect, it } from 'vitest';
import {
  ActivationDecisionLog,
  type ActivationDecisionRecord,
} from './ActivationDecisionLog.js';

function record(
  overrides: Partial<ActivationDecisionRecord> = {},
): ActivationDecisionRecord {
  return {
    at: 1_000,
    conversationId: 'cid-1',
    messageId: 'msg-1',
    senderNick: '张三',
    messageSnippet: '继续看看这个接口',
    outcome: 'shadow_mode',
    handled: false,
    shadow: true,
    verdict: {
      directed: true,
      needsReply: true,
      confidence: 0.91,
      intent: 'follow_up',
      reason: '承接上一条问题',
    },
    ...overrides,
  };
}

describe('ActivationDecisionLog', () => {
  it('按群倒序保存并裁剪到 maxPerGroup，支持 limit 上限与防御性拷贝', () => {
    const log = new ActivationDecisionLog({ maxPerGroup: 3 });
    for (let i = 1; i <= 4; i += 1) {
      log.record(record({ at: i * 1_000, messageId: `m-${i}` }));
    }

    const all = log.list('cid-1');
    expect(all.map((item) => item.messageId)).toEqual(['m-4', 'm-3', 'm-2']);

    const limited = log.list('cid-1', 2);
    expect(limited.map((item) => item.messageId)).toEqual(['m-4', 'm-3']);

    // 修改返回值不影响内部缓存
    all[0]!.verdict!.reason = 'mutated';
    expect(log.list('cid-1')[0]?.verdict?.reason).toBe('承接上一条问题');
  });

  it('群数量超出 maxGroups 时按最近活跃 LRU 淘汰旧群', () => {
    const log = new ActivationDecisionLog({ maxPerGroup: 5, maxGroups: 2 });
    log.record(record({ conversationId: 'cid-a', messageId: 'a-1' }));
    log.record(record({ conversationId: 'cid-b', messageId: 'b-1' }));
    // 刷新 cid-a 活跃度，使 cid-b 成为最久未活跃群
    log.record(record({ conversationId: 'cid-a', messageId: 'a-2' }));
    log.record(record({ conversationId: 'cid-c', messageId: 'c-1' }));

    expect(log.list('cid-a').map((item) => item.messageId)).toEqual(['a-2', 'a-1']);
    expect(log.list('cid-b')).toEqual([]);
    expect(log.list('cid-c').map((item) => item.messageId)).toEqual(['c-1']);
  });

  it('支持按群清理与全部清空', () => {
    const log = new ActivationDecisionLog();
    log.record(record({ conversationId: 'cid-1', messageId: 'm-1' }));
    log.record(record({ conversationId: 'cid-2', messageId: 'm-2' }));

    log.clear('cid-1');
    expect(log.list('cid-1')).toEqual([]);
    expect(log.list('cid-2')).toHaveLength(1);

    log.clear();
    expect(log.list('cid-2')).toEqual([]);
  });
});
