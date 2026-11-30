import type {
  ExecutionContext,
  IToolProvider,
  ToolDefinition,
} from '../../types/core.js';
import type { DingTalkWorkspaceAdapter } from './DingTalkWorkspaceAdapter.js';

export interface NativeDingTalkToolProviderOptions {
  adapter: DingTalkWorkspaceAdapter;
  enabled?: () => boolean;
}

/**
 * 原生钉钉 OpenAPI 工具提供方：
 * 当环境未安装 `dws` CLI 或配置 `DINGTALK_WORKSPACE_ADAPTER=openapi|auto` 时，提供标准化通讯录、日程、待办、审批操作。
 */
export class NativeDingTalkToolProvider implements IToolProvider {
  public readonly providerName = 'dingtalk_openapi';

  constructor(private readonly options: NativeDingTalkToolProviderOptions) {}

  public async getTools(_ctx: ExecutionContext): Promise<ToolDefinition[]> {
    if (this.options.enabled && !this.options.enabled()) {
      return [];
    }
    const { adapter } = this.options;

    const readTool: ToolDefinition = {
      name: 'dingtalk_openapi_read',
      risk: 'read',
      source: 'dingtalk_openapi',
      description:
        '通过原生钉钉 OpenAPI 只读查询通讯录、员工详情、日程事件或审批实例列表。',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'search_contacts',
              'get_user',
              'list_calendar_events',
              'list_approval_instances',
            ],
          },
          query: { type: 'string', description: '通讯录搜索关键词' },
          userId: { type: 'string', description: '员工 userId/unionId' },
          timeMin: { type: 'string', description: '日程开始 ISO-8601' },
          timeMax: { type: 'string', description: '日程结束 ISO-8601' },
          processCode: { type: 'string', description: '审批表单 processCode' },
          startTimeMs: { type: 'number', description: '审批查询开始时间戳(ms)' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (args, ctx) => {
        const action = String(args.action ?? '');
        if (action === 'search_contacts') {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query) throw new Error('search_contacts 需要 query');
          const items = await adapter.searchContacts(query, {
            limit: typeof args.limit === 'number' ? args.limit : 10,
          });
          return JSON.stringify({ ok: true, items });
        }
        if (action === 'get_user') {
          const userId =
            typeof args.userId === 'string' && args.userId.trim()
              ? args.userId.trim()
              : ctx.senderStaffId;
          const user = await adapter.getUserDetail(userId);
          return JSON.stringify({ ok: true, user });
        }
        if (action === 'list_calendar_events') {
          const timeMin =
            typeof args.timeMin === 'string' ? args.timeMin.trim() : '';
          const timeMax =
            typeof args.timeMax === 'string' ? args.timeMax.trim() : '';
          if (!timeMin || !timeMax) {
            throw new Error('list_calendar_events 需要 timeMin 与 timeMax');
          }
          const userId =
            typeof args.userId === 'string' && args.userId.trim()
              ? args.userId.trim()
              : ctx.senderStaffId;
          const events = await adapter.listCalendarEvents({
            userId,
            timeMin,
            timeMax,
            maxResults: typeof args.limit === 'number' ? args.limit : 20,
          });
          return JSON.stringify({ ok: true, events });
        }
        if (action === 'list_approval_instances') {
          const processCode =
            typeof args.processCode === 'string' ? args.processCode.trim() : '';
          if (!processCode) {
            throw new Error('list_approval_instances 需要 processCode');
          }
          const startTimeMs =
            typeof args.startTimeMs === 'number'
              ? args.startTimeMs
              : Date.now() - 7 * 24 * 60 * 60 * 1_000;
          const instances = await adapter.listApprovalInstances({
            processCode,
            startTimeMs,
            maxResults: typeof args.limit === 'number' ? args.limit : 10,
          });
          return JSON.stringify({ ok: true, instances });
        }
        throw new Error(`不支持的 OpenAPI 只读操作: ${action}`);
      },
    };

    const todoTool: ToolDefinition = {
      name: 'dingtalk_openapi_todo_create',
      risk: 'write',
      source: 'dingtalk_openapi',
      description: '通过原生钉钉 OpenAPI 为指定员工创建待办事项（写）。',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '待办标题' },
          description: { type: 'string', description: '待办补充描述' },
          userId: { type: 'string', description: '目标员工 ID，默认当前提问人' },
          dueTimeMs: { type: 'number', description: '截止时间戳(ms)' },
        },
        required: ['subject'],
        additionalProperties: false,
      },
      execute: async (args, ctx) => {
        const subject =
          typeof args.subject === 'string' ? args.subject.trim() : '';
        if (!subject) throw new Error('subject 不能为空');
        const userId =
          typeof args.userId === 'string' && args.userId.trim()
            ? args.userId.trim()
            : ctx.senderStaffId;
        const created = await adapter.createTodoTask({
          userId,
          subject,
          ...(typeof args.description === 'string'
            ? { description: args.description }
            : {}),
          ...(typeof args.dueTimeMs === 'number'
            ? { dueTimeMs: args.dueTimeMs }
            : {}),
        });
        return JSON.stringify({ ok: true, task: created });
      },
    };

    return [readTool, todoTool];
  }
}
