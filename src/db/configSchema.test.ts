import { describe, expect, it } from 'vitest';
import {
  DrizzleGroupPolicyStore,
  mergeKnownGroups,
} from './configSchema.js';
import { DrizzleMemoryStore } from './memorySchema.js';
import type { GroupBystanderPolicy } from '../types/admin-and-console.js';

function policy(
  conversationId: string,
  overrides: Partial<GroupBystanderPolicy> = {},
): GroupBystanderPolicy {
  return {
    conversationId,
    bystanderEnabled: true,
    proactiveReplyEnabled: true,
    silentInvestigationEnabled: true,
    slidingWindowSize: 20,
    cooldownSeconds: 180,
    confidenceThreshold: 0.82,
    triggerTopics: [],
    ...overrides,
  };
}

describe('mergeKnownGroups', () => {
  it('用群策略补全列表里的开关状态', () => {
    const groups = mergeKnownGroups(
      [{ conversationId: 'cid-1', title: '研发大群', lastActiveAt: 1000 }],
      [policy('cid-1', { bystanderEnabled: false })],
    );
    expect(groups).toEqual([
      {
        conversationId: 'cid-1',
        title: '研发大群',
        conversationType: '2',
        bystanderEnabled: false,
        proactiveReplyEnabled: true,
        lastActiveAt: 1000,
      },
    ]);
  });

  it('没收到过消息但配过策略的群也要出现，便于再编辑或关闭', () => {
    const groups = mergeKnownGroups([], [policy('cid-2')]);
    expect(groups).toEqual([
      {
        conversationId: 'cid-2',
        title: null,
        conversationType: '2',
        bystanderEnabled: true,
        proactiveReplyEnabled: true,
        lastActiveAt: null,
      },
    ]);
  });

  it('没见过也没配过策略的群不重复出现', () => {
    const groups = mergeKnownGroups(
      [
        { conversationId: 'cid-1', title: '研发大群', lastActiveAt: 1000 },
        { conversationId: 'cid-1', title: '研发大群', lastActiveAt: 2000 },
      ],
      [policy('cid-1')],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.lastActiveAt).toBe(1000);
  });

  it('已知群没有策略时开关状态为 null，由控制台回退默认值', () => {
    const [group] = mergeKnownGroups(
      [{ conversationId: 'cid-1', title: '研发大群', lastActiveAt: 5 }],
      [],
    );
    expect(group?.bystanderEnabled).toBeNull();
    expect(group?.proactiveReplyEnabled).toBeNull();
  });

  it('从数据库群目录补齐缺失群名、机器人信息，并自动纳入安装了当前机器人的群', () => {
    const groups = mergeKnownGroups(
      [{ conversationId: 'cid-1', title: null, lastActiveAt: 100 }],
      [],
      [
        {
          conversationId: 'cid-1',
          name: '一个亿的小目标',
          bots: [
            { name: 'AI小钉', openBotId: 'bot-1' },
            { name: '点仔', openBotId: 'bot-2' },
          ],
          botCount: 2,
        },
        {
          conversationId: 'cid-2',
          name: '点仔服务群',
          bots: [{ name: '点仔', openBotId: 'bot-2' }],
          botCount: 1,
        },
        {
          conversationId: 'cid-3',
          name: '无关外部群',
          bots: [{ name: 'AI小钉', openBotId: 'bot-1' }],
          botCount: 1,
        },
      ],
      '点仔',
    );
    expect(groups).toEqual([
      {
        conversationId: 'cid-1',
        title: '一个亿的小目标',
        conversationType: '2',
        bystanderEnabled: null,
        proactiveReplyEnabled: null,
        lastActiveAt: 100,
        bots: [
          { name: 'AI小钉', openBotId: 'bot-1' },
          { name: '点仔', openBotId: 'bot-2' },
        ],
        botCount: 2,
      },
      {
        conversationId: 'cid-2',
        title: '点仔服务群',
        conversationType: '2',
        bystanderEnabled: null,
        proactiveReplyEnabled: null,
        lastActiveAt: null,
        bots: [{ name: '点仔', openBotId: 'bot-2' }],
        botCount: 1,
      },
    ]);
  });
});

function mockPolicyDb(selectRows: Array<Record<string, unknown>>) {
  const writes: Array<{
    values: Record<string, unknown>;
    set: Record<string, unknown>;
  }> = [];
  const db = {
    select: () => ({
      from: () =>
        Object.assign(Promise.resolve(selectRows), {
          where: () => ({
            limit: async () => selectRows,
          }),
        }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async (conflict: {
          set: Record<string, unknown>;
        }) => {
          writes.push({ values, set: conflict.set });
        },
      }),
    }),
  };
  return { db, writes };
}

describe('Drizzle 群策略 11 个群激活列持久化与读取', () => {
  const fullPolicy: GroupBystanderPolicy = {
    conversationId: 'cid-act',
    bystanderEnabled: true,
    proactiveReplyEnabled: true,
    silentInvestigationEnabled: false,
    slidingWindowSize: 25,
    cooldownSeconds: 120,
    confidenceThreshold: 0.8,
    triggerTopics: ['发布', '告警'],
    qaModeEnabled: false,
    qaModeExpiresAt: 0,
    activationEnabled: true,
    activationTtlSeconds: 420,
    activationConfidence: 0.78,
    activationDebounceMs: 2_200,
    activationJudgeTimeoutMs: 4_500,
    activationModelRole: 'default',
    activationMaxReplies: 4,
    activationReplyWindowSeconds: 900,
    activationReplyLockSeconds: 240,
    activationRefreshOnScheduled: true,
    activationShadowMode: true,
  };

  it('DrizzleGroupPolicyStore 完整读写全部 11 个群激活字段', async () => {
    const { db, writes } = mockPolicyDb([
      { ...fullPolicy, updatedAt: new Date(0) },
    ]);
    const store = new DrizzleGroupPolicyStore(db as never);

    await store.upsertPolicy(fullPolicy);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.values).toMatchObject(fullPolicy);
    expect(writes[0]?.set).toMatchObject({
      activationEnabled: true,
      activationTtlSeconds: 420,
      activationConfidence: 0.78,
      activationDebounceMs: 2_200,
      activationJudgeTimeoutMs: 4_500,
      activationModelRole: 'default',
      activationMaxReplies: 4,
      activationReplyWindowSeconds: 900,
      activationReplyLockSeconds: 240,
      activationRefreshOnScheduled: true,
      activationShadowMode: true,
    });

    const single = await store.getPolicy('cid-act');
    expect(single).toEqual(fullPolicy);
    const all = await store.listPolicies();
    expect(all).toEqual([fullPolicy]);
  });

  it('DrizzleMemoryStore 完整读写全部 11 个群激活字段', async () => {
    const { db, writes } = mockPolicyDb([
      { ...fullPolicy, updatedAt: new Date(0) },
    ]);
    const store = new DrizzleMemoryStore(db as never);

    await store.upsertPolicy(fullPolicy);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.values).toMatchObject(fullPolicy);
    expect(writes[0]?.set).toMatchObject({
      activationEnabled: true,
      activationTtlSeconds: 420,
      activationConfidence: 0.78,
      activationDebounceMs: 2_200,
      activationJudgeTimeoutMs: 4_500,
      activationModelRole: 'default',
      activationMaxReplies: 4,
      activationReplyWindowSeconds: 900,
      activationReplyLockSeconds: 240,
      activationRefreshOnScheduled: true,
      activationShadowMode: true,
    });

    const single = await store.getPolicy('cid-act');
    expect(single).toEqual(fullPolicy);
  });
});
