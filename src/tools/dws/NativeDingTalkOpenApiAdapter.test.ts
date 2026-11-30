import { describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '../../types/core.js';
import { NativeDingTalkOpenApiAdapter } from './NativeDingTalkOpenApiAdapter.js';
import { NativeDingTalkToolProvider } from './NativeDingTalkToolProvider.js';

const mockCtx: ExecutionContext = {
  conversationId: 'cid-1',
  messageId: 'mid-1',
  conversationType: '1',
  senderStaffId: 'staff-001',
  senderNick: '测试员',
  deadlineAt: Date.now() + 30_000,
  now: Date.now,
};

describe('NativeDingTalkOpenApiAdapter & NativeDingTalkToolProvider', () => {
  it('calls DingTalk OpenAPI endpoints with access token header', async () => {
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/v1.0/contact/users/search')) {
        return new Response(JSON.stringify({ list: ['u-1'] }), { status: 200 });
      }
      if (target.includes('/topapi/v2/user/get')) {
        return new Response(
          JSON.stringify({
            errcode: 0,
            result: { userid: 'u-1', name: '张工程师', title: '后端开发' },
          }),
          { status: 200 },
        );
      }
      if (target.includes('/v1.0/todo/users/')) {
        return new Response(
          JSON.stringify({ id: 'todo-88', subject: '提交周报' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    });

    const adapter = new NativeDingTalkOpenApiAdapter({
      getAccessToken: async () => 'token-xyz',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const contacts = await adapter.searchContacts('张');
    expect(contacts).toEqual([
      { userId: 'u-1', name: '张工程师', title: '后端开发' },
    ]);

    const firstCallInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(
      (firstCallInit.headers as Record<string, string>)[
        'x-acs-dingtalk-access-token'
      ],
    ).toBe('token-xyz');

    const provider = new NativeDingTalkToolProvider({ adapter });
    const tools = await provider.getTools(mockCtx);
    expect(tools.map((t) => t.name)).toEqual([
      'dingtalk_openapi_read',
      'dingtalk_openapi_todo_create',
    ]);

    const todoRes = JSON.parse(
      await tools[1].execute({ subject: '提交周报' }, mockCtx),
    ) as { ok: boolean; task: { taskId: string } };
    expect(todoRes.ok).toBe(true);
    expect(todoRes.task.taskId).toBe('todo-88');
  });

  it('normalizes OpenAPI HTTP errors cleanly', async () => {
    const adapter = new NativeDingTalkOpenApiAdapter({
      getAccessToken: async () => 'bad-token',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ message: 'Forbidden.AccessDenied' }), {
          status: 403,
        })) as unknown as typeof fetch,
    });

    await expect(adapter.searchContacts('test')).rejects.toThrow(
      /Forbidden\.AccessDenied/,
    );
  });
});
