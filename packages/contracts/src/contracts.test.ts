import { describe, expect, it } from 'vitest';
import {
  AuthLoginSchema,
  DingTalkConfigUpdateSchema,
  GroupPolicyPatchSchema,
  KnowledgeConnectorConfigSchema,
  LoopPolicySchema,
  MultiBotProfileSchema,
  ScheduledTaskInputSchema,
} from './index.js';

describe('@anthys/contracts', () => {
  it('validates scheduled task input with kind requirements', () => {
    expect(
      ScheduledTaskInputSchema.safeParse({
        conversationId: 'cid-1',
        kind: 'prompt',
        prompt: '每日简报',
        cron: '0 9 * * *',
      }).success,
    ).toBe(true);

    expect(
      ScheduledTaskInputSchema.safeParse({
        conversationId: 'cid-1',
        kind: 'prompt',
        prompt: '   ',
        cron: '0 9 * * *',
      }).success,
    ).toBe(false);

    expect(
      ScheduledTaskInputSchema.safeParse({
        conversationId: 'cid-1',
        kind: 'briefing',
        cron: '0 9 * * 1',
      }).success,
    ).toBe(true);
  });

  it('validates multi-bot, loop policy, group policy, and knowledge connector schemas', () => {
    expect(AuthLoginSchema.safeParse({ token: 'secret-token' }).success).toBe(true);
    expect(
      DingTalkConfigUpdateSchema.safeParse({
        clientId: 'app-id',
        dwsCliEnabled: false,
      }).success,
    ).toBe(true);
    expect(
      LoopPolicySchema.safeParse({ maxIterations: 40, maxParallelTools: 4 }).success,
    ).toBe(true);
    expect(
      GroupPolicyPatchSchema.safeParse({ activationConfidence: 0.75 }).success,
    ).toBe(true);
    expect(
      MultiBotProfileSchema.safeParse({
        id: 'hr-bot',
        name: 'HR助手',
        clientId: 'cid',
        clientSecret: 'sec',
        robotCode: 'rc',
      }).success,
    ).toBe(true);
    expect(
      KnowledgeConnectorConfigSchema.safeParse({
        id: 'wiki-main',
        type: 'dingtalk_wiki',
        name: '研发知识库',
      }).success,
    ).toBe(true);
  });
});
