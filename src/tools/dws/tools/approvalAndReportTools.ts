import type { ToolDefinition } from '../../../types/core.js';
import type { DwsCommandRequest } from '../../../types/mcp-and-sandbox.js';
import {
  type DwsToolRuntime,
  MAX_CONTENT_CHARS,
  optionalInteger,
  optionalJsonObject,
  optionalPage,
  optionalString,
  optionalStringList,
  requireNumericId,
  requireString,
} from '../dwsToolHelpers.js';

export function createApprovalManageTool(
  runtime: DwsToolRuntime,
): ToolDefinition {
  return {
    name: 'dws_approval_manage',
    description:
      '发起/同意/拒绝钉钉审批（写）。create 需 processCode 与 formValues（表单字段对象），发起前先只读查表单 Schema；approve/reject 需 instanceId 与 taskId。须真实调用本工具，勿只输出文字确认。',
    risk: 'write',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'approve', 'reject'] },
        processCode: {
          type: 'string',
          description: '审批模板 processCode，create 时必填',
        },
        formValues: {
          type: 'object',
          description: '表单字段对象，create 时必填，如 {"事由":"测试"}',
        },
        approvers: {
          type: 'array',
          items: { type: 'string' },
          description: '审批人 userId 列表，create 时可选',
        },
        ccList: {
          type: 'array',
          items: { type: 'string' },
          description: '抄送人 userId 列表，create 时可选',
        },
        originatorUserId: {
          type: 'string',
          description: '发起人 userId，默认当前提问人',
        },
        instanceId: {
          type: 'string',
          description: '审批实例 ID，approve/reject 时必填',
        },
        taskId: {
          type: 'string',
          description:
            '审批任务数字 ID，approve/reject 时必填（先用 tasks 查询，DWS 要求正整数）',
        },
        remark: {
          type: 'string',
          description: '审批意见，approve/reject 时可选',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const action = requireString(args, 'action', '操作');

      if (action === 'create') {
        const processCode = requireString(
          args,
          'processCode',
          '审批模板 processCode',
        );
        const formValues = optionalJsonObject(
          args,
          'formValues',
          '表单字段',
        );
        if (!formValues) {
          throw new Error('action=create 时必须提供 formValues');
        }
        const approvers = optionalStringList(args, 'approvers', '审批人');
        const ccList = optionalStringList(args, 'ccList', '抄送人');
        const originatorUserId =
          optionalString(args, 'originatorUserId') ?? ctx.senderStaffId;
        const flags: DwsCommandRequest['flags'] = {
          'process-code': processCode,
          'form-values': JSON.stringify(formValues),
          'originator-user-id': originatorUserId,
          yes: true,
        };
        if (approvers) flags.approvers = approvers.join(',');
        if (ccList) flags['cc-list'] = ccList.join(',');
        return runtime.execute(
          ctx,
          'dws_approval_manage',
          {
            domain: 'approval',
            subcommand: 'create-instance',
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      if (action === 'approve' || action === 'reject') {
        const instanceId = requireString(args, 'instanceId', '审批实例 ID');
        const taskId = requireNumericId(args, 'taskId', '审批任务 ID');
        const remark = optionalString(args, 'remark');
        const flags: DwsCommandRequest['flags'] = {
          'instance-id': instanceId,
          'task-id': taskId,
          yes: true,
        };
        if (remark) flags.remark = remark;
        return runtime.execute(
          ctx,
          'dws_approval_manage',
          {
            domain: 'approval',
            subcommand: action,
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
        );
      }

      throw new Error(`action 只允许 create、approve 或 reject，收到: ${action}`);
    },
  };
}

export function createReportReadTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_report_read',
    description:
      '只读查询钉钉日志（OA 周报）：templates 列模版、template 读字段、inbox 收到的、outbox 发出的、entry 单份正文、stats 已读统计、latest 我最近提交。时间 ISO-8601；inbox 需 start/end；outbox 跨度≤20 天。提交用 dws_report_submit。',
    risk: 'read',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'templates',
            'template',
            'inbox',
            'outbox',
            'entry',
            'stats',
            'latest',
          ],
        },
        templateName: {
          type: 'string',
          description: '日志模版名称，action=template 时必填，outbox 可按它过滤',
        },
        reportId: {
          type: 'string',
          description: '日志 ID，action=entry/stats 时必填（来自 inbox/outbox）',
        },
        start: { type: 'string', description: '开始时间 ISO-8601' },
        end: { type: 'string', description: '结束时间 ISO-8601' },
        senderUserIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'inbox 按发送人过滤的 staffId 列表',
        },
        keyword: {
          type: 'string',
          description: 'action=latest 时按模版名称精确过滤',
        },
        cursor: {
          type: 'integer',
          minimum: 0,
          description: 'inbox/outbox 分页游标，首次传 0',
        },
        size: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'inbox/outbox 每页条数，最大 20',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '输出分页页码，默认 1',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const action = requireString(args, 'action', '操作');
      const templateName = optionalString(args, 'templateName');
      const reportId = optionalString(args, 'reportId');
      const start = optionalString(args, 'start');
      const end = optionalString(args, 'end');
      const keyword = optionalString(args, 'keyword');
      const senderUserIds = optionalStringList(
        args,
        'senderUserIds',
        '发送人',
      );
      const cursor = optionalInteger(args, 'cursor', '分页游标', 0, 1e9);
      const size = optionalInteger(args, 'size', '每页条数', 1, 20);
      const flags: DwsCommandRequest['flags'] = {};

      let subcommand: string;
      switch (action) {
        case 'templates':
          subcommand = 'template list';
          break;
        case 'template':
          if (!templateName) {
            throw new Error('action=template 时必须提供 templateName');
          }
          subcommand = 'template get';
          flags.name = templateName;
          break;
        case 'inbox':
          if (!start || !end) {
            throw new Error('action=inbox 时必须提供 start 与 end');
          }
          subcommand = 'inbox list';
          flags.start = start;
          flags.end = end;
          if (senderUserIds) {
            flags['sender-user-ids'] = senderUserIds.join(',');
          }
          if (cursor !== undefined) flags.cursor = cursor;
          if (size !== undefined) flags.size = size;
          break;
        case 'outbox':
          if ((start && !end) || (!start && end)) {
            throw new Error('action=outbox 的 start 与 end 必须同时提供');
          }
          subcommand = 'outbox list';
          if (start) flags.start = start;
          if (end) flags.end = end;
          if (templateName) flags['template-name'] = templateName;
          if (cursor !== undefined) flags.cursor = cursor;
          if (size !== undefined) flags.size = size;
          break;
        case 'entry':
        case 'stats':
          if (!reportId) {
            throw new Error(`action=${action} 时必须提供 reportId`);
          }
          subcommand = action === 'entry' ? 'entry get' : 'entry stats';
          flags['report-id'] = reportId;
          break;
        case 'latest':
          if ((start && !end) || (!start && end)) {
            throw new Error('action=latest 的 start 与 end 必须同时提供');
          }
          subcommand = '+report-latest';
          if (start) flags.start = start;
          if (end) flags.end = end;
          if (keyword) flags.keyword = keyword;
          break;
        default:
          throw new Error(
            `action 只允许 templates、template、inbox、outbox、entry、stats、latest，收到: ${action}`,
          );
      }

      return runtime.execute(
        ctx,
        'dws_report_read',
        {
          domain: 'report',
          subcommand,
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
      );
    },
  };
}

