import type { UsageBreakdownRow, UsageSummary } from '../types/admin-and-console.js';

export interface DepartmentUsageRow {
  department: string;
  turns: number;
  tokens: number;
  costMicros: number;
  userCount: number;
  budgetExceeded?: boolean;
}

export interface DepartmentBillingOptions {
  /** 部门映射表（staffId -> departmentName），未命中时归入 fallbackDepartment */
  staffDepartments?:
    | Record<string, string>
    | ((staffId: string) => string | undefined);
  /** 部门周期预算上限（CNY micros，1 元 = 1_000_000 micros） */
  departmentBudgetsMicros?: Record<string, number>;
  fallbackDepartment?: string;
}

/**
 * 部门级成本分摊与账单汇总器：
 * 基于已有 `UsageSummary.byUser` 按组织部门聚合 token 消耗、费用与超预算告警，支持 CSV 导出。
 */
export class DepartmentBilling {
  private readonly fallbackDepartment: string;

  constructor(private readonly options: DepartmentBillingOptions = {}) {
    this.fallbackDepartment = options.fallbackDepartment ?? '未分组';
  }

  private resolveDepartment(staffId: string): string {
    const mapper = this.options.staffDepartments;
    const dept =
      typeof mapper === 'function' ? mapper(staffId) : mapper?.[staffId];
    return dept?.trim() || this.fallbackDepartment;
  }

  public summarize(summary: UsageSummary): DepartmentUsageRow[] {
    return this.summarizeRows(summary.byUser);
  }

  public summarizeRows(byUser: UsageBreakdownRow[]): DepartmentUsageRow[] {
    const map = new Map<
      string,
      {
        turns: number;
        tokens: number;
        costMicros: number;
        users: Set<string>;
      }
    >();

    for (const row of byUser) {
      const dept = this.resolveDepartment(row.key);
      let entry = map.get(dept);
      if (!entry) {
        entry = {
          turns: 0,
          tokens: 0,
          costMicros: 0,
          users: new Set(),
        };
        map.set(dept, entry);
      }
      entry.turns += row.turns;
      entry.tokens += row.tokens;
      entry.costMicros += row.costMicros;
      if (row.key) entry.users.add(row.key);
    }

    const budgets = this.options.departmentBudgetsMicros ?? {};
    return [...map.entries()]
      .map(([department, stats]) => {
        const budget = budgets[department];
        return {
          department,
          turns: stats.turns,
          tokens: stats.tokens,
          costMicros: stats.costMicros,
          userCount: stats.users.size,
          ...(budget !== undefined
            ? { budgetExceeded: stats.costMicros > budget }
            : {}),
        };
      })
      .sort((a, b) => b.costMicros - a.costMicros || b.tokens - a.tokens);
  }

  public static toCsv(rows: DepartmentUsageRow[]): string {
    const header = 'department,turns,tokens,costYuan,userCount,budgetExceeded';
    const body = rows.map((row) =>
      [
        JSON.stringify(row.department),
        row.turns,
        row.tokens,
        (row.costMicros / 1_000_000).toFixed(4),
        row.userCount,
        row.budgetExceeded === true ? 'true' : 'false',
      ].join(','),
    );
    return [header, ...body].join('\n');
  }
}
