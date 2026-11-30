import type { ToolDefinition } from '../../../types/core.js';
import type { DwsCommandRequest } from '../../../types/mcp-and-sandbox.js';
import {
  type DwsToolRuntime,
  optionalInteger,
  optionalJsonFlag,
  optionalPage,
  optionalString,
  optionalStringList,
  requireString,
} from '../dwsToolHelpers.js';

export function createAitableTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_aitable',
    description:
      '只读查询钉钉 AI 表格（多维表）：base_list/base_search 找 Base，base_get 表目录，table_get 字段与视图，field_get 字段配置，record_query 查记录（filters/sort/keyword/recordIds），record_stats 标量统计（COUNT/SUM/AVG），record_group_stats 分组/DISTINCT。数值过滤值须 JSON 数字，单选/多选用选项名。写记录用企业 MCP 或 DWS 写工具。',
    risk: 'read',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'base_list',
            'base_search',
            'base_get',
            'table_get',
            'field_get',
            'record_query',
            'record_stats',
            'record_group_stats',
          ],
        },
        baseId: {
          type: 'string',
          description: 'Base ID（base_list/base_search 返回）',
        },
        tableId: {
          type: 'string',
          description: '数据表 ID（base_get/table_get 返回）',
        },
        tableIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'table_get 指定表 ID 列表，最多 10 个；省略返回全部表',
        },
        fieldIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'field_get 或 record_query 要返回的字段 ID，最多 100 个',
        },
        recordIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'record_query 按记录 ID 精准取数，最多 100 个',
        },
        query: {
          type: 'string',
          description: 'base_search 的关键词，或 record_query 的全文关键词',
        },
        cursor: { type: 'string', description: '分页游标，首次不传' },
        limit: {
          type: 'integer',
          minimum: 1,
          description: '返回条数：base_list 最大 10，record_query 最大 100，group_stats 最大 1000',
        },
        filters: {
          type: 'object',
          description:
            '结构化过滤 JSON，例如 {"operator":"and","operands":[{"operator":"eq","operands":["fldX","值"]}]}',
        },
        sort: {
          type: 'array',
          description:
            '排序 JSON 数组，例如 [{"fieldId":"fldX","direction":"desc"}]',
        },
        stats: {
          type: 'array',
          description:
            '统计项数组。record_stats 用大写 statsType（如 {"fieldId":"fldAmount","statsType":"SUM"}）；record_group_stats 用小写（如 sum、distinct）',
        },
        group: {
          type: 'array',
          description:
            '分组字段数组，用于 record_group_stats，例如 [{"fieldId":"fldCategory","direction":"ASC","arraySplitMode":true}]',
        },
        keyword: {
          type: 'string',
          description: 'record_stats 的全文关键词',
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
      const baseId = optionalString(args, 'baseId');
      const tableId = optionalString(args, 'tableId');
      const query = optionalString(args, 'query');
      const cursor = optionalString(args, 'cursor');
      const keyword = optionalString(args, 'keyword');
      const tableIds = optionalStringList(args, 'tableIds', '数据表 ID');
      const fieldIds = optionalStringList(args, 'fieldIds', '字段 ID');
      const recordIds = optionalStringList(args, 'recordIds', '记录 ID');
      const filters = optionalJsonFlag(args, 'filters', '过滤条件', 'object');
      const sort = optionalJsonFlag(args, 'sort', '排序条件', 'array');
      const stats = optionalJsonFlag(args, 'stats', '统计项', 'array');
      const group = optionalJsonFlag(args, 'group', '分组字段', 'array');
      const limit = optionalInteger(args, 'limit', '返回条数', 1, 1_000);

      for (const [name, value] of [
        ['tableIds', tableIds],
        ['fieldIds', fieldIds],
        ['recordIds', recordIds],
      ] as const) {
        if (value && value.length > 100) {
          throw new Error(`参数 ${name} 最多 100 项`);
        }
      }

      const flags: DwsCommandRequest['flags'] = {};
      const requireBase = () => {
        if (!baseId) throw new Error(`action=${action} 必须提供 baseId`);
        flags['base-id'] = baseId;
      };
      const requireTable = () => {
        if (!tableId) throw new Error(`action=${action} 必须提供 tableId`);
        flags['table-id'] = tableId;
      };

      let subcommand: string;
      switch (action) {
        case 'base_list':
          if (limit !== undefined && limit > 10) {
            throw new Error('base_list 的 limit 最大为 10');
          }
          subcommand = 'base list';
          if (limit !== undefined) flags.limit = limit;
          if (cursor) flags.cursor = cursor;
          break;
        case 'base_search':
          if (!query) {
            throw new Error('action=base_search 必须提供 query');
          }
          subcommand = 'base search';
          flags.query = query;
          if (cursor) flags.cursor = cursor;
          break;
        case 'base_get':
          requireBase();
          subcommand = 'base get';
          break;
        case 'table_get':
          requireBase();
          if (tableIds) {
            if (tableIds.length > 10) {
              throw new Error('table_get 的 tableIds 最多 10 个');
            }
            flags['table-ids'] = tableIds.join(',');
          }
          subcommand = 'table get';
          break;
        case 'field_get':
          requireBase();
          requireTable();
          if (fieldIds) flags['field-ids'] = fieldIds.join(',');
          subcommand = 'field get';
          break;
        case 'record_query': {
          requireBase();
          requireTable();
          if (limit !== undefined && limit > 100) {
            throw new Error('record_query 的 limit 最大为 100');
          }
          if (query) flags.query = query;
          if (fieldIds) flags['field-ids'] = fieldIds.join(',');
          if (recordIds) flags['record-ids'] = recordIds.join(',');
          if (filters) flags.filters = filters;
          if (sort) flags.sort = sort;
          if (limit !== undefined) flags.limit = limit;
          if (cursor) flags.cursor = cursor;
          subcommand = 'record query';
          break;
        }
        case 'record_stats':
          requireBase();
          requireTable();
          if (!stats) throw new Error('action=record_stats 必须提供 stats');
          flags.stats = stats;
          if (filters) flags.filters = filters;
          if (keyword) flags.keyword = keyword;
          if (sort) flags.sort = sort;
          if (limit !== undefined) flags.limit = limit;
          subcommand = 'record stats';
          break;
        case 'record_group_stats':
          requireBase();
          requireTable();
          if (!stats) {
            throw new Error('action=record_group_stats 必须提供 stats');
          }
          if (limit !== undefined && limit > 1_000) {
            throw new Error('record_group_stats 的 limit 最大为 1000');
          }
          flags.stats = stats;
          if (group) flags.group = group;
          if (filters) flags.filters = filters;
          if (sort) flags.sort = sort;
          if (limit !== undefined) flags.limit = limit;
          subcommand = 'record group-stats';
          break;
        default:
          throw new Error(
            `action 只允许 base_list、base_search、base_get、table_get、field_get、record_query、record_stats、record_group_stats，收到: ${action}`,
          );
      }

      return runtime.execute(
        ctx,
        'dws_aitable',
        {
          domain: 'aitable',
          subcommand,
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
      );
    },
  };
}

