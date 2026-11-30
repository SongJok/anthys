import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { maskSecret } from '../../config/DynamicConfigCenter.js';
import type {
  BystanderPolicyUpdateInput,
  DynamicConfigCenter,
} from '../../config/DynamicConfigCenter.js';
import type {
  GroupActivationRegistry,
  GroupActivationState,
} from '../../bystander/GroupActivationRegistry.js';
import type { ActivationDecisionLog } from '../../bystander/ActivationDecisionLog.js';
import type {
  AdminActionType,
  AdminAuditLog,
  GroupDirectory,
  LlmSandboxTestResult,
  McpServerStatusView,
  ReActTraceRecord,
  ReActTraceStore,
} from '../../types/admin-and-console.js';
import type { DynamicLoopPolicy } from '../../types/core.js';
import { startOfShanghaiDay } from '../../time/shanghaiTime.js';
import { evaluateMessageFlow } from '../../eval/MessageFlowEval.js';

export interface ConfigRouteDeps {
  configCenter: DynamicConfigCenter;
  traces: ReActTraceStore;
  groups: GroupDirectory;
  /** 当前已订阅旁听长连接的群；缺省时按“未订阅”展示 */
  listeningGroups?: () => Iterable<string>;
  /** 手动触发群目录同步后的回调（例如立即刷新 DWS 监听名单） */
  onGroupDirectorySynced?: () => void | Promise<void>;
  /** 群激活运行态查询与手动关闭端口 */
  activationRegistry?: Pick<GroupActivationRegistry, 'getActive' | 'close'>;
  /** 最近群激活/影子判定记录 */
  activationDecisions?: Pick<ActivationDecisionLog, 'list'>;
  mcpStatus?: () => McpServerStatusView[];
  /** Web 控制台在线调试人设：返回真实模型回答 */
  llmTester?: (input: {
    question: string;
    systemPrompt?: string;
  }) => Promise<LlmSandboxTestResult>;
  /** 钉钉连通性检查与测试卡片发送 */
  dingtalkTester?: {
    streamStatus(): { connected: boolean; detail?: string };
    sendTestCard(staffId?: string): Promise<{ ok: boolean; error?: string }>;
  };
  now?: () => number;
}

export interface GroupActivationRuntimeView {
  active: boolean;
  expiresAt: number | null;
  remainingSeconds: number;
  replyCount: number;
  generation: number;
  lastAtSenderNick: string | null;
  lastTargetNick: string | null;
  activatedAt: number | null;
  lastReplyAt: number | null;
  lastTrigger: GroupActivationState['lastTrigger'] | null;
}

function formatActivationRuntime(
  state: GroupActivationState | null,
  nowMs: number,
): GroupActivationRuntimeView {
  if (!state) {
    return {
      active: false,
      expiresAt: null,
      remainingSeconds: 0,
      replyCount: 0,
      generation: 0,
      lastAtSenderNick: null,
      lastTargetNick: null,
      activatedAt: null,
      lastReplyAt: null,
      lastTrigger: null,
    };
  }
  return {
    active: true,
    expiresAt: state.expiresAt,
    remainingSeconds: Math.max(0, Math.ceil((state.expiresAt - nowMs) / 1000)),
    replyCount: state.replyCount,
    generation: state.generation,
    lastAtSenderNick: state.lastAtSenderNick ?? null,
    lastTargetNick: state.lastTargetNick ?? null,
    activatedAt: state.activatedAt,
    lastReplyAt: state.lastReplyAt ?? null,
    lastTrigger: state.lastTrigger,
  };
}

function startOfDay(nowMs: number): number {
  return startOfShanghaiDay(nowMs);
}

export async function readJsonBody(c: {
  req: { json: () => Promise<unknown> };
}): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HTTPException(400, { message: '请求体必须是 JSON 对象' });
  }
  return body as Record<string, unknown>;
}

