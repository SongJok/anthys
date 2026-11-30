import type {
  ExecutionContext,
  IToolProvider,
  ToolDefinition,
} from '../../types/core.js';
import type {
  HybridRerankRetriever,
  KnowledgeConnector,
} from '../../knowledge/KnowledgeConnector.js';

export interface EnterpriseKnowledgeToolProviderOptions {
  retriever: HybridRerankRetriever;
  connectors?: KnowledgeConnector[];
  resolvePrincipal?: (
    ctx: ExecutionContext,
  ) => Promise<{ deptIds?: string[]; isAdmin?: boolean }>;
}

/**
 * ACL 感知的企业统一知识检索工具提供方：
 * 自动按提问人 `senderStaffId` 与所属部门执行 ACL 隔离后再做混合召回与精排。
 */
export class EnterpriseKnowledgeToolProvider implements IToolProvider {
  public readonly providerName = 'enterprise_knowledge';
  private initialized = false;

  constructor(
    private readonly options: EnterpriseKnowledgeToolProviderOptions,
  ) {}

  public async syncAll(): Promise<number> {
    if (!this.options.connectors?.length) return this.options.retriever.chunkCount();
    const docs = [];
    for (const connector of this.options.connectors) {
      const fetched = await connector.fetchDocuments();
      docs.push(...fetched);
    }
    return this.options.retriever.indexDocuments(docs);
  }

  public async getTools(_ctx: ExecutionContext): Promise<ToolDefinition[]> {
    return [
      {
        name: 'enterprise_knowledge_search',
        risk: 'read',
        source: 'enterprise_knowledge',
        description:
          '在受企业权限（ACL）隔离的知识库/Confluence/Wiki 中检索文档并精排，自动过滤无权访问内容。',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词或问题' },
            topK: {
              type: 'integer',
              minimum: 1,
              maximum: 10,
              description: '返回最相关段落数量，默认 5',
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query) throw new Error('query 不能为空');

          if (!this.initialized && this.options.connectors?.length) {
            await this.syncAll();
            this.initialized = true;
          }

          const extra = this.options.resolvePrincipal
            ? await this.options.resolvePrincipal(ctx)
            : {};
          const hits = await this.options.retriever.search({
            query,
            principal: {
              staffId: ctx.senderStaffId,
              ...extra,
            },
            topK: typeof args.topK === 'number' ? args.topK : 5,
          });
          return JSON.stringify({
            ok: true,
            count: hits.length,
            hits,
          });
        },
      },
    ];
  }
}
