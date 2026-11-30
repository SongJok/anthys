import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';

export type AdminRbacRole = 'admin' | 'group_admin' | 'editor' | 'viewer';

export interface DingTalkSsoConfig {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
  editorStaffIds: string[];
  viewerStaffIds: string[];
  groupAdminMap: Record<string, string[]>;
}

export interface DingTalkSsoUser {
  staffId: string;
  nick: string;
  unionId?: string;
}

export interface DingTalkSsoRoutesDeps {
  config: DingTalkSsoConfig;
  stateSecret: Buffer;
  adminStaffIds: () => string[];
  issueSession: (
    c: Context,
    user: {
      role: AdminRbacRole;
      staffId: string;
      nick: string;
      allowedGroups?: string[];
    },
  ) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseGroupAdminMap(raw: string | undefined): Record<string, string[]> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [staffId, groups] of Object.entries(parsed)) {
      if (!staffId.trim() || !Array.isArray(groups)) continue;
      const list = groups
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean);
      if (list.length > 0) out[staffId.trim()] = list;
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveDingTalkSsoConfig(
  env: NodeJS.ProcessEnv = process.env,
): DingTalkSsoConfig {
  const enabled = ['1', 'true', 'yes', 'on'].includes(
    (env.DINGTALK_SSO_ENABLED ?? '').trim().toLowerCase(),
  );
  return {
    enabled,
    clientId: (
      env.DINGTALK_SSO_CLIENT_ID ??
      env.DINGTALK_CLIENT_ID ??
      ''
    ).trim(),
    clientSecret: (
      env.DINGTALK_SSO_CLIENT_SECRET ??
      env.DINGTALK_CLIENT_SECRET ??
      ''
    ).trim(),
    callbackUrl: (env.DINGTALK_SSO_CALLBACK_URL ?? '').trim(),
    editorStaffIds: parseList(env.ADMIN_EDITOR_STAFF_IDS),
    viewerStaffIds: parseList(env.ADMIN_VIEWER_STAFF_IDS),
    groupAdminMap: parseGroupAdminMap(env.ADMIN_GROUP_ADMIN_MAP),
  };
}

export function resolveSsoRole(
  staffId: string,
  adminStaffIds: readonly string[],
  config: Pick<
    DingTalkSsoConfig,
    'editorStaffIds' | 'viewerStaffIds' | 'groupAdminMap'
  >,
): { role: AdminRbacRole; allowedGroups?: string[] } | null {
  const id = staffId.trim();
  if (!id) return null;
  if (adminStaffIds.includes(id)) return { role: 'admin' };
  const groups = config.groupAdminMap[id];
  if (groups && groups.length > 0) {
    return { role: 'group_admin', allowedGroups: groups };
  }
  if (config.editorStaffIds.includes(id)) return { role: 'editor' };
  if (config.viewerStaffIds.includes(id)) return { role: 'viewer' };
  return null;
}

function signState(expiresAtMs: number, nonce: string, key: Buffer): string {
  const payload = `${expiresAtMs}.${nonce}`;
  const sig = createHmac('sha256', key).update(`sso:${payload}`).digest('hex');
  return `${payload}.${sig}`;
}

