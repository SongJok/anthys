import type {
  ApprovalInstanceSummary,
  ApprovalListInput,
  CalendarEventSummary,
  ContactSummary,
  DingTalkWorkspaceAdapter,
  TodoTaskInput,
  TodoTaskResult,
} from './DingTalkWorkspaceAdapter.js';

export interface NativeDingTalkOpenApiOptions {
  getAccessToken: () => Promise<string>;
  apiBaseUrl?: string;
  oapiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 原生钉钉 OpenAPI 工作区适配器：
 * 不依赖外部 `dws` 二进制，直接通过企业内部应用 `access_token` 调用钉钉开放平台 HTTP API。
 */
export class NativeDingTalkOpenApiAdapter implements DingTalkWorkspaceAdapter {
  public readonly adapterName = 'dingtalk_openapi';
  private readonly apiBaseUrl: string;
  private readonly oapiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: NativeDingTalkOpenApiOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.dingtalk.com').replace(
      /\/+$/,
      '',
    );
    this.oapiBaseUrl = (
      options.oapiBaseUrl ?? 'https://oapi.dingtalk.com'
    ).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestOpenApi<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
  ): Promise<T> {
    const token = await this.options.getAccessToken();
    const url = new URL(`${this.apiBaseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }
    const response = await this.fetchImpl(url.toString(), {
      method,
      headers: {
        'x-acs-dingtalk-access-token': token,
        'content-type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    const payload = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (!response.ok) {
      const msg =
        (typeof payload.message === 'string' && payload.message) ||
        (typeof payload.errmsg === 'string' && payload.errmsg) ||
        `HTTP ${response.status}`;
      throw new Error(`DingTalk OpenAPI ${path} 调用失败: ${msg}`);
    }
    return payload as T;
  }

  public async searchContacts(
    query: string,
    options?: { offset?: number; limit?: number },
  ): Promise<ContactSummary[]> {
    const data = await this.requestOpenApi<{
      list?: string[];
    }>('POST', '/v1.0/contact/users/search', {
      queryWord: query,
      offset: options?.offset ?? 0,
      size: Math.min(50, Math.max(1, options?.limit ?? 10)),
    });
    const ids = Array.isArray(data.list) ? data.list : [];
    const results: ContactSummary[] = [];
    for (const userId of ids.slice(0, 10)) {
      const detail = await this.getUserDetail(userId);
      if (detail) {
        results.push(detail);
      } else {
        results.push({ userId, name: userId });
      }
    }
    return results;
  }

  public async getUserDetail(userId: string): Promise<ContactSummary | null> {
    const token = await this.options.getAccessToken();
    const url = `${this.oapiBaseUrl}/topapi/v2/user/get?access_token=${encodeURIComponent(token)}`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userid: userId }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data = (await response.json().catch(() => ({}))) as {
      errcode?: number;
      errmsg?: string;
      result?: {
        userid?: string;
        name?: string;
        title?: string;
        mobile?: string;
        email?: string;
      };
    };
    if (!response.ok || (data.errcode && data.errcode !== 0)) {
      if (data.errcode === 60121) return null;
      throw new Error(
        `DingTalk user detail failed: ${data.errmsg ?? `HTTP ${response.status}`}`,
      );
    }
    const r = data.result;
    if (!r?.userid) return null;
    return {
      userId: r.userid,
      name: r.name ?? r.userid,
      ...(r.title ? { title: r.title } : {}),
      ...(r.mobile ? { mobile: r.mobile } : {}),
      ...(r.email ? { email: r.email } : {}),
    };
  }

  public async listCalendarEvents(input: {
    userId: string;
    timeMin: string;
    timeMax: string;
    calendarId?: string;
    maxResults?: number;
  }): Promise<CalendarEventSummary[]> {
    const calendarId = encodeURIComponent(input.calendarId ?? 'primary');
    const userId = encodeURIComponent(input.userId);
    const data = await this.requestOpenApi<{
      events?: Array<{
        id?: string;
        summary?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
        location?: { displayName?: string };
      }>;
    }>(
      'GET',
      `/v1.0/calendar/users/${userId}/calendars/${calendarId}/events`,
      undefined,
      {
        timeMin: input.timeMin,
        timeMax: input.timeMax,
        maxResults: input.maxResults ?? 20,
      },
    );
    return (data.events ?? []).map((ev) => ({
      eventId: ev.id ?? '',
      summary: ev.summary ?? '',
      start: ev.start?.dateTime ?? ev.start?.date ?? '',
      end: ev.end?.dateTime ?? ev.end?.date ?? '',
      ...(ev.location?.displayName ? { location: ev.location.displayName } : {}),
    }));
  }

  public async createTodoTask(input: TodoTaskInput): Promise<TodoTaskResult> {
    const userId = encodeURIComponent(input.userId);
    const data = await this.requestOpenApi<{ id?: string; subject?: string }>(
      'POST',
      `/v1.0/todo/users/${userId}/tasks`,
      {
        subject: input.subject,
        ...(input.description ? { description: input.description } : {}),
        ...(input.dueTimeMs ? { dueTime: input.dueTimeMs } : {}),
        executorIds:
          input.executorIds && input.executorIds.length > 0
            ? input.executorIds
            : [input.userId],
      },
    );
    return {
      taskId: data.id ?? '',
      subject: data.subject ?? input.subject,
    };
  }

  public async listApprovalInstances(
    input: ApprovalListInput,
  ): Promise<ApprovalInstanceSummary[]> {
    const data = await this.requestOpenApi<{
      result?: { list?: string[] };
    }>('POST', '/v1.0/workflow/processes/instanceIds/query', {
      processCode: input.processCode,
      startTime: input.startTimeMs,
      ...(input.endTimeMs ? { endTime: input.endTimeMs } : {}),
      ...(input.userIds?.length ? { userIds: input.userIds } : {}),
      maxResults: Math.min(20, Math.max(1, input.maxResults ?? 10)),
      nextToken: 0,
    });
    const list = data.result?.list ?? [];
    return list.map((instanceId) => ({ instanceId }));
  }
}
