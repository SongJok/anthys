import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  createDingTalkSsoRoutes,
  resolveDingTalkSsoConfig,
  resolveSsoRole,
} from './sso.js';

describe('DingTalk OAuth2 SSO & RBAC', () => {
  it('按配置顺序解析 admin / group_admin / editor / viewer 角色', () => {
    const cfg = resolveDingTalkSsoConfig({
      DINGTALK_SSO_ENABLED: 'true',
      DINGTALK_SSO_CLIENT_ID: 'sso-cid',
      DINGTALK_SSO_CLIENT_SECRET: 'sso-sec',
      ADMIN_EDITOR_STAFF_IDS: 'staff-ed,staff-ad',
      ADMIN_VIEWER_STAFF_IDS: 'staff-vw',
      ADMIN_GROUP_ADMIN_MAP: JSON.stringify({ 'staff-ga': ['cid-1', 'cid-2'] }),
    });
    expect(cfg.enabled).toBe(true);
    expect(resolveSsoRole('staff-ad', ['staff-ad'], cfg)).toEqual({ role: 'admin' });
    expect(resolveSsoRole('staff-ga', ['staff-ad'], cfg)).toEqual({
      role: 'group_admin',
      allowedGroups: ['cid-1', 'cid-2'],
    });
    expect(resolveSsoRole('staff-ed', ['staff-ad'], cfg)).toEqual({ role: 'editor' });
    expect(resolveSsoRole('staff-vw', ['staff-ad'], cfg)).toEqual({ role: 'viewer' });
    expect(resolveSsoRole('stranger', ['staff-ad'], cfg)).toBeNull();
  });

  it('登录生成签名 state，回调换取身份并签发会话', async () => {
    const issued: Array<{ role: string; staffId: string; nick: string }> = [];
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('userAccessToken')) {
        return new Response(JSON.stringify({ accessToken: 'uat-1' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ unionId: 'staff-ed', nick: '王编辑' }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const app = new Hono();
    app.route(
      '/api/v1/auth',
      createDingTalkSsoRoutes({
        config: {
          enabled: true,
          clientId: 'cid',
          clientSecret: 'sec',
          callbackUrl: 'https://console.example.com/api/v1/auth/dingtalk/callback',
          editorStaffIds: ['staff-ed'],
          viewerStaffIds: [],
          groupAdminMap: {},
        },
        stateSecret: Buffer.from('secret-key-bytes'),
        adminStaffIds: () => ['admin-1'],
        issueSession: (_c, user) => {
          issued.push(user);
        },
        fetchImpl: fetchMock,
      }),
    );

    const loginRes = await app.request('/api/v1/auth/dingtalk/login?format=json');
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { authorizeUrl: string; state: string };
    expect(loginJson.authorizeUrl).toContain('login.dingtalk.com/oauth2/auth');

    const badCallback = await app.request(
      '/api/v1/auth/dingtalk/callback?authCode=abc&state=tampered',
    );
    expect(badCallback.status).toBe(400);

    const okCallback = await app.request(
      `/api/v1/auth/dingtalk/callback?authCode=abc&state=${encodeURIComponent(loginJson.state)}&format=json`,
    );
    expect(okCallback.status).toBe(200);
    expect(await okCallback.json()).toMatchObject({
      ok: true,
      role: 'editor',
      staffId: 'staff-ed',
      nick: '王编辑',
    });
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ role: 'editor', staffId: 'staff-ed' });
  });
});
