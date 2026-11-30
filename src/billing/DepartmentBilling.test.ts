import { describe, expect, it } from 'vitest';
import type { UsageSummary } from '../types/admin-and-console.js';
import { DepartmentBilling } from './DepartmentBilling.js';

describe('DepartmentBilling', () => {
  const sampleSummary: UsageSummary = {
    sinceMs: 1_000,
    totalTokens: 15_000,
    totalInputTokens: 10_000,
    totalOutputTokens: 5_000,
    totalTurns: 12,
    totalCostMicros: 3_500_000,
    pricedTurns: 12,
    byUser: [
      {
        key: 'u-1',
        label: '张三',
        turns: 5,
        tokens: 8_000,
        costMicros: 2_000_000,
      },
      {
        key: 'u-2',
        label: '李四',
        turns: 4,
        tokens: 4_000,
        costMicros: 1_000_000,
      },
      {
        key: 'u-3',
        label: '王五',
        turns: 3,
        tokens: 3_000,
        costMicros: 500_000,
      },
    ],
    byConversation: [],
    byModel: [],
    byWorker: [],
    byJobKind: [],
  };

  it('aggregates user usage by department and flags budget overruns', () => {
    const billing = new DepartmentBilling({
      staffDepartments: {
        'u-1': '研发部',
        'u-2': '研发部',
      },
      departmentBudgetsMicros: {
        研发部: 2_500_000,
      },
    });

    const rows = billing.summarize(sampleSummary);
    expect(rows).toEqual([
      {
        department: '研发部',
        turns: 9,
        tokens: 12_000,
        costMicros: 3_000_000,
        userCount: 2,
        budgetExceeded: true,
      },
      {
        department: '未分组',
        turns: 3,
        tokens: 3_000,
        costMicros: 500_000,
        userCount: 1,
      },
    ]);

    const csv = DepartmentBilling.toCsv(rows);
    expect(csv).toContain('"研发部",9,12000,3.0000,2,true');
  });
});
