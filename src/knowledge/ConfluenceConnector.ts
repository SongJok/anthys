import type {
  KnowledgeAcl,
  KnowledgeConnector,
  KnowledgeDocument,
} from './KnowledgeConnector.js';

export interface ConfluenceConnectorOptions {
  connectorId: string;
  baseUrl: string;
  spaceKeys: string[];
  authHeader: string;
  defaultAcl?: KnowledgeAcl;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Confluence REST API 知识连接器：
 * 同步指定 Space 下的页面正文与更新时间，剥离 HTML 标签后注入 ACL 索引。
 */
export class ConfluenceConnector implements KnowledgeConnector {
  public readonly connectorId: string;
  public readonly connectorType = 'confluence' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ConfluenceConnectorOptions) {
    this.connectorId = options.connectorId;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 12_000;
  }

  public async fetchDocuments(): Promise<KnowledgeDocument[]> {
    const docs: KnowledgeDocument[] = [];
    const acl: KnowledgeAcl = this.options.defaultAcl ?? {
      visibility: 'public',
    };

    for (const spaceKey of this.options.spaceKeys) {
      const url = new URL(`${this.baseUrl}/rest/api/content`);
      url.searchParams.set('spaceKey', spaceKey);
      url.searchParams.set('type', 'page');
      url.searchParams.set('expand', 'body.storage,version');
      url.searchParams.set('limit', '50');

      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          authorization: this.options.authHeader,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(
          `Confluence 同步失败 (space=${spaceKey}): HTTP ${response.status}`,
        );
      }
      const payload = (await response.json()) as {
        results?: Array<{
          id?: string;
          title?: string;
          body?: { storage?: { value?: string } };
          version?: { when?: string };
          _links?: { webui?: string };
        }>;
      };
      for (const page of payload.results ?? []) {
        if (!page.id || !page.title) continue;
        const plain = stripHtml(page.body?.storage?.value ?? '') || page.title;
        docs.push({
          id: `confluence:${spaceKey}:${page.id}`,
          source: this.connectorId,
          title: page.title,
          ...(page._links?.webui
            ? { url: `${this.baseUrl}${page._links.webui}` }
            : {}),
          content: plain,
          acl,
          updatedAtMs: page.version?.when
            ? Date.parse(page.version.when) || Date.now()
            : Date.now(),
        });
      }
    }
    return docs;
  }
}
