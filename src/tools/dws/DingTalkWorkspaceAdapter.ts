export interface ContactSummary {
  userId: string;
  name: string;
  title?: string;
  department?: string;
  mobile?: string;
  email?: string;
}

export interface CalendarEventSummary {
  eventId: string;
  summary: string;
  start: string;
  end: string;
  location?: string;
}

export interface TodoTaskInput {
  userId: string;
  subject: string;
  description?: string;
  dueTimeMs?: number;
  executorIds?: string[];
}

export interface TodoTaskResult {
  taskId: string;
  subject: string;
}

export interface ApprovalListInput {
  processCode: string;
  startTimeMs: number;
  endTimeMs?: number;
  userIds?: string[];
  maxResults?: number;
}

export interface ApprovalInstanceSummary {
  instanceId: string;
}

/**
 * 钉钉组织协同统一适配器接口：
 * 屏蔽底层是 DWS CLI（个人授权模式）还是原生 DingTalk OpenAPI（企业应用免 CLI 模式）。
 */
export interface DingTalkWorkspaceAdapter {
  readonly adapterName: string;
  searchContacts(
    query: string,
    options?: { offset?: number; limit?: number },
  ): Promise<ContactSummary[]>;
  getUserDetail(userId: string): Promise<ContactSummary | null>;
  listCalendarEvents(input: {
    userId: string;
    timeMin: string;
    timeMax: string;
    calendarId?: string;
    maxResults?: number;
  }): Promise<CalendarEventSummary[]>;
  createTodoTask(input: TodoTaskInput): Promise<TodoTaskResult>;
  listApprovalInstances(
    input: ApprovalListInput,
  ): Promise<ApprovalInstanceSummary[]>;
}
