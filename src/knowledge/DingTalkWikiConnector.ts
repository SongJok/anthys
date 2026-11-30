import type {
  KnowledgeAcl,
  KnowledgeConnector,
  KnowledgeDocument,
} from './KnowledgeConnector.js';

export interface DingTalkWikiConnectorOptions {
  connectorId: string;
  workspaceIds: string[];
  getAccessToken: () => Promise<string>;
  operatorId: string;
  apiBaseUrl?: string;
  defaultAcl?: KnowledgeAcl;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * 钉钉知识库（Wiki）连接器：
 * 通过钉钉开放平台 Wiki Node API 拉取指定知识库空间的节点标题与摘要内容，并附带 ACL 元数据。
 */
export class DingTalkWikiConnector implements KnowledgeConnector {
  public readonly connectorId: string;
  public readonly connectorType = 'dingtalk_wiki' as const;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: DingTalkWikiConnectorOptions) {
    this.connectorId = options.connectorId;
    this.apiBaseUrl = (
      options.apiBaseUrl ?? 'https://api.dingtalk.com'
    ).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 12_000;
  }

  public async fetchDocuments(): Promise<KnowledgeDocument[]> {
    const token = await this.options.getAccessToken();
    const docs: KnowledgeDocument[] = [];
    const acl: KnowledgeAcl = this.options.defaultAcl ?? {
      visibility: 'public',
    };

    for (const workspaceId of this.options.workspaceIds) {
      const url = new URL(`${this.apiBaseUrl}/v1.0/wiki/nodes`);
      url.searchParams.set('parentNodeId', workspaceId);
      url.searchParams.set('operatorId', this.options.operatorId);
      url.searchParams.set('maxResults', '50');

      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          'x-acs-dingtalk-access-token': token,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(
          `DingTalk Wiki 同步失败 (workspace=${workspaceId}): HTTP ${response.status}`,
        );
      }
      const payload = (await response.json()) as {
        nodes?: Array<{
          nodeId?: string;
          name?: string;
          url?: string;
          summary?: string;
          content?: string;
          modifiedTime?: string;
        }>;
      };
      for (const node of payload.nodes ?? []) {
        if (!node.nodeId || !node.name) continue;
        const body = (node.content ?? node.summary ?? node.name).trim();
        docs.push({
          id: `dingtalk_wiki:${workspaceId}:${node.nodeId}`,
          source: this.connectorId,
          title: node.name,
          ...(node.url ? { url: node.url } : {}),
          content: body,
          acl,
          updatedAtMs: node.modifiedTime
            ? Date.parse(node.modifiedTime) || Date.now()
            : Date.now(),
        });
      }
    }
    return docs;
  }
}