export function createMinutesTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_minutes',
    description:
      '只读查询钉钉 AI 听记（妙记）：list 按 mine/shared/all 列出，latest 我最新一条，search 标题/时间搜索，info 基础信息，summary AI 摘要，transcript 完整转写，keywords 关键词，todos 待办，action_items 行动项。先 list/latest/search 拿 taskUuid 再读详情；转写长会分页。',
    risk: 'read',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'latest',
            'search',
            'info',
            'summary',
            'transcript',
            'keywords',
            'todos',
            'action_items',
          ],
        },
        scope: {
          type: 'string',
          enum: ['mine', 'shared', 'all'],
          description: 'list/search 的范围，默认 list=mine、search=all',
        },
        id: {
          type: 'string',
          description:
            '听记 taskUuid；除 list/latest/search 外必填，action_items 可省略表示最新一条',
        },
        query: {
          type: 'string',
          description: 'search 的标题关键词；search 至少提供 query/start/end 之一',
        },
        keyword: {
          type: 'string',
          description: 'latest 的关键词过滤',
        },
        start: { type: 'string', description: '开始时间 ISO-8601' },
        end: { type: 'string', description: '结束时间 ISO-8601' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '每页条数，默认 10',
        },
        cursor: { type: 'string', description: '分页 token，首页不传' },
        direction: {
          type: 'string',
          enum: ['0', '1'],
          description: 'transcript 排序：0 正序（默认），1 倒序',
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
      const scopeValue = optionalString(args, 'scope');
      const scope =
        scopeValue === 'mine' || scopeValue === 'shared' || scopeValue === 'all'
          ? scopeValue
          : undefined;
      if (scopeValue && !scope) {
        throw new Error('scope 只允许 mine、shared 或 all');
      }
      const id = optionalString(args, 'id');
      const query = optionalString(args, 'query');
      const keyword = optionalString(args, 'keyword');
      const start = optionalString(args, 'start');
      const end = optionalString(args, 'end');
      const cursor = optionalString(args, 'cursor');
      const direction = optionalString(args, 'direction');
      if (direction && direction !== '0' && direction !== '1') {
        throw new Error('direction 只允许 0 或 1');
      }
      const limit = optionalInteger(args, 'limit', '每页条数', 1, 100);
      const flags: DwsCommandRequest['flags'] = {};

      const requireId = () => {
        if (!id) {
          throw new Error(
            `action=${action} 必须提供 id（先用 list/latest/search 查询 taskUuid）`,
          );
        }
      };

      let subcommand: string;
      switch (action) {
        case 'list':
          subcommand = `list ${scope ?? 'mine'}`;
          if (query) flags.query = query;
          if (start) flags.start = start;
          if (end) flags.end = end;
          if (limit !== undefined) flags.limit = limit;
          if (cursor) flags.cursor = cursor;
          break;
        case 'latest':
          subcommand = '+latest';
          if (keyword) flags.keyword = keyword;
          break;
        case 'search':
          if (!query && !start && !end) {
            throw new Error(
              'action=search 至少提供 query、start、end 之一',
            );
          }
          subcommand = '+search';
          flags.scope = scope ?? 'all';
          if (query) flags.query = query;
          if (start) flags.start = start;
          if (end) flags.end = end;
          if (limit !== undefined) flags.limit = limit;
          if (cursor) flags.cursor = cursor;
          break;
        case 'info':
        case 'summary':
        case 'transcript':
        case 'keywords':
        case 'todos':
          requireId();
          subcommand =
            action === 'transcript' ? 'get transcription' : `get ${action}`;
          flags.id = id!;
          if (action === 'transcript' && direction) {
            flags.direction = direction;
          }
          break;
        case 'action_items':
          subcommand = '+action-items';
          if (id) flags.id = id;
          break;
        default:
          throw new Error(
            `action 只允许 list、latest、search、info、summary、transcript、keywords、todos、action_items，收到: ${action}`,
          );
      }

      return runtime.execute(
        ctx,
        'dws_minutes',
        {
          domain: 'minutes',
          subcommand,
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
      );
    },
  };
}