export function readString(
  body: Record<string, unknown>,
  key: string,
  options: { required?: boolean } = {},
): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) {
    if (options.required) {
      throw new HTTPException(400, { message: `缺少字段 ${key}` });
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HTTPException(400, { message: `字段 ${key} 必须是字符串` });
  }
  return value;
}

export function readBoolean(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new HTTPException(400, { message: `字段 ${key} 必须是布尔值` });
  }
  return value;
}

export function readNumber(
  body: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new HTTPException(400, { message: `字段 ${key} 必须是数字` });
}

export function readStringArray(
  body: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new HTTPException(400, { message: `字段 ${key} 必须是字符串数组` });
  }
  return value as string[];
}

function readObject(
  body: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HTTPException(400, { message: `字段 ${key} 必须是对象` });
  }
  return value as Record<string, unknown>;
}

/** 高危/不可逆/安全敏感操作：审计写入失败必须 fail-closed，不能静默吞掉 */
const CRITICAL_AUDIT_ACTIONS = new Set<AdminActionType>([
  'EMERGENCY_MUTE',
  'PURGE_DATA',
  'DELETE_USER_DATA',
  'UPDATE_RETENTION',
  'RELOAD_MCP',
  'UPDATE_MCP_POLICY',
  'DELETE_PERSONA',
  'DELETE_SEMANTIC_MEMORY',
  'DELETE_PROJECT',
  'DELETE_GROUP_GOAL',
  'DELETE_GROUP_TASK',
  'DELETE_GROUP_MODEL_ROUTE',
  'INSTALL_PLUGIN',
  'UPGRADE_PLUGIN',
  'ROLLBACK_PLUGIN',
  'UNINSTALL_PLUGIN',
  'UPDATE_WHITELIST',
  'SYNC_WHITELIST',
  'BIND_PERSON_IDENTITY',
  'GROUP_NOTIFY_ALL',
  'UPDATE_SCHEDULES',
]);

