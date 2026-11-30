import type { ToolDefinition } from '../../../types/core.js';
import type { DwsCommandRequest } from '../../../types/mcp-and-sandbox.js';
import {
  deptsFlag,
  type DwsToolRuntime,
  ORG_ACTIONS,
  ORG_READ_ACTIONS,
  ORG_RESOURCES,
  type OrgAction,
  type OrgResource,
  optionalNumberList,
  optionalPage,
  optionalString,
  requireString,
} from '../dwsToolHelpers.js';

export function createOrgReadTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_org_and_schedule',
    description:
      '只读查询钉钉组织办公信息：contact 通讯录、calendar 日程、todo 待办、approval 审批。写操作用对应写工具。',
    risk: 'read',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        resource: {
          type: 'string',
          enum: [...ORG_RESOURCES],
          description: 'contact 通讯录 / calendar 日程 / todo 待办 / approval 审批',
        },
        action: {
          type: 'string',
          enum: [...ORG_ACTIONS],
          description:
            '查询操作，取值见 enum，按 resource 适用不同子集（contact=search/get/list/self，calendar=list/today/search/freebusy，todo=list/search/get/today，approval=list-pending/list-submitted/detail/records/tasks/list-forms/search-forms/form-schema）',
        },
        query: { type: 'string', description: '搜索关键词，如姓名、待办标题、审批标题' },
        userId: { type: 'string', description: '目标员工 userId（查日程或待办时使用）' },
        date: { type: 'string', description: '日期，格式 YYYY-MM-DD（查日程时使用）' },
        instanceId: {
          type: 'string',
          description: '审批实例 ID（approval 的 detail/records/tasks 使用）',
        },
        taskId: {
          type: 'string',
          description: '待办任务 ID（todo 的 get 使用）',
        },
        processCode: {
          type: 'string',
          description: '审批模板 processCode（approval 的 form-schema 使用）',
        },
        start: {
          type: 'string',
          description:
            '开始时间 ISO-8601（approval 的 list-pending 使用，必填）',
        },
        end: {
          type: 'string',
          description:
            '结束时间 ISO-8601（approval 的 list-pending 使用，必填）',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '输出分页页码，默认 1；hasMore=true 时可翻页',
        },
      },
      required: ['resource', 'action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const resource = requireString(
        args,
        'resource',
        '资源类型',
      ) as OrgResource;
      if (!ORG_RESOURCES.includes(resource)) {
        throw new Error(
          `不支持的资源类型: ${resource}（允许: ${ORG_RESOURCES.join(', ')}）`,
        );
      }
      const action = requireString(args, 'action', '操作') as OrgAction;
      const allowed = ORG_READ_ACTIONS[resource];
      if (!allowed.includes(action)) {
        throw new Error(
          `资源 ${resource} 不支持只读操作 ${action}（允许: ${allowed.join(', ')}）`,
        );
      }

      const flags: DwsCommandRequest['flags'] = {};
      const query = optionalString(args, 'query');
      const userId = optionalString(args, 'userId');
      const date = optionalString(args, 'date');
      const taskId = optionalString(args, 'taskId');
      const instanceId = optionalString(args, 'instanceId');
      const processCode = optionalString(args, 'processCode');
      const start = optionalString(args, 'start');
      const end = optionalString(args, 'end');

      let subcommand = action as string;
      if (resource === 'calendar') {
        // CLI v1 的真实入口：event list / +today / +search-event / busy search
        if (action === 'today') {
          subcommand = '+today';
        } else if (action === 'list') {
          subcommand = 'event list';
          if (date) {
            flags.start = `${date}T00:00:00+08:00`;
            flags.end = `${date}T23:59:59+08:00`;
          }
          if (start) flags.start = start;
          if (end) flags.end = end;
        } else if (action === 'search') {
          if (!query) throw new Error('calendar 的 search 必须提供 query');
          subcommand = '+search-event';
          flags.query = query;
          if (start) flags.start = start;
          if (end) flags.end = end;
        } else if (action === 'freebusy') {
          if (!userId) throw new Error('calendar 的 freebusy 必须提供 userId');
          if (!start || !end) {
            throw new Error('calendar 的 freebusy 必须提供 start 与 end');
          }
          subcommand = 'busy search';
          flags.users = userId;
          flags.start = start;
          flags.end = end;
        }
      } else if (resource === 'todo') {
        // CLI v1 的真实入口：task list / task get / +due-today / +search
        if (action === 'today') {
          subcommand = '+due-today';
        } else if (action === 'list') {
          subcommand = 'task list';
          flags.status = 'false';
          flags['role-types'] = 'executor';
        } else if (action === 'search') {
          if (!query) throw new Error('todo 的 search 必须提供 query');
          subcommand = '+search';
          flags.query = query;
        } else if (action === 'get') {
          if (!taskId) throw new Error('todo 的 get 必须提供 taskId');
          subcommand = 'task get';
          flags['task-id'] = taskId;
        }
      } else {
        if (query) flags.query = query;
        if (userId) flags.user = userId;
        if (date) flags.date = date;
        if (instanceId) flags['instance-id'] = instanceId;
        if (processCode) flags['process-code'] = processCode;
        if (start) flags.start = start;
        if (end) flags.end = end;
      }

      if (resource === 'approval') {
        if (action === 'list-pending' && (!start || !end)) {
          throw new Error('approval 的 list-pending 必须提供 start 与 end');
        }
        if (
          ['detail', 'records', 'tasks'].includes(action) &&
          !instanceId
        ) {
          throw new Error(`approval 的 ${action} 必须提供 instanceId`);
        }
        if (action === 'form-schema' && !processCode) {
          throw new Error('approval 的 form-schema 必须提供 processCode');
        }
        if (action === 'search-forms' && !query) {
          throw new Error('approval 的 search-forms 必须提供 query');
        }
      }

      return runtime.execute(
        ctx,
        'dws_org_and_schedule',
        {
          domain: resource,
          subcommand,
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
      );
    },
  };
}

