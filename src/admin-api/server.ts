import { existsSync } from 'node:fs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ScheduledTaskInputSchema } from '@anthys/contracts';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import type { DynamicConfigCenter } from '../config/DynamicConfigCenter.js';
import type { GroupActivationRegistry } from '../bystander/GroupActivationRegistry.js';
import type { ActivationDecisionLog } from '../bystander/ActivationDecisionLog.js';
import type {
  GroupDirectory,
  LlmSandboxTestResult,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskUpdate,
  SystemLoopStatus,
  UsageSummary,
  McpServerStatusView,
  McpServerTestResult,
  ReActTraceStore,
} from '../types/admin-and-console.js';
import type { EnterpriseMcpServerConfig } from '../types/mcp-and-sandbox.js';
import type { GlossaryAdminPort } from '../types/glossary.js';
import type {
  GithubAdminPort,
  PluginAdminPort,
  ProjectAdminPort,
  SkillAdminPort,
  SkillFileAdminPort,
} from '../types/skills-plugins-projects.js';
import {
  bindAdminRequestSecurityContext,
  createConfigRoutes,
  readJsonBody,
  recordWebAudit,
  webActor,
} from './routes/configRoutes.js';
import { createMcpRoutes } from './routes/mcpRoutes.js';
import { createGlossaryRoutes } from './routes/glossaryRoutes.js';
import {
  createGlossaryCandidateRoutes,
  type GlossaryCandidateAdminPort,
} from './routes/glossaryCandidateRoutes.js';
import { createSkillRoutes } from './routes/skillRoutes.js';
import { createPluginRoutes } from './routes/pluginRoutes.js';
import { createProjectRoutes } from './routes/projectRoutes.js';
import {
  createGithubRoutes,
  createGithubWebhookRoutes,
  type GithubWebhookDeps,
} from './routes/githubRoutes.js';
import { createPersonaRoutes } from './routes/personaRoutes.js';
import { createMemoryRoutes } from './routes/memoryRoutes.js';
import { createGroupRoutes } from './routes/groupRoutes.js';
import { createPersonSettingsRoutes } from './routes/personSettingsRoutes.js';
import { createWhitelistRoutes } from './routes/whitelistRoutes.js';
import { createTestcaseRoutes } from './routes/testcaseRoutes.js';
import type { TestcaseWorkspaceService } from '../testcase/TestcaseWorkspaceService.js';
import type { GroupWorkspaceAdminPort } from '../types/group-workspace.js';
import type { GroupModelRouteService } from '../groups/GroupModelRouteService.js';
import type { PersonSettingsAdminPort } from '../types/personal-settings.js';
import { createGovernanceRoutes } from '../governance/governanceRoutes.js';
import type { DataGovernancePort } from '../governance/DataRetention.js';
import type {
  PersonIdentityAdminPort,
  PersonaAdminPort,
} from '../types/persona-and-identity.js';
import type { SemanticMemoryAdminPort } from '../types/bystander-and-memory.js';
import type { UserWhitelistAdminPort } from '../types/whitelist.js';
import {
  handleChatStream,
  OneTimeTicketStore,
  type ChatStreamDeps,
  type ConsoleChatHandler,
} from './chatStream.js';
import type { MetricsRegistry } from './metrics.js';
import { LoginAttemptLimiter } from './loginRateLimit.js';
import type { SharedStateStore } from '../cluster/SharedStateStore.js';
import {
  DepartmentBilling,
  type DepartmentUsageRow,
} from '../billing/DepartmentBilling.js';
import {
  createDingTalkSsoRoutes,
  resolveDingTalkSsoConfig,
  type AdminRbacRole,
  type DingTalkSsoConfig,
} from './sso.js';

