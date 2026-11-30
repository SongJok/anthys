import { describe, expect, it, vi } from 'vitest';
import { ConfluenceConnector } from './ConfluenceConnector.js';
import { DingTalkWikiConnector } from './DingTalkWikiConnector.js';
import {
  canAccessDocument,
  HybridRerankRetriever,
  ParentChildChunker,
  parseKnowledgeConnectorsConfig,
} from './KnowledgeConnector.js';
import { EnterpriseKnowledgeToolProvider } from '../tools/knowledge/EnterpriseKnowledgeToolProvider.js';
import type { ExecutionContext } from '../types/core.js';

const baseCtx: ExecutionContext = {
  conversationId: 'c1',
  messageId: 'm1',
  conversationType: '1',
  senderStaffId: 'staff-eng',
  senderNick: '工程师',
  deadlineAt: Date.now() + 30_000,
  now: Date.now,
};

describe('ACL-aware RAG Knowledge Connectors & HybridRerankRetriever', () => {
  it('enforces public, department, and user-level ACL isolation', () => {
    expect(
      canAccessDocument({ visibility: 'public' }, { staffId: 'any' }),
    ).toBe(true);
    expect(
      canAccessDocument(
        { visibility: 'department', allowedDeptIds: ['dept-sec'] },
        { staffId: 'u1', deptIds: ['dept-hr'] },
      ),
    ).toBe(false);
    expect(
      canAccessDocument(
        { visibility: 'department', allowedDeptIds: ['dept-sec'] },
        { staffId: 'u1', deptIds: ['dept-sec'] },
      ),
    ).toBe(true);
    expect(
      canAccessDocument(
        { visibility: 'users', allowedStaffIds: ['vip-1'] },
        { staffId: 'u1' },
      ),
    ).toBe(false);
    expect(
      canAccessDocument(
        { visibility: 'users', allowedStaffIds: ['vip-1'] },
        { staffId: 'vip-1' },
      ),
    ).toBe(true);
  });

  it('chunks parent-child paragraphs, fuses lexical + vector scores, and respects ACL in search', async () => {
    const retriever = new HybridRerankRetriever(
      {},
      new ParentChildChunker({ parentMaxChars: 500, childMaxChars: 120 }),
    );
    retriever.indexDocuments([
      {
        id: 'doc-public',
        source: 'wiki',
        title: '发布流程手册',
        content: '系统发版前必须执行数据库迁移脚本 pnpm run db:migrate 并完成灰度健康检查。',
        acl: { visibility: 'public' },
        updatedAtMs: Date.now(),
        embedding: [1, 0, 0],
      },
      {
        id: 'doc-secret',
        source: 'wiki',
        title: '高管薪酬方案',
        content: '内部保密：高管年度奖金与期权池调整细则，严禁外传。',
        acl: { visibility: 'users', allowedStaffIds: ['ceo-001'] },
        updatedAtMs: Date.now(),
        embedding: [1, 0, 0],
      },
    ]);

    const engHits = await retriever.search({
      query: '数据库迁移 发版 奖金',
      principal: { staffId: 'staff-eng' },
      queryEmbedding: [1, 0, 0],
    });
    expect(engHits.map((h) => h.documentId)).toEqual(['doc-public']);

    const ceoHits = await retriever.search({
      query: '奖金 期权',
      principal: { staffId: 'ceo-001' },
      queryEmbedding: [1, 0, 0],
    });
    expect(ceoHits[0]?.documentId).toBe('doc-secret');
  });

  it('syncs DingTalkWikiConnector and ConfluenceConnector and serves search tool', async () => {
    const wiki = new DingTalkWikiConnector({
      connectorId: 'corp-wiki',
      workspaceIds: ['ws-1'],
      getAccessToken: async () => 'tok-1',
      operatorId: 'op-1',
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            nodes: [
              {
                nodeId: 'n-1',
                name: '研发规范',
                content: '所有接口变更必须附带单测覆盖与迁移回滚步骤。',
              },
            ],
          }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch,
    });

    const confluence = new ConfluenceConnector({
      connectorId: 'eng-conf',
      baseUrl: 'https://wiki.example.com',
      spaceKeys: ['ENG'],
      authHeader: 'Bearer abc',
      defaultAcl: { visibility: 'department', allowedDeptIds: ['dept-eng'] },
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                id: 'p-10',
                title: 'K8s 扩容指南',
                body: { storage: { value: '<p>使用 Helm Chart 调整副本数</p>' } },
                _links: { webui: '/spaces/ENG/pages/p-10' },
              },
            ],
          }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch,
    });

    const retriever = new HybridRerankRetriever();
    const provider = new EnterpriseKnowledgeToolProvider({
      retriever,
      connectors: [wiki, confluence],
      resolvePrincipal: async () => ({ deptIds: ['dept-eng'] }),
    });
    const [tool] = await provider.getTools(baseCtx);
    const result = JSON.parse(await tool.execute({ query: 'Helm 扩容' }, baseCtx)) as {
      ok: boolean;
      hits: Array<{ documentId: string; url?: string }>;
    };
    expect(result.ok).toBe(true);
    expect(result.hits[0]?.documentId).toBe('confluence:ENG:p-10');
    expect(result.hits[0]?.url).toBe('https://wiki.example.com/spaces/ENG/pages/p-10');
  });

  it('parses KNOWLEDGE_CONNECTORS_CONFIG array', () => {
    expect(parseKnowledgeConnectorsConfig('')).toEqual([]);
    const parsed = parseKnowledgeConnectorsConfig(
      JSON.stringify([
        { id: 'w1', type: 'dingtalk_wiki', name: 'Wiki', spaceIds: ['s1'] },
      ]),
    );
    expect(parsed[0].type).toBe('dingtalk_wiki');
  });
});
