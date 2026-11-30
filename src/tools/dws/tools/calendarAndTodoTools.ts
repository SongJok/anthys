import type { ToolDefinition } from '../../../types/core.js';
import type { DwsCommandRequest } from '../../../types/mcp-and-sandbox.js';
import {
  type DwsToolRuntime,
  optionalPage,
  optionalString,
  optionalStringList,
  requireString,
} from '../dwsToolHelpers.js';

export function createCalendarManageTool(
  runtime: DwsToolRuntime,
): ToolDefinition {
  return {
    name: 'dws_calendar_manage',
    description:
      '创建/修改钉钉日程（写）。create 需 title、start、end；update 需 eventId 及至少一个修改字段。时间 ISO-8601（如 2026-03-10T14:00:00+08:00）。须真实调用本工具，勿只输出文字确认或编造结果。',
    risk: 'write',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update'] },
        eventId: {
          type: 'string',
          description: '日程 ID，action=update 时必填（可先用只读工具查询）',
        },
        title: { type: 'string', description: '日程标题' },
        start: { type: 'string', description: '开始时间 ISO-8601' },
        end: { type: 'string', description: '结束时间 ISO-8601' },
        description: { type: 'string', description: '日程描述' },
        location: { type: 'string', description: '地点备注' },
        timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai' },
        attendees: {
          type: 'array',
          items: { type: 'string' },
          description: '参会人 userId 列表',
        },
        remindMinutes: {
          type: 'string',
          description: '开始前提醒分钟数，逗号分隔，如 5,15',
        },
        calendarId: {
          type: 'string',
          description: '日历 ID，默认主日历',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const action = requireString(args, 'action', '操作');
      if (action !== 'create' && action !== 'update') {
        throw new Error(`action 只允许 create 或 update，收到: ${action}`);
      }
      const eventId = optionalString(args, 'eventId');
      const title = optionalString(args, 'title');
      const start = optionalString(args, 'start');
      const end = optionalString(args, 'end');
      const description = optionalString(args, 'description');
      const location = optionalString(args, 'location');
      const timezone = optionalString(args, 'timezone');
      const attendees = optionalStringList(args, 'attendees', '参会人');
      const remindMinutes = optionalString(args, 'remindMinutes');
      const calendarId = optionalString(args, 'calendarId');

      if (action === 'create') {
        if (!title || !start || !end) {
          throw new Error('action=create 时必须提供 title、start、end');
        }
      } else {
        if (!eventId) {
          throw new Error('action=update 时必须提供 eventId');
        }
        if (
          !title &&
          !start &&
          !end &&
          !description &&
          !location &&
          !timezone &&
          !attendees &&
          !remindMinutes
        ) {
          throw new Error('action=update 时至少提供一个要修改的字段');
        }
      }

      const flags: DwsCommandRequest['flags'] = { yes: true };
      if (eventId) flags.id = eventId;
      if (title) flags.title = title;
      if (start) flags.start = start;
      if (end) flags.end = end;
      if (description) flags.desc = description;
      if (location) flags.location = location;
      if (timezone) flags.timezone = timezone;
      if (attendees) flags.attendees = attendees.join(',');
      if (remindMinutes) flags['remind-minutes'] = remindMinutes;
      if (calendarId) flags['calendar-id'] = calendarId;

      return runtime.execute(
        ctx,
        'dws_calendar_manage',
        {
          domain: 'calendar',
          subcommand: `event ${action}`,
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
        true,
      );
    },
  };
}

export function createCalendarCancelTool(
  runtime: DwsToolRuntime,
): ToolDefinition {
  return {
    name: 'dws_calendar_cancel',
    description:
      '取消（删除）钉钉日程（高危写）。需 eventId，可先只读确认存在。须真实调用本工具，系统登记待确认并提示用户 /confirm；勿只输出文字确认或声称已取消。',
    risk: 'destructive',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        eventId: { type: 'string', description: '要取消的日程 ID' },
        calendarId: {
          type: 'string',
          description: '日历 ID，默认主日历',
        },
      },
      required: ['eventId'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const eventId = requireString(args, 'eventId', '日程 ID');
      const calendarId = optionalString(args, 'calendarId');
      const flags: DwsCommandRequest['flags'] = {
        id: eventId,
        yes: true,
      };
      if (calendarId) flags['calendar-id'] = calendarId;
      return runtime.execute(
        ctx,
        'dws_calendar_cancel',
        {
          domain: 'calendar',
          subcommand: 'event delete',
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
        true,
      );
    },
  };
}

export function createTodoManageTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_todo_manage',
    description:
      '创建/修改/完成钉钉待办（写）。create 需 title（executors 省略默认提问人）；update 需 taskId；complete 需 taskId（status 默认 true）。须真实调用本工具，勿只输出文字确认或编造待办 ID。',
    risk: 'write',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'complete'] },
        taskId: {
          type: 'string',
          description: '待办任务 ID，update/complete 时必填',
        },
        title: { type: 'string', description: '待办标题' },
        executors: {
          type: 'array',
          items: { type: 'string' },
          description: '执行人 userId 列表，create 时省略则默认当前提问人',
        },
        due: {
          type: 'string',
          description: '截止时间 ISO-8601，如 2026-03-10T18:00:00+08:00',
        },
        priority: {
          type: 'string',
          description: '优先级：10低 / 20普通 / 30较高 / 40紧急',
        },
        status: {
          type: 'boolean',
          description: 'complete 时的完成状态，默认 true',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const action = requireString(args, 'action', '操作');
      const taskId = optionalString(args, 'taskId');
      const title = optionalString(args, 'title');
      const executors = optionalStringList(args, 'executors', '执行人');
      const due = optionalString(args, 'due');
      const priority = optionalString(args, 'priority');
      const status =
        typeof args.status === 'boolean' ? args.status : undefined;

      if (action === 'create') {
        if (!title) throw new Error('action=create 时必须提供 title');
        const flags: DwsCommandRequest['flags'] = {
          title,
          executors: (executors ?? [ctx.senderStaffId]).join(','),
          yes: true,
        };
        if (due) flags.due = due;
        if (priority) flags.priority = priority;
        return runtime.execute(
          ctx,
          'dws_todo_manage',
          {
            domain: 'todo',
            subcommand: 'task create',
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      if (action === 'update') {
        if (!taskId) throw new Error('action=update 时必须提供 taskId');
        if (!title && !due && !priority) {
          throw new Error('action=update 时至少提供 title、due、priority 之一');
        }
        const flags: DwsCommandRequest['flags'] = {
          'task-id': taskId,
          yes: true,
        };
        if (title) flags.title = title;
        if (due) flags.due = due;
        if (priority) flags.priority = priority;
        return runtime.execute(
          ctx,
          'dws_todo_manage',
          {
            domain: 'todo',
            subcommand: 'task update',
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      if (action === 'complete') {
        if (!taskId) throw new Error('action=complete 时必须提供 taskId');
        return runtime.execute(
          ctx,
          'dws_todo_manage',
          {
            domain: 'todo',
            subcommand: 'task done',
            flags: {
              'task-id': taskId,
              status: String(status ?? true),
              yes: true,
            },
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      throw new Error(`action 只允许 create、update 或 complete，收到: ${action}`);
    },
  };
}