export interface AdminApiLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface AdminApiOptions {
  configCenter: DynamicConfigCenter;
  traces: ReActTraceStore;
  groups: GroupDirectory;
  /** 当前已订阅旁听长连接的群 */
  listeningGroups?: () => Iterable<string>;
  /** 手动触发群目录同步后的回调（例如立即刷新 DWS 监听名单） */
  onGroupDirectorySynced?: () => void | Promise<void>;
  /** 群激活运行态查询与手动关闭端口 */
  activationRegistry?: Pick<GroupActivationRegistry, 'getActive' | 'close'>;
  /** 最近群激活/影子判定记录 */
  activationDecisions?: Pick<ActivationDecisionLog, 'list'>;
  mcp: {
    status(): McpServerStatusView[];
    applyServers(servers: EnterpriseMcpServerConfig[]): Promise<unknown>;
    testServer?(serverId: string): Promise<McpServerTestResult>;
  };
  llmTester?: (input: {
    question: string;
    systemPrompt?: string;
  }) => Promise<LlmSandboxTestResult>;
  dingtalkTester?: {
    streamStatus(): { connected: boolean; detail?: string };
    sendTestCard(staffId?: string): Promise<{ ok: boolean; error?: string }>;
  };
  /** Bearer Token；留空则开放访问（仅限本地开发） */
  authToken?: string;
  /** 只读控制台访问 Token（ADMIN_VIEWER_TOKEN）：仅放行 GET/HEAD/OPTIONS，写操作返回 403 */
  viewerToken?: string;
  /** 运行环境（默认取 process.env.NODE_ENV）；production 下未配置 Token 且未显式放行时拒绝启动 */
  nodeEnv?: string;
  /** 显式允许生产环境开放访问（ADMIN_ALLOW_INSECURE=true），默认 false */
  allowInsecure?: boolean;
  /** 是否采信客户端传入的 X-Admin-Staff-Id（仅受信反向代理场景可设为 true，默认 false） */
  trustActorHeader?: boolean;
  /** 是否采信 X-Forwarded-For / X-Real-IP 计算客户端 IP（仅受信反向代理场景设 true，默认读 ADMIN_TRUST_PROXY=true） */
  trustProxy?: boolean;
  /** 额外允许的跨源 Origin 列表（默认读 ADMIN_ALLOWED_ORIGINS 逗号分隔） */
  allowedOrigins?: string[];
  /** 钉钉 OAuth2 扫码登录配置（默认读取 DINGTALK_SSO_* 环境变量） */
  sso?: Partial<DingTalkSsoConfig> & { fetchImpl?: typeof fetch };
  /** HttpOnly 登录 Cookie 会话有效期（毫秒），默认 24 小时 */
  sessionTtlMs?: number;
  /** 登录失败按 IP 限流：窗口内最大失败次数与窗口时长（毫秒） */
  loginRateLimit?: { maxAttempts?: number; windowMs?: number };
  /** web-console 生产构建目录，存在时由后端静态托管 */
  staticDir?: string;
  logger?: AdminApiLogger;
  now?: () => number;
  /** 控制台 SSE 在线对话 */
  chatStream?: ConsoleChatHandler;
  /** 就绪探针：数据库 / Stream 连接状态 */
  readiness?: () =>
    | { ready: boolean; detail?: string }
    | Promise<{ ready: boolean; detail?: string }>;
  metrics?: MetricsRegistry;
  ticketTtlMs?: number;
  /** 集群共享状态存储：启用后一次性 SSE 票据跨实例共享 */
  sharedState?: SharedStateStore;
  feedback?: {
    list(limit?: number): Promise<unknown[]>;
  };
  usage?: {
    summary(days?: number): Promise<UsageSummary>;
    departmentSummary?(days?: number): Promise<unknown[]>;
  };
  /** 多机器人实例摘要查询端口 */
  bots?: {
    list(): unknown[];
  };
  scheduledTasks?: {
    list(): Promise<ScheduledTask[]>;
    create(input: ScheduledTaskInput): Promise<ScheduledTask>;
    update(id: string, input: ScheduledTaskUpdate): Promise<ScheduledTask>;
    remove(id: string): Promise<boolean>;
    runNow?(id: string): Promise<void>;
    /** 系统级周期循环只读状态（非用户定时任务） */
    systemLoops?(): SystemLoopStatus[] | Promise<SystemLoopStatus[]>;
  };
  /** 数据治理：保留期、清理与级联删除 */
  governance?: DataGovernancePort;
  /** 术语知识库管理 */
  glossary?: GlossaryAdminPort;
  /** 黑话候选审批：通过后才写入术语知识库 */
  glossaryCandidates?: GlossaryCandidateAdminPort;
  /** 技能管理：列表、启停、预览与资源读取 */
  skills?: SkillAdminPort;
  /** 本地技能文件编辑（创建 / 更新 / 删除 / 资源写入） */
  skillFiles?: SkillFileAdminPort;
  /** 声明式插件管理 */
  plugins?: PluginAdminPort;
  /** 项目登记、同步与检索管理 */
  projects?: ProjectAdminPort;
  /** GitHub 只读工具的真实运行状态与连通性测试 */
  github?: GithubAdminPort;
  /** 群 / 个人人设覆盖 */
  personas?: PersonaAdminPort;
  /** 员工身份别名与绑定 */
  identities?: PersonIdentityAdminPort;
  /** 语义记忆治理：查看、修订、退役与删除 */
  memories?: SemanticMemoryAdminPort;
  /** 群工作区：定位、职责、群目标与群任务 */
  groupWorkspace?: GroupWorkspaceAdminPort;
  /** 按群模型路由 */
  groupModelRoutes?: GroupModelRouteService;
  /** 个人表达偏好与跨群记忆授权 */
  personSettings?: PersonSettingsAdminPort;
  /** 员工白名单：目录同步与授权审批 */
  whitelist?: UserWhitelistAdminPort;
  /** GitHub Webhook 签名校验与任务路由回调 */
  githubWebhook?: Pick<GithubWebhookDeps, 'secret' | 'onEvent'>;
  /** 测试用例自主编写工作区服务 */
  testcaseWorkspaces?: TestcaseWorkspaceService;
}

