import { z } from 'zod';

/** 管理控制台登录请求契约 */
export const AuthLoginSchema = z.object({
  token: z.string().trim().min(1, 'Token 不能为空').optional(),
});
export type AuthLoginInput = z.infer<typeof AuthLoginSchema>;

/** 管理员 RBAC 角色 */
export const AdminRoleSchema = z.enum(['admin', 'group_admin', 'editor', 'viewer']);
export type AdminRoleContract = z.infer<typeof AdminRoleSchema>;

/** 管理控制台会话状态契约 */
export const AdminSessionStatusSchema = z.object({
  ok: z.boolean().optional(),
  authRequired: z.boolean(),
  authenticated: z.boolean(),
  role: AdminRoleSchema.nullable(),
  staffId: z.string().optional(),
  nick: z.string().optional(),
  ssoEnabled: z.boolean().optional(),
  allowedGroups: z.array(z.string()).optional(),
});
export type AdminSessionStatusContract = z.infer<typeof AdminSessionStatusSchema>;

/** 定时任务创建与更新契约 */
export const ScheduledTaskKindSchema = z.enum(['prompt', 'reminder', 'briefing']);

export const ScheduledTaskInputSchema = z
  .object({
    conversationId: z.string().trim().min(1, '缺少 conversationId'),
    conversationType: z.enum(['1', '2']).optional(),
    creatorStaffId: z.string().trim().optional(),
    creatorNick: z.string().trim().optional(),
    kind: ScheduledTaskKindSchema.optional(),
    prompt: z.string().optional(),
    cron: z.string().trim().min(1, '缺少 cron 表达式'),
    timezone: z.string().trim().optional(),
    enabled: z.boolean().optional(),
    name: z.string().trim().optional(),
  })
  .superRefine((val, ctx) => {
    const kind = val.kind ?? 'prompt';
    if ((kind === 'prompt' || kind === 'reminder') && !val.prompt?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '缺少 conversationId 或 prompt',
        path: ['prompt'],
      });
    }
  });
export type ScheduledTaskInputContract = z.infer<typeof ScheduledTaskInputSchema>;

/** 钉钉企业配置更新契约 */
export const DingTalkConfigUpdateSchema = z.object({
  clientId: z.string().trim().optional(),
  clientSecret: z.string().trim().optional(),
  robotCode: z.string().trim().optional(),
  aiCardTemplateId: z.string().trim().optional(),
  adminStaffIds: z.array(z.string().trim()).optional(),
  dwsCliEnabled: z.boolean().optional(),
  webSearchEnabled: z.boolean().optional(),
});
export type DingTalkConfigUpdateContract = z.infer<typeof DingTalkConfigUpdateSchema>;

/** ReAct 循环预算策略契约 */
export const LoopPolicySchema = z.object({
  maxWallTimeMs: z.number().finite().positive().optional(),
  maxTotalTokens: z.number().finite().positive().optional(),
  maxConsecutiveSameTool: z.number().int().min(1).optional(),
  convergenceCheck: z.boolean().optional(),
  maxIterations: z.number().int().min(1).max(500).optional(),
  maxParallelTools: z.number().int().min(1).max(32).optional(),
});
export type LoopPolicyContract = z.infer<typeof LoopPolicySchema>;

/** 群旁听策略增量更新契约 */
export const GroupPolicyPatchSchema = z.object({
  bystanderEnabled: z.boolean().optional(),
  proactiveReplyEnabled: z.boolean().optional(),
  silentInvestigationEnabled: z.boolean().optional(),
  slidingWindowSize: z.number().int().min(1).max(200).optional(),
  cooldownSeconds: z.number().int().min(0).max(86_400).optional(),
  confidenceThreshold: z.number().min(0).max(1).optional(),
  triggerTopics: z.array(z.string()).optional(),
  activationEnabled: z.boolean().optional(),
  activationTtlSeconds: z.number().int().min(10).max(86_400).optional(),
  activationConfidence: z.number().min(0).max(1).optional(),
  activationDebounceMs: z.number().int().min(0).max(60_000).optional(),
  activationJudgeTimeoutMs: z.number().int().min(500).max(60_000).optional(),
  activationModelRole: z.enum(['default', 'proactive']).optional(),
  activationMaxReplies: z.number().int().min(0).max(1000).optional(),
  activationReplyWindowSeconds: z.number().int().min(10).max(86_400).optional(),
  activationReplyLockSeconds: z.number().int().min(1).max(3_600).optional(),
  activationRefreshOnScheduled: z.boolean().optional(),
  activationShadowMode: z.boolean().optional(),
});
export type GroupPolicyPatchContract = z.infer<typeof GroupPolicyPatchSchema>;

/** 多机器人实例配置契约 */
export const MultiBotProfileSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
  robotCode: z.string().trim().min(1),
  cardTemplateId: z.string().trim().default(''),
  enabled: z.boolean().default(true),
  personaName: z.string().trim().optional(),
  personaRolePrompt: z.string().trim().optional(),
  personaSpeakingStyle: z.string().trim().optional(),
  allowedConversationIds: z.array(z.string().trim()).optional(),
  skills: z.array(z.string().trim()).optional(),
  deptId: z.string().trim().optional(),
});
export type MultiBotProfileContract = z.infer<typeof MultiBotProfileSchema>;

/** 企业知识连接器配置契约 */
export const KnowledgeConnectorConfigSchema = z.object({
  id: z.string().trim().min(1),
  type: z.enum(['dingtalk_wiki', 'confluence', 'yuque', 'notion', 'local']),
  name: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  baseUrl: z.string().trim().optional(),
  spaceIds: z.array(z.string().trim()).default([]),
  syncIntervalMinutes: z.number().int().min(1).default(60),
  defaultAclGroupIds: z.array(z.string().trim()).default([]),
});
export type KnowledgeConnectorConfigContract = z.infer<
  typeof KnowledgeConnectorConfigSchema
>;