/** 管理后台 Web 改动同样落审计，保证 ChatOps 与 Web 双通道可追溯 */
export async function recordWebAudit(
  center: DynamicConfigCenter,
  actorStaffId: string,
  actionType: AdminAuditLog['actionType'],
  beforeSnapshot: Record<string, unknown>,
  afterSnapshot: Record<string, unknown>,
  options: { critical?: boolean } = {},
): Promise<void> {
  const critical = options.critical ?? CRITICAL_AUDIT_ACTIONS.has(actionType);
  const input = {
    adminStaffId: actorStaffId,
    adminNick: actorStaffId,
    actionType,
    beforeSnapshot,
    afterSnapshot,
  };
  if (!critical) {
    try {
      await center.recordAudit(input);
    } catch {
      // 非高危热更新已生效，审计落库失败不阻断
    }
    return;
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await center.recordAudit(input);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  const detail =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new HTTPException(500, {
    message: `高危操作审计写入失败，已拒绝返回成功（${actionType}）：${detail}`,
  });
}

export interface AdminRequestSecurityContext {
  trustActorHeader: boolean;
  role: 'admin' | 'group_admin' | 'editor' | 'viewer';
  staffId?: string;
}

const REQUEST_SECURITY_CONTEXT = new WeakMap<
  object,
  AdminRequestSecurityContext
>();

/** 由最外层 Admin middleware 绑定当前请求的安全上下文，避免反代头在子路由中被伪造 */
export function bindAdminRequestSecurityContext(
  rawRequest: object | undefined,
  context: AdminRequestSecurityContext,
): void {
  if (!rawRequest) return;
  REQUEST_SECURITY_CONTEXT.set(rawRequest, context);
}

export function webActor(c: {
  req: { header: (name: string) => string | undefined; raw?: object };
}): string {
  const sec = c.req.raw
    ? REQUEST_SECURITY_CONTEXT.get(c.req.raw)
    : undefined;
  // 缺少安全上下文时 fail-closed：不采信任何请求头，防止绕过 Admin 中间件伪造操作人
  if (!sec) return 'web-console';
  if (sec.staffId) return sec.staffId;
  if (!sec.trustActorHeader) {
    return sec.role === 'viewer' ? 'web-viewer' : 'web-console';
  }
  const id = c.req.header('x-admin-staff-id')?.trim();
  return id && id.length > 0 ? id : 'web-console';
}

/** 表单回传掩码时视为保持原值，避免把掩码写成真实密钥 */
function isSecretMask(input: string | undefined, current: string): boolean {
  return input !== undefined && input.trim() === maskSecret(current);
}

/** 管理后台配置路由：钉钉、LLM/人设、群策略、审计大盘与 ReAct 轨迹 */
export function createConfigRoutes(deps: ConfigRouteDeps): Hono {
  const app = new Hono();
  const now = deps.now ?? Date.now;
  const actor = (c: Parameters<typeof webActor>[0]) => webActor(c);

  app.get('/config/dingtalk', (c) =>
    c.json({
      ok: true,
      config: deps.configCenter.getSystemConfig().dingtalk,
      stream: deps.dingtalkTester?.streamStatus() ?? null,
    }),
  );

  app.put('/config/dingtalk', async (c) => {
    const body = await readJsonBody(c);
    const before = deps.configCenter.getSystemConfig().dingtalk;
    const clientSecret = readString(body, 'clientSecret');
    const currentSecret = deps.configCenter.getDingTalkConfig().clientSecret;
    await deps.configCenter.updateDingTalk(
      {
        ...(readString(body, 'clientId') !== undefined
          ? { clientId: readString(body, 'clientId')! }
          : {}),
        ...(clientSecret !== undefined &&
        !isSecretMask(clientSecret, currentSecret)
          ? { clientSecret }
          : {}),
        ...(readString(body, 'robotCode') !== undefined
          ? { robotCode: readString(body, 'robotCode')! }
          : {}),
        ...(readString(body, 'aiCardTemplateId') !== undefined
          ? { aiCardTemplateId: readString(body, 'aiCardTemplateId')! }
          : {}),
        ...(readStringArray(body, 'adminStaffIds') !== undefined
          ? { adminStaffIds: readStringArray(body, 'adminStaffIds')! }
          : {}),
        ...(readBoolean(body, 'dwsCliEnabled') !== undefined
          ? { dwsCliEnabled: readBoolean(body, 'dwsCliEnabled')! }
          : {}),
        ...(readBoolean(body, 'webSearchEnabled') !== undefined
          ? { webSearchEnabled: readBoolean(body, 'webSearchEnabled')! }
          : {}),
      },
      actor(c),
    );
    const after = deps.configCenter.getSystemConfig().dingtalk;
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'UPDATE_DINGTALK',
      { ...before },
      { ...after },
    );
    return c.json({
      ok: true,
      config: after,
      stream: deps.dingtalkTester?.streamStatus() ?? null,
    });
  });

  app.post('/config/dingtalk/test-card', async (c) => {
    if (!deps.dingtalkTester) {
      throw new HTTPException(501, { message: '未配置钉钉测试卡片发送能力' });
    }
    const body = await readJsonBody(c).catch(() => ({}));
    const result = await deps.dingtalkTester.sendTestCard(
      (body as Record<string, unknown>).staffId as string | undefined,
    );
    return c.json({ ok: result.ok, ...(result.error ? { error: result.error } : {}) });
  });

  app.get('/config/llm', (c) => {
    const system = deps.configCenter.getSystemConfig();
    return c.json({
      ok: true,
      llm: system.llm,
      loopPolicy: system.loopPolicy,
      persona: system.llm.persona,
    });
  });

  app.put('/config/llm', async (c) => {
    const body = await readJsonBody(c);
    const before = deps.configCenter.getSystemConfig().llm;
    const persona = readObject(body, 'persona');
    const loop = readObject(body, 'loop');
    const provider = readString(body, 'provider');
    const apiKey = readString(body, 'apiKey');
    const currentApiKey = deps.configCenter.getLLMConfig().apiKey;
    if (
      provider !== undefined &&
      provider !== 'openai-compatible' &&
      provider !== 'anthropic'
    ) {
      throw new HTTPException(400, {
        message: 'provider 必须是 openai-compatible 或 anthropic',
      });
    }
    await deps.configCenter.updateLLM(
      {
        ...(provider ? { provider: provider as 'openai-compatible' } : {}),
        ...(readString(body, 'baseUrl') !== undefined
          ? { baseUrl: readString(body, 'baseUrl')! }
          : {}),
        ...(readString(body, 'model') !== undefined
          ? { model: readString(body, 'model')! }
          : {}),
        ...(apiKey !== undefined && !isSecretMask(apiKey, currentApiKey)
          ? { apiKey }
          : {}),
        ...(readNumber(body, 'temperature') !== undefined
          ? { temperature: readNumber(body, 'temperature')! }
          : {}),
        ...(readBoolean(body, 'enableNativeReasoning') !== undefined
          ? {
              enableNativeReasoning: readBoolean(
                body,
                'enableNativeReasoning',
              )!,
            }
          : {}),
        ...(persona
          ? {
              persona: {
                ...(readString(persona, 'name') !== undefined
                  ? { name: readString(persona, 'name')! }
                  : {}),
                ...(readString(persona, 'rolePrompt') !== undefined
                  ? { rolePrompt: readString(persona, 'rolePrompt')! }
                  : {}),
                ...(readString(persona, 'speakingStyle') !== undefined
                  ? { speakingStyle: readString(persona, 'speakingStyle')! }
                  : {}),
              },
            }
          : {}),
      },
      actor(c),
    );

    if (loop) {
      await deps.configCenter.updateLoopPolicy(
        {
          ...(readNumber(loop, 'maxWallTimeMs') !== undefined
            ? { maxWallTimeMs: readNumber(loop, 'maxWallTimeMs')! }
            : {}),
          ...(readNumber(loop, 'maxTotalTokens') !== undefined
            ? { maxTotalTokens: readNumber(loop, 'maxTotalTokens')! }
            : {}),
          ...(readNumber(loop, 'maxConsecutiveSameTool') !== undefined
            ? {
                maxConsecutiveSameTool: readNumber(
                  loop,
                  'maxConsecutiveSameTool',
                )!,
              }
            : {}),
          ...(readBoolean(loop, 'convergenceCheck') !== undefined
            ? { convergenceCheck: readBoolean(loop, 'convergenceCheck')! }
            : {}),
        } satisfies Partial<DynamicLoopPolicy>,
        actor(c),
      );
    }

    const system = deps.configCenter.getSystemConfig();
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'UPDATE_LLM',
      before as unknown as Record<string, unknown>,
      system.llm as unknown as Record<string, unknown>,
    );
    return c.json({
      ok: true,
      hotReloaded: true,
      llm: system.llm,
      loopPolicy: system.loopPolicy,
    });
  });

  app.post('/config/llm/test', async (c) => {
    if (!deps.llmTester) {
      throw new HTTPException(501, { message: '未配置沙盒对话测试能力' });
    }
    const body = await readJsonBody(c);
    const question = readString(body, 'question', { required: true })!;
    const systemPrompt = readString(body, 'systemPrompt');
    const result = await deps.llmTester({
      question,
      ...(systemPrompt ? { systemPrompt } : {}),
    });
    return c.json({ ok: true, result });
  });

  app.get('/groups', async (c) => {
    const [list, policies] = await Promise.all([
      deps.groups.listGroups(),
      deps.configCenter.listGroupPolicies(),
    ]);
    const nowMs = deps.now?.() ?? Date.now();
    const activeStates = deps.activationRegistry
      ? await Promise.all(
          list.map((group) =>
            deps.activationRegistry!.getActive(group.conversationId),
          ),
        )
      : null;
    const policyMap = new Map(
      policies.map((policy) => [policy.conversationId, policy]),
    );
    const defaults = deps.configCenter.getSystemConfig().defaultBystanderPolicy;
    const listening = new Set(deps.listeningGroups?.() ?? []);
    return c.json({
      ok: true,
      defaults,
      groups: list.map((group, index) => ({
        ...group,
        // 只有真正订阅了长连接的群才会收到非 @ 消息；
        // 全局默认只决定判定阈值，不代表该群在监听
        listening: listening.has(group.conversationId),
        policyOverridden: policyMap.has(group.conversationId),
        policy: policyMap.get(group.conversationId) ?? {
          conversationId: group.conversationId,
          ...defaults,
        },
        ...(activeStates
          ? {
              activationRuntime: formatActivationRuntime(
                activeStates[index] ?? null,
                nowMs,
              ),
            }
          : {}),
      })),
    });
  });

  app.get('/groups/directory', async (c) => {
    if (!deps.groups.listDirectory) {
      return c.json({ ok: true, items: [], total: 0 });
    }
    const query = c.req.query('query')?.trim() ?? '';
    const onlyWithBots =
      c.req.query('onlyWithBots') === '1' ||
      c.req.query('onlyWithBots') === 'true';
    const botName = c.req.query('botName')?.trim() ?? '';
    const limit = Math.min(
      1_000,
      Math.max(1, Number(c.req.query('limit') ?? 500) || 500),
    );
    const items = await deps.groups.listDirectory({
      ...(query ? { query } : {}),
      ...(onlyWithBots ? { onlyWithBots: true } : {}),
      ...(botName ? { botName } : {}),
      limit,
    });
    return c.json({ ok: true, items, total: items.length });
  });

  app.post('/groups/sync-directory', async (c) => {
    if (!deps.groups.syncFromDws) {
      throw new HTTPException(501, {
        message: '当前未配置 DWS 群与机器人目录同步源',
      });
    }
    const body = await readJsonBody(c).catch(
      () => ({}) as Record<string, unknown>,
    );
    const includeBots = readBoolean(body, 'includeBots') ?? true;
    const result = await deps.groups.syncFromDws({ includeBots });
    try {
      await deps.onGroupDirectorySynced?.();
    } catch {
      // 目录同步已成功，仅旁听名单异步刷新失败时交由后台周期重试
    }
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'SYNC_GROUP_DIRECTORY',
      { includeBots },
      { ...result },
    );
    return c.json({ ok: true, result });
  });

  app.get('/groups/:conversationId/policy', async (c) => {
    const conversationId = c.req.param('conversationId');
    return c.json({
      ok: true,
      policy: await deps.configCenter.getGroupPolicy(conversationId),
    });
  });

  const readActivationPolicyPatch = (
    body: Record<string, unknown>,
  ): Partial<BystanderPolicyUpdateInput> => {
    const activationModelRole = readString(body, 'activationModelRole');
    if (
      activationModelRole !== undefined &&
      activationModelRole !== 'proactive' &&
      activationModelRole !== 'default'
    ) {
      throw new HTTPException(400, {
        message: 'activationModelRole 仅支持 proactive 或 default',
      });
    }
    const patch: Record<string, unknown> = {};
    for (const key of [
      'activationEnabled',
      'activationRefreshOnScheduled',
      'activationShadowMode',
    ] as const) {
      const value = readBoolean(body, key);
      if (value !== undefined) patch[key] = value;
    }
    for (const key of [
      'activationTtlSeconds',
      'activationConfidence',
      'activationDebounceMs',
      'activationJudgeTimeoutMs',
      'activationMaxReplies',
      'activationReplyWindowSeconds',
      'activationReplyLockSeconds',
    ] as const) {
      const value = readNumber(body, key);
      if (value !== undefined) patch[key] = value;
    }
    if (activationModelRole !== undefined) {
      patch.activationModelRole = activationModelRole;
    }
    return patch as Partial<BystanderPolicyUpdateInput>;
  };

  const readGroupPolicyPatch = (
    body: Record<string, unknown>,
  ): BystanderPolicyUpdateInput => {
    const bystanderEnabled = readBoolean(body, 'bystanderEnabled');
    const proactiveReplyEnabled = readBoolean(body, 'proactiveReplyEnabled');
    const silentInvestigationEnabled = readBoolean(
      body,
      'silentInvestigationEnabled',
    );
    const cooldownSeconds = readNumber(body, 'cooldownSeconds');
    const slidingWindowSize = readNumber(body, 'slidingWindowSize');
    const confidenceThreshold = readNumber(body, 'confidenceThreshold');
    const triggerTopics = readStringArray(body, 'triggerTopics');
    const qaModeEnabled = readBoolean(body, 'qaModeEnabled');
    const qaModeExpiresAt = readNumber(body, 'qaModeExpiresAt');
    const activationPatch = readActivationPolicyPatch(body);
    return {
      ...(bystanderEnabled !== undefined ? { bystanderEnabled } : {}),
      ...(proactiveReplyEnabled !== undefined
        ? { proactiveReplyEnabled }
        : {}),
      ...(silentInvestigationEnabled !== undefined
        ? { silentInvestigationEnabled }
        : {}),
      ...(cooldownSeconds !== undefined ? { cooldownSeconds } : {}),
      ...(slidingWindowSize !== undefined ? { slidingWindowSize } : {}),
      ...(confidenceThreshold !== undefined ? { confidenceThreshold } : {}),
      ...(triggerTopics !== undefined ? { triggerTopics } : {}),
      ...(qaModeEnabled !== undefined ? { qaModeEnabled } : {}),
      ...(qaModeExpiresAt !== undefined ? { qaModeExpiresAt } : {}),
      ...activationPatch,
    };
  };

  app.get('/groups/:conversationId/activation', async (c) => {
    if (!deps.activationRegistry) {
      throw new HTTPException(501, {
        message: '当前实例未配置群激活状态注册表',
      });
    }
    const conversationId = c.req.param('conversationId');
    const limit = Math.min(
      50,
      Math.max(1, Number(c.req.query('limit') ?? 20) || 20),
    );
    const nowMs = deps.now?.() ?? Date.now();
    const state = await deps.activationRegistry.getActive(conversationId);
    return c.json({
      ok: true,
      conversationId,
      runtime: formatActivationRuntime(state, nowMs),
      recentDecisions: deps.activationDecisions
        ? deps.activationDecisions.list(conversationId, limit)
        : [],
    });
  });

  app.post('/groups/:conversationId/activation/close', async (c) => {
    if (!deps.activationRegistry) {
      throw new HTTPException(501, {
        message: '当前实例未配置群激活状态注册表',
      });
    }
    const conversationId = c.req.param('conversationId');
    const nowMs = deps.now?.() ?? Date.now();
    const before = await deps.activationRegistry.getActive(conversationId);
    await deps.activationRegistry.close(conversationId);
    const after = await deps.activationRegistry.getActive(conversationId);
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'UPDATE_GROUP_POLICY',
      before
        ? { ...before, action: 'close_activation' }
        : { conversationId, action: 'close_activation', active: false },
      { conversationId, action: 'close_activation', closed: Boolean(before) },
    );
    return c.json({
      ok: true,
      conversationId,
      closed: Boolean(before),
      runtime: formatActivationRuntime(after, nowMs),
    });
  });

  app.put('/groups/default-policy', async (c) => {
    const body = await readJsonBody(c);
    let patch: BystanderPolicyUpdateInput;
    try {
      patch = readGroupPolicyPatch(body);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 400) {
        return c.json({ ok: false, error: error.message }, 400);
      }
      throw error;
    }
    const before = deps.configCenter.getSystemConfig().defaultBystanderPolicy;
    await deps.configCenter.updateDefaultBystanderPolicy(patch, actor(c));
    const defaults =
      deps.configCenter.getSystemConfig().defaultBystanderPolicy;
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'UPDATE_GROUP_POLICY',
      { scope: 'default', ...before },
      { scope: 'default', ...defaults },
    );
    return c.json({ ok: true, defaults });
  });

  app.put('/groups/:conversationId/policy', async (c) => {
    const conversationId = c.req.param('conversationId');
    const body = await readJsonBody(c);
    let patch: BystanderPolicyUpdateInput;
    try {
      patch = readGroupPolicyPatch(body);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 400) {
        return c.json({ ok: false, error: error.message }, 400);
      }
      throw error;
    }
    const before = await deps.configCenter.getGroupPolicy(conversationId);
    const policy = await deps.configCenter.updateGroupPolicy(
      conversationId,
      patch,
      actor(c),
    );
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'UPDATE_GROUP_POLICY',
      before ? { ...before } : {},
      { ...policy },
    );
    return c.json({ ok: true, policy });
  });

  app.post('/groups/emergency-mute', async (c) => {
    const body = await readJsonBody(c).catch(() => ({} as Record<string, unknown>));
    const conversationId = readString(body, 'conversationId');
    const muted = await deps.configCenter.emergencyMute(
      conversationId,
      actor(c),
    );
    await recordWebAudit(
      deps.configCenter,
      webActor(c),
      'EMERGENCY_MUTE',
      { defaultMuted: conversationId === undefined },
      { conversationId: conversationId ?? null, muted },
    );
    return c.json({ ok: true, muted, defaultMuted: conversationId === undefined });
  });

  app.get('/traces', async (c) => {
    const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number(c.req.query('pageSize') ?? 20) || 20),
    );
    const conversationId = c.req.query('conversationId');
    const sinceMsRaw = c.req.query('sinceMs');
    const sinceMs = sinceMsRaw ? Number(sinceMsRaw) : undefined;
    const result = await deps.traces.query({
      page,
      pageSize,
      ...(conversationId ? { conversationId } : {}),
      ...(sinceMs !== undefined && Number.isFinite(sinceMs) ? { sinceMs } : {}),
    });
    return c.json({ ok: true, ...result });
  });

  app.get('/audit-logs', async (c) => {
    const limit = Math.min(
      200,
      Math.max(1, Number(c.req.query('limit') ?? 50) || 50),
    );
    return c.json({
      ok: true,
      logs: await deps.configCenter.listAuditLogs(limit),
    });
  });

  app.get('/dashboard', async (c) => {
    const nowMs = now();
    const [today, groups, auditLogs] = await Promise.all([
      deps.traces.dailyStats(startOfDay(nowMs), startOfDay(nowMs) + 86_400_000),
      deps.groups.listGroups(),
      deps.configCenter.listAuditLogs(10),
    ]);
    return c.json({
      ok: true,
      system: deps.configCenter.getSystemConfig(),
      mcpServers: deps.mcpStatus?.() ?? [],
      stream: deps.dingtalkTester?.streamStatus() ?? null,
      today,
      groups,
      auditLogs,
    });
  });

  app.get('/flow-eval', async (c) => {
    const rawDays = Number(c.req.query('days') ?? 7);
    const days = Number.isFinite(rawDays)
      ? Math.min(30, Math.max(1, Math.trunc(rawDays)))
      : 7;
    const rawLimit = Number(c.req.query('limit') ?? 500);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(2_000, Math.max(100, Math.trunc(rawLimit)))
      : 500;
    const sinceMs = now() - days * 86_400_000;
    const items: ReActTraceRecord[] = [];
    for (let page = 1; items.length < limit; page += 1) {
      const size = Math.min(100, limit - items.length);
      const result = await deps.traces.query({ page, pageSize: size, sinceMs });
      items.push(...result.items);
      if (result.items.length < size || items.length >= result.total) break;
    }
    return c.json({
      ok: true,
      report: evaluateMessageFlow(items, { sinceMs }),
    });
  });

  return app;
}