export interface AdminServerOptions extends AdminApiOptions {
  port?: number;
  hostname?: string;
}

const ADMIN_SESSION_COOKIE = 'anthys_admin_session';
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const REVOKED_STATE_KEY = 'admin_session_revoked_before_ms';

type AdminRole = AdminRbacRole;

interface AuthenticatedPrincipal {
  role: AdminRole;
  via: 'open' | 'bearer' | 'cookie';
  staffId?: string;
  nick?: string;
  allowedGroups?: string[];
  issuedAtMs?: number;
}

interface RichSessionPayload {
  role: AdminRole;
  iat: number;
  exp: number;
  staffId?: string;
  nick?: string;
  allowedGroups?: string[];
}

function safeEqual(input: string, expected: string): boolean {
  const left = Buffer.from(input);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isReadOnlyMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS';
}

function extractCookieValue(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (key !== name) continue;
    try {
      return decodeURIComponent(trimmed.slice(eqIndex + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function signSessionCookie(
  input: {
    role: AdminRole;
    expiresAtMs: number;
    issuedAtMs?: number;
    staffId?: string;
    nick?: string;
    allowedGroups?: string[];
  },
  key: Buffer,
): string {
  if (
    input.staffId ||
    input.nick ||
    input.allowedGroups?.length ||
    input.role === 'group_admin' ||
    input.role === 'editor'
  ) {
    const bodyObj: RichSessionPayload = {
      role: input.role,
      iat: input.issuedAtMs ?? 0,
      exp: input.expiresAtMs,
      ...(input.staffId ? { staffId: input.staffId } : {}),
      ...(input.nick ? { nick: input.nick } : {}),
      ...(input.allowedGroups?.length ? { allowedGroups: input.allowedGroups } : {}),
    };
    const encoded = Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64url');
    const payload = `v2.${encoded}`;
    const sig = createHmac('sha256', key).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }
  const iat = input.issuedAtMs;
  const payload =
    iat !== undefined
      ? `${input.role}.${input.expiresAtMs}.${iat}`
      : `${input.role}.${input.expiresAtMs}`;
  const sig = createHmac('sha256', key).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionCookie(
  value: string | undefined,
  key: Buffer,
  nowMs: number,
  allowElevated: boolean,
  revokedBeforeMs = 0,
): Omit<AuthenticatedPrincipal, 'via'> | null {
  if (!value) return null;
  if (value.startsWith('v2.')) {
    const parts = value.split('.');
    if (parts.length !== 3) return null;
    const [, encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expectedSig = createHmac('sha256', key)
      .update(`v2.${encoded}`)
      .digest('hex');
    if (!safeEqual(sig, expectedSig)) return null;
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8'),
      ) as RichSessionPayload;
      if (
        parsed.role !== 'admin' &&
        parsed.role !== 'group_admin' &&
        parsed.role !== 'editor' &&
        parsed.role !== 'viewer'
      ) {
        return null;
      }
      if (parsed.role !== 'viewer' && !allowElevated) return null;
      if (!Number.isFinite(parsed.exp) || nowMs >= parsed.exp) return null;
      const iat = Number.isFinite(parsed.iat) ? parsed.iat : 0;
      if (revokedBeforeMs > 0 && iat <= revokedBeforeMs) return null;
      return {
        role: parsed.role,
        issuedAtMs: iat,
        ...(parsed.staffId ? { staffId: parsed.staffId } : {}),
        ...(parsed.nick ? { nick: parsed.nick } : {}),
        ...(parsed.allowedGroups ? { allowedGroups: parsed.allowedGroups } : {}),
      };
    } catch {
      return null;
    }
  }
  const parts = value.split('.');
  if (parts.length !== 3 && parts.length !== 4) return null;
  const role = parts[0];
  const expiresRaw = parts[1];
  const iatRaw = parts.length === 4 ? parts[2] : undefined;
  const sig = parts[parts.length - 1];
  if (role !== 'admin' && role !== 'viewer') return null;
  // 未配置 ADMIN_API_TOKEN 时签名密钥仅由 viewerToken 推导，
  // 若仍接受 admin 角色，viewer 可离线伪造全权会话
  if (role === 'admin' && !allowElevated) return null;
  if (!expiresRaw || !sig) return null;
  const expiresAtMs = Number(expiresRaw);
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) return null;
  const iat = iatRaw ? Number(iatRaw) : 0;
  if (iatRaw !== undefined && !Number.isFinite(iat)) return null;
  if (revokedBeforeMs > 0 && iat <= revokedBeforeMs) return null;
  const signedBody = iatRaw !== undefined ? `${role}.${expiresRaw}.${iatRaw}` : `${role}.${expiresRaw}`;
  const expectedSig = createHmac('sha256', key)
    .update(signedBody)
    .digest('hex');
  return safeEqual(sig, expectedSig) ? { role, issuedAtMs: iat } : null;
}

function buildSessionCookieHeader(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function isHttpsRequest(
  forwardedProto: string | undefined,
  url: string,
): boolean {
  return (
    forwardedProto?.split(',')[0]?.trim().toLowerCase() === 'https' ||
    url.startsWith('https://')
  );
}

function clientIp(
  c: {
    req: { header: (name: string) => string | undefined };
    env?: unknown;
  },
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for');
    const firstHop = forwarded?.split(',')[0]?.trim();
    if (firstHop) return firstHop;
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  const env = c.env as
    | { incoming?: { socket?: { remoteAddress?: string } } }
    | undefined;
  return env?.incoming?.socket?.remoteAddress ?? 'direct';
}

function isCsrfSafe(
  c: {
    req: {
      method: string;
      url: string;
      header: (name: string) => string | undefined;
    };
  },
  via: AuthenticatedPrincipal['via'],
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (via !== 'cookie' || isReadOnlyMethod(c.req.method)) return true;
  const originHeader = c.req.header('origin')?.trim();
  if (originHeader) {
    let originNorm: string;
    try {
      originNorm = new URL(originHeader).origin;
    } catch {
      return false;
    }
    if (allowedOrigins.has(originNorm)) return true;
    try {
      const reqOrigin = new URL(c.req.url).origin;
      if (originNorm === reqOrigin) return true;
    } catch {
      // ignore invalid req.url
    }
    const host = c.req.header('host')?.trim();
    if (host) {
      if (originNorm === `https://${host}` || originNorm === `http://${host}`) {
        return true;
      }
    }
    return false;
  }
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  return true;
}

const EDITOR_ALLOWED_PREFIXES = [
  '/glossary',
  '/skills',
  '/plugins',
  '/projects',
  '/testcases',
  '/memories',
  '/personas',
  '/identities',
  '/chat',
];

function isRbacAllowed(
  principal: AuthenticatedPrincipal,
  method: string,
  adminSubPath: string,
): boolean {
  if (principal.role === 'admin') return true;
  if (isReadOnlyMethod(method)) return true;
  if (principal.role === 'viewer') return false;
  if (principal.role === 'editor') {
    return EDITOR_ALLOWED_PREFIXES.some((prefix) =>
      adminSubPath.startsWith(prefix),
    );
  }
  if (principal.role === 'group_admin') {
    if (adminSubPath.startsWith('/chat')) return true;
    const match = adminSubPath.match(/^\/(?:groups|policies)\/([^/]+)/u);
    if (match?.[1] && principal.allowedGroups) {
      const cid = decodeURIComponent(match[1]);
      return principal.allowedGroups.includes(cid);
    }
    return false;
  }
  return false;
}

/** 组装管理后台 Hono 应用（REST API + SPA 静态托管） */
export function createAdminApp(options: AdminApiOptions): Hono {
  const logger = options.logger;
  const now = options.now ?? Date.now;
  const app = new Hono();
  const token = (options.authToken ?? process.env.ADMIN_API_TOKEN ?? '').trim();
  const viewerToken = (
    options.viewerToken ??
    process.env.ADMIN_VIEWER_TOKEN ??
    ''
  ).trim();
  const ssoConfig = {
    ...resolveDingTalkSsoConfig(),
    ...(options.sso ?? {}),
  };
  const ssoReady =
    ssoConfig.enabled && Boolean(ssoConfig.clientId && ssoConfig.clientSecret);
  const authEnabled = Boolean(token || viewerToken || ssoReady);
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? '';
  const allowInsecure =
    options.allowInsecure ?? process.env.ADMIN_ALLOW_INSECURE === 'true';
  if (nodeEnv === 'production' && !authEnabled && !allowInsecure) {
    throw new Error(
      '生产环境必须配置 ADMIN_API_TOKEN 或 ADMIN_VIEWER_TOKEN；如确需开放访问请显式设置 ADMIN_ALLOW_INSECURE=true',
    );
  }
  const trustActorHeader =
    options.trustActorHeader ?? process.env.ADMIN_TRUST_ACTOR_HEADER === 'true';
  const trustProxy =
    options.trustProxy ?? process.env.ADMIN_TRUST_PROXY === 'true';
  const allowedOrigins = new Set(
    (
      options.allowedOrigins ??
      (process.env.ADMIN_ALLOWED_ORIGINS ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    ).map((origin) => {
      try {
        return new URL(origin).origin;
      } catch {
        return origin;
      }
    }),
  );
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const ssoSecretPart = ssoReady ? `:${ssoConfig.clientSecret}` : '';
  const sessionKey = createHash('sha256')
    .update(`anthys-admin-session-v1:${token}:${viewerToken}${ssoSecretPart}`)
    .digest();
  let revokedBeforeMs = 0;

  const currentRevokedBeforeMs = async (): Promise<number> => {
    if (!options.sharedState) return revokedBeforeMs;
    try {
      const stored = await options.sharedState.getJson<{ revokedBeforeMs?: number }>(
        REVOKED_STATE_KEY,
      );
      if (
        stored &&
        typeof stored.revokedBeforeMs === 'number' &&
        Number.isFinite(stored.revokedBeforeMs)
      ) {
        revokedBeforeMs = Math.max(revokedBeforeMs, stored.revokedBeforeMs);
      }
    } catch {
      // 共享状态读取失败时回退本地吊销水位
    }
    return revokedBeforeMs;
  };

  const resolveTokenRole = (candidate: string): AdminRole | null => {
    const trimmed = candidate.trim();
    if (!trimmed) return null;
    if (token && safeEqual(trimmed, token)) return 'admin';
    if (viewerToken && safeEqual(trimmed, viewerToken)) return 'viewer';
    return null;
  };

  const authenticateRequest = async (c: {
    req: { header: (name: string) => string | undefined };
  }): Promise<AuthenticatedPrincipal | null> => {
    if (!authEnabled) return { role: 'admin', via: 'open' };
    const authorization = c.req.header('authorization');
    const bearer = authorization?.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';
    const bearerRole = resolveTokenRole(bearer);
    if (bearerRole) return { role: bearerRole, via: 'bearer' };
    const cookieVal = extractCookieValue(
      c.req.header('cookie'),
      ADMIN_SESSION_COOKIE,
    );
    const revokedWatermark = await currentRevokedBeforeMs();
    const verified = verifySessionCookie(
      cookieVal,
      sessionKey,
      now(),
      Boolean(token) || ssoReady,
      revokedWatermark,
    );
    return verified ? { ...verified, via: 'cookie' } : null;
  };

  const issueCookieForPrincipal = (
    c: {
      req: { header: (name: string) => string | undefined; url: string };
      header: (name: string, value: string) => void;
    },
    input: {
      role: AdminRole;
      staffId?: string;
      nick?: string;
      allowedGroups?: string[];
    },
  ): number => {
    const issuedAtMs = now();
    const expiresAtMs = issuedAtMs + sessionTtlMs;
    const cookieVal = signSessionCookie(
      { ...input, issuedAtMs, expiresAtMs },
      sessionKey,
    );
    const secure = isHttpsRequest(
      c.req.header('x-forwarded-proto'),
      c.req.url,
    );
    c.header(
      'set-cookie',
      buildSessionCookieHeader(cookieVal, sessionTtlMs / 1000, secure),
    );
    return expiresAtMs;
  };

  const loginLimiter = new LoginAttemptLimiter({
    ...(options.loginRateLimit ?? {}),
    now,
  });
  const tickets = new OneTimeTicketStore(
    options.ticketTtlMs ?? 60_000,
    now,
    options.sharedState,
  );
  const chatDeps: ChatStreamDeps = {
    tickets,
    ...(options.chatStream ? { chatStream: options.chatStream } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(logger ? { logger } : {}),
  };

  const admin = new Hono();
  if (!authEnabled) {
    logger?.warn(
      {},
      'ADMIN_API_TOKEN 与 ADMIN_VIEWER_TOKEN 均未配置，管理 API 处于开放状态，请仅在受控网络中使用',
    );
  }
  admin.use('*', async (c, next) => {
    const principal = await authenticateRequest(c);
    if (!principal) {
      throw new HTTPException(401, {
        message: '未授权：ADMIN_API_TOKEN 校验失败',
      });
    }
    if (!isCsrfSafe(c, principal.via, allowedOrigins)) {
      throw new HTTPException(403, {
        message: '拒绝跨源写请求（CSRF Origin 校验未通过）',
      });
    }
    bindAdminRequestSecurityContext(c.req.raw, {
      trustActorHeader,
      role: principal.role,
      ...(principal.staffId ? { staffId: principal.staffId } : {}),
    });
    const adminSubPath = c.req.path.replace(/^\/api\/v1\/admin/, '') || '/';
    if (!isRbacAllowed(principal, c.req.method, adminSubPath)) {
      throw new HTTPException(403, {
        message:
          principal.role === 'viewer'
            ? '只读凭证（ADMIN_VIEWER_TOKEN）禁止执行修改操作'
            : `当前角色（${principal.role}）无权执行该修改操作`,
      });
    }
    await next();
  });

  admin.route(
    '/',
    createConfigRoutes({
      configCenter: options.configCenter,
      traces: options.traces,
      groups: options.groups,
      ...(options.listeningGroups
        ? { listeningGroups: options.listeningGroups }
        : {}),
      ...(options.onGroupDirectorySynced
        ? { onGroupDirectorySynced: options.onGroupDirectorySynced }
        : {}),
      ...(options.activationRegistry
        ? { activationRegistry: options.activationRegistry }
        : {}),
      ...(options.activationDecisions
        ? { activationDecisions: options.activationDecisions }
        : {}),
      mcpStatus: () => options.mcp.status(),
      ...(options.llmTester ? { llmTester: options.llmTester } : {}),
      ...(options.dingtalkTester
        ? { dingtalkTester: options.dingtalkTester }
        : {}),
      ...(options.now ? { now: options.now } : {}),
    }),
  );
  admin.route(
    '/',
    createMcpRoutes({
      configCenter: options.configCenter,
      status: () => options.mcp.status(),
      applyServers: (servers) => options.mcp.applyServers(servers),
      ...(options.mcp.testServer
        ? { testServer: (id) => options.mcp.testServer!(id) }
        : {}),
    }),
  );
  if (options.governance) {
    admin.route(
      '/',
      createGovernanceRoutes({
        governance: options.governance,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.glossary) {
    admin.route(
      '/',
      createGlossaryRoutes({
        glossary: options.glossary,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.glossaryCandidates) {
    admin.route(
      '/',
      createGlossaryCandidateRoutes({
        candidates: options.glossaryCandidates,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.skills) {
    admin.route(
      '/',
      createSkillRoutes({
        skills: options.skills,
        ...(options.skillFiles ? { skillFiles: options.skillFiles } : {}),
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.plugins) {
    admin.route(
      '/',
      createPluginRoutes({
        plugins: options.plugins,
        configCenter: options.configCenter,
        ...(logger ? { logger } : {}),
      }),
    );
  }
  if (options.projects) {
    admin.route(
      '/',
      createProjectRoutes({
        projects: options.projects,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.github) {
    admin.route(
      '/',
      createGithubRoutes({
        github: options.github,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.personas && options.identities) {
    admin.route(
      '/',
      createPersonaRoutes({
        personas: options.personas,
        identities: options.identities,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.memories) {
    admin.route(
      '/',
      createMemoryRoutes({
        memories: options.memories,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.groupWorkspace && options.groupModelRoutes) {
    admin.route(
      '/',
      createGroupRoutes({
        workspace: options.groupWorkspace,
        modelRoutes: options.groupModelRoutes,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.personSettings) {
    admin.route(
      '/',
      createPersonSettingsRoutes({
        settings: options.personSettings,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.whitelist) {
    admin.route(
      '/',
      createWhitelistRoutes({
        whitelist: options.whitelist,
        configCenter: options.configCenter,
      }),
    );
  }
  if (options.testcaseWorkspaces) {
    admin.route(
      '/',
      createTestcaseRoutes({
        workspaces: options.testcaseWorkspaces,
        configCenter: options.configCenter,
      }),
    );
  }

  admin.get('/feedback', async (c) => {
    if (!options.feedback) return c.json({ ok: true, items: [] });
    const limit = Number(c.req.query('limit') ?? 50);
    const items = await options.feedback.list(
      Number.isFinite(limit) ? limit : 50,
    );
    return c.json({ ok: true, items });
  });

  admin.get('/usage', async (c) => {
    if (!options.usage) {
      return c.json({
        ok: true,
        summary: {
          sinceMs: 0,
          totalTokens: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalTurns: 0,
          totalCostMicros: 0,
          pricedTurns: 0,
          byUser: [],
          byConversation: [],
          byModel: [],
          byWorker: [],
          byJobKind: [],
        } satisfies UsageSummary,
      });
    }
    const days = Number(c.req.query('days') ?? 1);
    const summary = await options.usage.summary(
      Number.isFinite(days) ? Math.min(90, Math.max(1, days)) : 1,
    );
    return c.json({ ok: true, summary });
  });

  admin.get('/usage/departments', async (c) => {
    const days = Number(c.req.query('days') ?? 1);
    const departments = options.usage?.departmentSummary
      ? ((await options.usage.departmentSummary(
          Number.isFinite(days) ? Math.min(90, Math.max(1, days)) : 1,
        )) as DepartmentUsageRow[])
      : [];
    if (c.req.query('format') === 'csv') {
      return c.text(DepartmentBilling.toCsv(departments), 200, {
        'content-type': 'text/csv; charset=utf-8',
      });
    }
    return c.json({ ok: true, departments });
  });

  admin.get('/bots', (c) => {
    return c.json({ ok: true, bots: options.bots?.list() ?? [] });
  });

  admin.get('/scheduled-tasks', async (c) => {
    if (!options.scheduledTasks) return c.json({ ok: true, tasks: [] });
    return c.json({ ok: true, tasks: await options.scheduledTasks.list() });
  });

  admin.get('/scheduled-tasks/system-loops', async (c) => {
    if (!options.scheduledTasks?.systemLoops) {
      return c.json({ ok: true, loops: [] });
    }
    return c.json({ ok: true, loops: await options.scheduledTasks.systemLoops() });
  });

  admin.post('/scheduled-tasks', async (c) => {
    if (!options.scheduledTasks) {
      return c.json({ ok: false, error: '定时任务未启用' }, 503);
    }
    const rawBody = await c.req.json().catch(() => ({}));
    const input = rawBody as ScheduledTaskInput;
    const kind = input.kind ?? 'prompt';
    const needsPrompt = kind === 'prompt' || kind === 'reminder';
    if (!input.conversationId?.trim() || (needsPrompt && !input.prompt?.trim())) {
      return c.json({ ok: false, error: '缺少 conversationId 或 prompt' }, 400);
    }
    const contractCheck = ScheduledTaskInputSchema.safeParse({
      ...input,
      cron: typeof input.cron === 'string' && input.cron.trim() ? input.cron : '0 9 * * *',
    });
    if (!contractCheck.success) {
      return c.json(
        { ok: false, error: contractCheck.error.issues[0]?.message ?? '定时任务参数无效' },
        400,
      );
    }
    let task: ScheduledTask;
    try {
      task = await options.scheduledTasks.create(input);
    } catch (error) {
      return c.json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        400,
      );
    }
    await recordWebAudit(
      options.configCenter,
      webActor(c),
      'UPDATE_SCHEDULES',
      {},
      { ...task },
    );
    return c.json({ ok: true, task });
  });

  admin.put('/scheduled-tasks/:id', async (c) => {
    if (!options.scheduledTasks) {
      return c.json({ ok: false, error: '定时任务未启用' }, 503);
    }
    const id = c.req.param('id');
    const input = (await c.req.json().catch(() => ({}))) as ScheduledTaskUpdate;
    const before = {
      ...((await options.scheduledTasks.list()).find((task) => task.id === id) ??
        { id }),
    };
    let task: ScheduledTask;
    try {
      task = await options.scheduledTasks.update(id, input);
    } catch (error) {
      return c.json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        400,
      );
    }
    await recordWebAudit(
      options.configCenter,
      webActor(c),
      'UPDATE_SCHEDULES',
      { ...before },
      { ...task },
    );
    return c.json({ ok: true, task });
  });

  admin.delete('/scheduled-tasks/:id', async (c) => {
    if (!options.scheduledTasks) {
      return c.json({ ok: false, error: '定时任务未启用' }, 503);
    }
    const id = c.req.param('id');
    const before = {
      ...((await options.scheduledTasks.list()).find((task) => task.id === id) ??
        { id }),
    };
    const removed = await options.scheduledTasks.remove(id);
    if (removed) {
      await recordWebAudit(
        options.configCenter,
        webActor(c),
        'UPDATE_SCHEDULES',
        { ...before },
        {},
      );
    }
    return c.json({ ok: true, removed });
  });

  admin.post('/scheduled-tasks/:id/run', async (c) => {
    if (!options.scheduledTasks?.runNow) {
      return c.json({ ok: false, error: '立即执行未启用' }, 503);
    }
    const id = c.req.param('id');
    try {
      await options.scheduledTasks.runNow(id);
    } catch (error) {
      return c.json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        400,
      );
    }
    await recordWebAudit(
      options.configCenter,
      webActor(c),
      'UPDATE_SCHEDULES',
      { id },
      { id, trigger: 'run-now' },
    );
    return c.json({ ok: true });
  });

  admin.post('/chat/tickets', async (c) => {
    if (!options.chatStream) {
      return c.json({ ok: false, error: '在线对话未启用' }, 503);
    }
    const ticket = await tickets.issueAsync();
    options.metrics?.inc('console_ticket_total');
    return c.json({ ok: true, ...ticket });
  });

  app.get('/health', (c) => c.json({ ok: true, service: 'admin-console' }));
  app.get('/healthz', (c) => c.json({ ok: true, service: 'admin-console' }));

  app.get('/readyz', async (c) => {
    if (!options.readiness) {
      return c.json({ ok: true, ready: true });
    }
    try {
      const result = await options.readiness();
      return c.json(
        { ok: result.ready, ready: result.ready, ...(result.detail ? { detail: result.detail } : {}) },
        result.ready ? 200 : 503,
      );
    } catch (error) {
      logger?.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'readyz check failed',
      );
      return c.json({ ok: false, ready: false, detail: '服务暂不可用' }, 503);
    }
  });

  app.get('/api/v1/auth/session', async (c) => {
    const principal = await authenticateRequest(c);
    return c.json({
      ok: true,
      authRequired: authEnabled,
      authenticated: Boolean(principal),
      role: principal?.role ?? null,
      ssoEnabled: ssoReady,
      ...(ssoReady ? { ssoLoginUrl: '/api/v1/auth/dingtalk/login' } : {}),
      ...(principal?.staffId ? { staffId: principal.staffId } : {}),
      ...(principal?.nick ? { nick: principal.nick } : {}),
      ...(principal?.allowedGroups ? { allowedGroups: principal.allowedGroups } : {}),
    });
  });

  app.post('/api/v1/auth/session', async (c) => {
    if (!authEnabled) {
      return c.json({
        ok: true,
        authRequired: false,
        authenticated: true,
        role: 'admin' satisfies AdminRole,
        ssoEnabled: ssoReady,
      });
    }
    const ip = clientIp(c, trustProxy);
    const limit = loginLimiter.check(ip);
    if (!limit.allowed) {
      c.header('retry-after', String(Math.ceil(limit.retryAfterMs / 1000)));
      return c.json(
        { ok: false, error: '登录失败次数过多，请稍后再试' },
        429,
      );
    }
    const body: Record<string, unknown> = await readJsonBody(c).catch(() => ({}));
    const bodyToken = typeof body.token === 'string' ? body.token : '';
    const authHeader = c.req.header('authorization');
    const bearer = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : '';
    const role = resolveTokenRole(bodyToken || bearer);
    if (!role) {
      loginLimiter.recordFailure(ip);
      return c.json({ ok: false, error: '未授权：Token 无效' }, 401);
    }
    loginLimiter.recordSuccess(ip);
    const expiresAtMs = issueCookieForPrincipal(c, { role });
    return c.json({
      ok: true,
      authRequired: true,
      authenticated: true,
      role,
      ssoEnabled: ssoReady,
      expiresAt: new Date(expiresAtMs).toISOString(),
    });
  });

  app.delete('/api/v1/auth/session', (c) => {
    const secure = isHttpsRequest(
      c.req.header('x-forwarded-proto'),
      c.req.url,
    );
    c.header('set-cookie', buildSessionCookieHeader('', 0, secure));
    return c.json({ ok: true, authenticated: false, role: null });
  });

  app.post('/api/v1/auth/logout-all', async (c) => {
    const principal = await authenticateRequest(c);
    if (!principal) {
      return c.json({ ok: false, error: '未授权' }, 401);
    }
    if (!isCsrfSafe(c, principal.via, allowedOrigins)) {
      return c.json({ ok: false, error: '拒绝跨源写请求' }, 403);
    }
    if (principal.role !== 'admin') {
      return c.json({ ok: false, error: '仅管理员可执行全员会话吊销' }, 403);
    }
    revokedBeforeMs = Math.max(revokedBeforeMs, now());
    if (options.sharedState) {
      await options.sharedState.setJson(REVOKED_STATE_KEY, { revokedBeforeMs });
    }
    const secure = isHttpsRequest(
      c.req.header('x-forwarded-proto'),
      c.req.url,
    );
    c.header('set-cookie', buildSessionCookieHeader('', 0, secure));
    return c.json({
      ok: true,
      revokedBeforeMs,
      authenticated: false,
    });
  });

  app.route(
    '/api/v1/auth',
    createDingTalkSsoRoutes({
      config: ssoConfig,
      stateSecret: sessionKey,
      adminStaffIds: () => options.configCenter.getSystemConfig().dingtalk.adminStaffIds,
      issueSession: (c, user) => {
        issueCookieForPrincipal(c, user);
      },
      ...(options.sso?.fetchImpl ? { fetchImpl: options.sso.fetchImpl } : {}),
      now,
    }),
  );

  app.get('/metrics', async (c) => {
    if (!(await authenticateRequest(c))) {
      return c.json({ ok: false, error: '未授权' }, 401);
    }
    if (!options.metrics) {
      return c.text('# metrics disabled\n', 200, {
        'content-type': 'text/plain; version=0.0.4',
      });
    }
    return c.text(options.metrics.render(), 200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
    });
  });

  app.get('/api/v1/chat/stream', (c) => handleChatStream(c, chatDeps));

  app.route(
    '/api/v1/webhooks',
    createGithubWebhookRoutes({
      ...(options.githubWebhook?.secret !== undefined
        ? { secret: options.githubWebhook.secret }
        : {}),
      ...(options.githubWebhook?.onEvent
        ? { onEvent: options.githubWebhook.onEvent }
        : {}),
      ...(options.metrics ? { metrics: options.metrics } : {}),
      ...(logger ? { logger } : {}),
    }),
  );

  app.route('/api/v1/admin', admin);
  app.all('/api/*', (c) =>
    c.json({ ok: false, error: `未找到接口: ${c.req.path}` }, 404),
  );

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return c.json({ ok: false, error: error.message }, error.status);
    }
    const message = error instanceof Error ? error.message : String(error);
    logger?.warn({ error: message, path: c.req.path }, 'admin api request failed');
    return c.json({ ok: false, error: '服务器内部错误' }, 500);
  });

  if (options.staticDir && existsSync(options.staticDir)) {
    app.use('*', serveStatic({ root: options.staticDir }));
    app.get(
      '*',
      serveStatic({
        root: options.staticDir,
        rewriteRequestPath: () => '/index.html',
      }),
    );
  }

  return app;
}

/** 启动管理后台 HTTP 服务（与 Stream 机器人在同一进程内） */
export function startAdminServer(options: AdminServerOptions): {
  app: Hono;
  port: number;
  close: () => Promise<void>;
} {
  const app = createAdminApp(options);
  const port = options.port ?? Number(process.env.ADMIN_PORT ?? 8787);
  const server = serve(
    {
      fetch: app.fetch,
      port,
      hostname: options.hostname ?? '0.0.0.0',
    },
    (info) => {
      options.logger?.info(
        { port: info.port, staticDir: options.staticDir ?? null },
        'admin console listening',
      );
    },
  );
  return {
    app,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