function verifyState(state: string, key: Buffer, nowMs: number): boolean {
  const parts = state.split('.');
  if (parts.length !== 3) return false;
  const [expiresRaw, nonce, sig] = parts;
  if (!expiresRaw || !nonce || !sig) return false;
  const expiresAtMs = Number(expiresRaw);
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) return false;
  const expected = createHmac('sha256', key)
    .update(`sso:${expiresRaw}.${nonce}`)
    .digest('hex');
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function buildDingTalkAuthorizeUrl(
  config: Pick<DingTalkSsoConfig, 'clientId' | 'callbackUrl'>,
  state: string,
): string {
  const url = new URL('https://login.dingtalk.com/oauth2/auth');
  url.searchParams.set('redirect_uri', config.callbackUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('scope', 'openid');
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

async function exchangeDingTalkAuthCode(
  config: Pick<DingTalkSsoConfig, 'clientId' | 'clientSecret'>,
  authCode: string,
  fetchImpl: typeof fetch,
): Promise<DingTalkSsoUser> {
  const tokenRes = await fetchImpl(
    'https://api.dingtalk.com/v1.0/oauth2/userAccessToken',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        code: authCode,
        grantType: 'authorization_code',
      }),
    },
  );
  if (!tokenRes.ok) {
    throw new Error(`钉钉换取 userAccessToken 失败（HTTP ${tokenRes.status}）`);
  }
  const tokenJson = (await tokenRes.json()) as { accessToken?: string };
  const accessToken = tokenJson.accessToken?.trim();
  if (!accessToken) {
    throw new Error('钉钉返回空的 userAccessToken');
  }

  const userRes = await fetchImpl(
    'https://api.dingtalk.com/v1.0/contact/users/me',
    {
      headers: { 'x-acs-dingtalk-access-token': accessToken },
    },
  );
  if (!userRes.ok) {
    throw new Error(`钉钉获取用户信息失败（HTTP ${userRes.status}）`);
  }
  const userJson = (await userRes.json()) as {
    nick?: string;
    unionId?: string;
    openId?: string;
    mobile?: string;
    visitor?: boolean;
  };
  const staffId = (userJson.unionId ?? userJson.openId ?? '').trim();
  if (!staffId) {
    throw new Error('钉钉用户信息缺少 unionId / openId');
  }
  return {
    staffId,
    nick: userJson.nick?.trim() || staffId,
    ...(userJson.unionId ? { unionId: userJson.unionId } : {}),
  };
}

export function createDingTalkSsoRoutes(deps: DingTalkSsoRoutesDeps): Hono {
  const app = new Hono();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;

  app.get('/dingtalk/config', (c) =>
    c.json({
      ok: true,
      enabled:
        deps.config.enabled &&
        Boolean(deps.config.clientId && deps.config.clientSecret),
      callbackUrl: deps.config.callbackUrl || null,
    }),
  );

  app.get('/dingtalk/login', (c) => {
    if (!deps.config.enabled) {
      return c.json({ ok: false, error: '钉钉扫码 SSO 未启用' }, 404);
    }
    if (!deps.config.clientId || !deps.config.clientSecret) {
      return c.json({ ok: false, error: '钉钉 SSO 凭据未配置' }, 503);
    }
    const callbackUrl =
      deps.config.callbackUrl ||
      `${new URL(c.req.url).origin}/api/v1/auth/dingtalk/callback`;
    const state = signState(
      now() + 5 * 60_000,
      randomBytes(12).toString('hex'),
      deps.stateSecret,
    );
    const authorizeUrl = buildDingTalkAuthorizeUrl(
      { clientId: deps.config.clientId, callbackUrl },
      state,
    );
    if (c.req.query('format') === 'json') {
      return c.json({ ok: true, authorizeUrl, state });
    }
    return c.redirect(authorizeUrl);
  });

  app.get('/dingtalk/callback', async (c) => {
    if (!deps.config.enabled) {
      return c.json({ ok: false, error: '钉钉扫码 SSO 未启用' }, 404);
    }
    const code = (
      c.req.query('authCode') ??
      c.req.query('code') ??
      ''
    ).trim();
    const state = (c.req.query('state') ?? '').trim();
    if (!code || !state || !verifyState(state, deps.stateSecret, now())) {
      return c.json({ ok: false, error: '无效或过期的 SSO state 参数' }, 400);
    }
    let user: DingTalkSsoUser;
    try {
      user = await exchangeDingTalkAuthCode(deps.config, code, fetchImpl);
    } catch (error) {
      return c.json(
        {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        },
        401,
      );
    }
    const granted = resolveSsoRole(
      user.staffId,
      deps.adminStaffIds(),
      deps.config,
    );
    if (!granted) {
      return c.json(
        {
          ok: false,
          error: `员工 ${user.nick}（${user.staffId}）无控制台访问权限，请联系管理员配置`,
        },
        403,
      );
    }
    deps.issueSession(c, {
      role: granted.role,
      staffId: user.staffId,
      nick: user.nick,
      ...(granted.allowedGroups ? { allowedGroups: granted.allowedGroups } : {}),
    });
    if (c.req.query('format') === 'json') {
      return c.json({
        ok: true,
        authenticated: true,
        role: granted.role,
        staffId: user.staffId,
        nick: user.nick,
        ...(granted.allowedGroups ? { allowedGroups: granted.allowedGroups } : {}),
      });
    }
    return c.redirect('/');
  });

  return app;
}