export function createContactManageTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_contact_manage',
    description:
      '邀请员工入职或修改员工组织信息（写）。invite 需 orgUserName、orgUserMobile；update 需 userId 及至少一个修改项。部门用 deptIds 数字数组。须真实调用本工具，勿只输出文字确认。',
    risk: 'write',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['invite', 'update'] },
        userId: { type: 'string', description: '员工 userId，update 时必填' },
        orgUserName: {
          type: 'string',
          description: '员工在企业内的姓名',
        },
        orgUserMobile: {
          type: 'string',
          description: '员工手机号，invite 时必填',
        },
        deptIds: {
          type: 'array',
          items: { type: 'integer' },
          description: '所属部门 ID 列表',
        },
        masterUserId: {
          type: 'string',
          description: '直属主管 userId，update 时可选',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const action = requireString(args, 'action', '操作');
      const userId = optionalString(args, 'userId');
      const orgUserName = optionalString(args, 'orgUserName');
      const orgUserMobile = optionalString(args, 'orgUserMobile');
      const deptIds = optionalNumberList(args, 'deptIds', '部门 ID');
      const masterUserId = optionalString(args, 'masterUserId');
      const depts = deptsFlag(deptIds);

      if (action === 'invite') {
        if (!orgUserName || !orgUserMobile) {
          throw new Error(
            'action=invite 时必须提供 orgUserName 与 orgUserMobile',
          );
        }
        const flags: DwsCommandRequest['flags'] = {
          'org-user-name': orgUserName,
          'org-user-mobile': orgUserMobile,
          yes: true,
        };
        if (depts) flags.depts = depts;
        return runtime.execute(
          ctx,
          'dws_contact_manage',
          {
            domain: 'contact',
            subcommand: 'user invite',
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      if (action === 'update') {
        if (!userId) throw new Error('action=update 时必须提供 userId');
        if (!orgUserName && !depts && !masterUserId) {
          throw new Error(
            'action=update 时至少提供 orgUserName、deptIds、masterUserId 之一',
          );
        }
        const flags: DwsCommandRequest['flags'] = {
          'user-id': userId,
          yes: true,
        };
        if (orgUserName) flags['org-user-name'] = orgUserName;
        if (depts) flags.depts = depts;
        if (masterUserId) flags['master-user-id'] = masterUserId;
        return runtime.execute(
          ctx,
          'dws_contact_manage',
          {
            domain: 'contact',
            subcommand: 'user update',
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      throw new Error(`action 只允许 invite 或 update，收到: ${action}`);
    },
  };
}
