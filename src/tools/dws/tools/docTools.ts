import type { ToolDefinition } from '../../../types/core.js';
import type { DwsCommandRequest } from '../../../types/mcp-and-sandbox.js';
import {
  DOC_ACTIONS,
  DOC_TARGETS,
  type DocAction,
  type DocTarget,
  type DwsToolRuntime,
  MAX_CONTENT_CHARS,
  optionalPage,
  optionalString,
  requireString,
} from '../dwsToolHelpers.js';

export function createDocReadTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_doc_search_and_read',
    risk: 'read',
    source: 'dws',
    description:
      '检索/读取钉钉文档与知识库（仅本人有权内容）。search 关键词搜索，read/get 按 documentId 读正文（page 翻页），list 列最近文档。查不到可能只是无权访问，勿断言企业内不存在。',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: [...DOC_TARGETS],
          description: 'doc=普通文档，wiki=知识库',
        },
        action: {
          type: 'string',
          enum: [...DOC_ACTIONS],
          description: 'search 搜索 / read 读取 / get 获取 / list 列出',
        },
        query: { type: 'string', description: '搜索关键词，action=search 时必填' },
        documentId: {
          type: 'string',
          description: '文档 ID，action=read/get 时必填',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: '输出分页页码，默认 1；hasMore=true 时可翻页',
        },
      },
      required: ['target', 'action'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const target = requireString(args, 'target', '文档类型') as DocTarget;
      if (!DOC_TARGETS.includes(target)) {
        throw new Error(
          `不支持的文档类型: ${target}（允许: ${DOC_TARGETS.join(', ')}）`,
        );
      }
      const action = requireString(args, 'action', '操作') as DocAction;
      if (!DOC_ACTIONS.includes(action)) {
        throw new Error(
          `不支持的文档操作: ${action}（允许: ${DOC_ACTIONS.join(', ')}）`,
        );
      }
      const query = optionalString(args, 'query');
      const documentId = optionalString(args, 'documentId');
      if (action === 'search' && !query) {
        throw new Error('action=search 时必须提供 query');
      }
      if ((action === 'read' || action === 'get') && !documentId) {
        throw new Error(`action=${action} 时必须提供 documentId`);
      }

      const flags: DwsCommandRequest['flags'] = {};
      if (query) flags.query = query;
      if (documentId) flags.id = documentId;

      return runtime.execute(
        ctx,
        'dws_doc_search_and_read',
        {
          domain: target,
          subcommand: action,
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
      );
    },
  };
}

export function createDocManageTool(runtime: DwsToolRuntime): ToolDefinition {
  return {
    name: 'dws_doc_manage',
    description:
      '创建钉钉在线文档或追加/覆盖 Markdown（写）。create 需 name、content，可选 folder/workspace；append 需 documentId、content（末尾追加）；overwrite 清空原文，须 confirmOverwrite=true 且建议先备份正文，仍需用户 /confirm。长内容自动转临时文件。须真实调用本工具，勿编造文档链接。',
    risk: 'write',
    source: 'dws',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'append', 'overwrite'],
          description: 'create 新建 / append 末尾追加 / overwrite 整篇覆盖（危险）',
        },
        name: { type: 'string', description: '文档标题，create 时必填' },
        documentId: {
          type: 'string',
          description: '文档 ID 或 URL，append/overwrite 时必填',
        },
        content: {
          type: 'string',
          description: 'Markdown 正文，最多 30000 字符',
        },
        folder: {
          type: 'string',
          description: '目标文件夹 nodeId，create 时可选',
        },
        workspace: {
          type: 'string',
          description: '目标知识库 ID，create 时可选',
        },
        confirmOverwrite: {
          type: 'boolean',
          description: 'overwrite 时必须显式传 true，表示确认清空原内容',
        },
      },
      required: ['action', 'content'],
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const action = requireString(args, 'action', '操作');
      const content = requireString(args, 'content', '文档内容');
      if (content.length > MAX_CONTENT_CHARS) {
        throw new Error(
          `文档内容过长（${content.length} 字符），请控制在 ${MAX_CONTENT_CHARS} 字符以内，可分段追加`,
        );
      }
      const name = optionalString(args, 'name');
      const documentId = optionalString(args, 'documentId');
      const folder = optionalString(args, 'folder');
      const workspace = optionalString(args, 'workspace');

      if (action === 'create') {
        if (!name) throw new Error('action=create 时必须提供 name');
        const flags: DwsCommandRequest['flags'] = {
          name,
          'content-format': 'markdown',
        };
        if (folder) flags.folder = folder;
        if (workspace) flags.workspace = workspace;
        return runtime.executeWithFile(
          ctx,
          'dws_doc_manage',
          {
            domain: 'doc',
            subcommand: 'create',
            flags,
            operatorStaffId: ctx.senderStaffId,
          },
          optionalPage(args),
          true,
          'content-file',
          content,
          'md',
        );
      }

      if (action !== 'append' && action !== 'overwrite') {
        throw new Error(
          `action 只允许 create、append 或 overwrite，收到: ${action}`,
        );
      }
      if (!documentId) {
        throw new Error(`action=${action} 时必须提供 documentId`);
      }
      const flags: DwsCommandRequest['flags'] = {
        node: documentId,
        mode: action,
        'content-format': 'markdown',
      };
      if (action === 'overwrite') {
        if (args.confirmOverwrite !== true) {
          throw new Error(
            'overwrite 会清空原文档，必须显式传 confirmOverwrite=true；如需保留原文请改用 append',
          );
        }
        flags.yes = true;
      }
      return runtime.executeWithFile(
        ctx,
        'dws_doc_manage',
        {
          domain: 'doc',
          subcommand: 'update',
          flags,
          operatorStaffId: ctx.senderStaffId,
        },
        optionalPage(args),
        true,
        'content-file',
        content,
        'md',
      );
    },
  };
}