export function createReportSubmitTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_report_submit',
    description:
      '按钉钉日志模版提交日报/周报（写）。先用 dws_report_read 的 templates/template 取 templateId 与字段定义；contents 每项 key=模版字段名、content=正文；toUserIds 至少一个接收人否则无人可见。须真实调用本工具，勿编造提交结果。',
    risk: 'write',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        templateId: {
          type: 'string',
          description: '日志模版 ID（来自 dws_report_read templates）',
        },
        contents: {
          type: 'array',
          description:
            '字段内容数组，每项至少包含 key 与 content，可选 sort/contentType/type，例如 [{"key":"今日完成","content":"..."}]',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: '模版字段名' },
              content: { type: 'string', description: '字段正文（Markdown）' },
              sort: { type: 'string', description: '排序值，默认按数组顺序' },
              contentType: {
                type: 'string',
                description: '内容类型，默认 markdown',
              },
              type: {
                type: 'string',
                description: '字段类型，默认 1',
              },
            },
            required: ['key', 'content'],
          },
        },
        toUserIds: {
          type: 'array',
          items: { type: 'string' },
          description: '日志接收人 userId 列表，至少一个',
        },
        toChat: {
          type: 'boolean',
          description: '是否同时发送到接收人单聊，默认 false',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '输出分页页码，默认 1',
        },
      },
      required: ['templateId', 'contents', 'toUserIds'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const templateId = requireString(args, 'templateId', '模版 ID');
      const toUserIds = optionalStringList(args, 'toUserIds', '接收人');
      if (!toUserIds || toUserIds.length === 0) {
        throw new Error('toUserIds 至少需要一个接收人 userId');
      }
      const rawContents = args.contents;
      if (!Array.isArray(rawContents) || rawContents.length === 0) {
        throw new Error('contents 必须是非空数组');
      }
      const contents = rawContents.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error(`contents[${index}] 必须是对象`);
        }
        const record = item as Record<string, unknown>;
        const key = typeof record.key === 'string' ? record.key.trim() : '';
        const content =
          typeof record.content === 'string' ? record.content : '';
        if (!key || !content.trim()) {
          throw new Error(`contents[${index}] 必须包含非空的 key 与 content`);
        }
        const sort =
          record.sort === undefined ? String(index) : String(record.sort);
        const contentType =
          typeof record.contentType === 'string' &&
          record.contentType.trim() !== ''
            ? record.contentType.trim()
            : 'markdown';
        const type = record.type === undefined ? '1' : String(record.type);
        return { key, sort, content, contentType, type };
      });
      const payload = JSON.stringify(contents);
      if (payload.length > MAX_CONTENT_CHARS * 4) {
        throw new Error('日志内容过长，请精简后再提交');
      }
      const flags: DwsCommandRequest['flags'] = {
        'template-id': templateId,
        'to-user-ids': toUserIds.join(','),
        yes: true,
      };
      if (args.toChat === true) flags['to-chat'] = true;

      return runtime.executeWithFile(
        ctx,
        'dws_report_submit',
        {
          domain: 'report',
          subcommand: 'entry submit',
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
        true,
        'contents-file',
        payload,
        'json',
      );
    },
  };
}
