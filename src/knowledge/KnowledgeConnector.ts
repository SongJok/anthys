import { existsSync, readFileSync } from 'node:fs';
import {
  KnowledgeConnectorConfigSchema,
  type KnowledgeConnectorConfigContract,
} from '@anthys/contracts';

export interface KnowledgeAcl {
  visibility: 'public' | 'department' | 'users';
  allowedDeptIds?: string[];
  allowedStaffIds?: string[];
}

export interface KnowledgePrincipal {
  staffId: string;
  deptIds?: string[];
  isAdmin?: boolean;
}

export interface KnowledgeDocument {
  id: string;
  source: string;
  title: string;
  url?: string;
  content: string;
  acl: KnowledgeAcl;
  updatedAtMs: number;
  embedding?: number[];
}

export interface KnowledgeChunk {
  id: string;
  parentId: string;
  documentId: string;
  source: string;
  title: string;
  url?: string;
  parentText: string;
  text: string;
  acl: KnowledgeAcl;
  embedding?: number[];
}

export interface KnowledgeConnector {
  readonly connectorId: string;
  readonly connectorType: KnowledgeConnectorConfigContract['type'];
  fetchDocuments(): Promise<KnowledgeDocument[]>;
}

/**
 * 解析 KNOWLEDGE_CONNECTORS_CONFIG 环境变量或 JSON 文件路径，默认返回空数组。
 */
export function parseKnowledgeConnectorsConfig(
  rawOrPath: string | undefined,
): KnowledgeConnectorConfigContract[] {
  const raw = rawOrPath?.trim();
  if (!raw) return [];
  const text =
    !raw.startsWith('[') && !raw.startsWith('{') && existsSync(raw)
      ? readFileSync(raw, 'utf8')
      : raw;
  const parsed: unknown = JSON.parse(text);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { connectors?: unknown }).connectors)
      ? (parsed as { connectors: unknown[] }).connectors
      : null;
  if (!list) {
    throw new Error('KNOWLEDGE_CONNECTORS_CONFIG 必须是连接器配置数组');
  }
  return list.map((item) => KnowledgeConnectorConfigSchema.parse(item));
}

/**
 * 知识库文档权限校验（ACL Fail-Closed）：
 * - public：所有人可见
 * - department：需至少命中一个部门 ID（或明确在 allowedStaffIds 中）
 * - users：仅 allowedStaffIds 内成员可见
 */
export function canAccessDocument(
  acl: KnowledgeAcl,
  principal: KnowledgePrincipal,
): boolean {
  if (principal.isAdmin) return true;
  if (acl.visibility === 'public') return true;
  if (acl.allowedStaffIds?.includes(principal.staffId)) {
    return true;
  }
  if (acl.visibility === 'department') {
    const userDepts = principal.deptIds ?? [];
    const allowedDepts = acl.allowedDeptIds ?? [];
    return allowedDepts.some((dept) => userDepts.includes(dept));
  }
  return false;
}

export interface ParentChildChunkerOptions {
  parentMaxChars?: number;
  childMaxChars?: number;
  childOverlapChars?: number;
}

/**
 * 父子分段器（Parent-Child Chunking）：
 * 检索命中细粒度子块时返回对应的完整父段落上下文，同时减少语义碎片化。
 */
export class ParentChildChunker {
  private readonly parentMaxChars: number;
  private readonly childMaxChars: number;
  private readonly childOverlapChars: number;

  constructor(options: ParentChildChunkerOptions = {}) {
    this.parentMaxChars = Math.max(200, options.parentMaxChars ?? 1_200);
    this.childMaxChars = Math.max(80, options.childMaxChars ?? 300);
    this.childOverlapChars = Math.min(
      Math.floor(this.childMaxChars / 2),
      Math.max(0, options.childOverlapChars ?? 60),
    );
  }

  public chunkDocument(doc: KnowledgeDocument): KnowledgeChunk[] {
    const clean = doc.content.trim();
    if (!clean) return [];

    const parentSlices = sliceWithOverlap(clean, this.parentMaxChars, 0);
    const chunks: KnowledgeChunk[] = [];
    parentSlices.forEach((parentText, parentIdx) => {
      const parentId = `${doc.id}#p${parentIdx}`;
      const childSlices = sliceWithOverlap(
        parentText,
        this.childMaxChars,
        this.childOverlapChars,
      );
      childSlices.forEach((childText, childIdx) => {
        chunks.push({
          id: `${parentId}#c${childIdx}`,
          parentId,
          documentId: doc.id,
          source: doc.source,
          title: doc.title,
          ...(doc.url ? { url: doc.url } : {}),
          parentText,
          text: childText,
          acl: doc.acl,
          ...(doc.embedding ? { embedding: doc.embedding } : {}),
        });
      });
    });
    return chunks;
  }
}

function sliceWithOverlap(
  text: string,
  maxChars: number,
  overlapChars: number,
): string[] {
  if (text.length <= maxChars) return [text];
  const step = Math.max(1, maxChars - overlapChars);
  const out: string[] = [];
  for (let start = 0; start < text.length; start += step) {
    const slice = text.slice(start, start + maxChars).trim();
    if (slice) out.push(slice);
    if (start + maxChars >= text.length) break;
  }
  return out;
}

function tokenizeForSearch(input: string): string[] {
  const lower = input.toLowerCase();
  const latin = lower.match(/[a-z0-9_-]{2,}/g) ?? [];
  const cjkChars = lower.match(/[\u4e00-\u9fff]/g) ?? [];
  const bigrams: string[] = [];
  for (let i = 0; i < cjkChars.length - 1; i++) {
    bigrams.push(`${cjkChars[i]}${cjkChars[i + 1]}`);
  }
  return [...latin, ...cjkChars, ...bigrams];
}

function lexicalScore(query: string, text: string): number {
  const qTokens = tokenizeForSearch(query);
  if (qTokens.length === 0) return 0;
  const target = text.toLowerCase();
  let hits = 0;
  for (const tok of new Set(qTokens)) {
    if (target.includes(tok)) hits++;
  }
  return hits / new Set(qTokens).size;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export interface HybridRerankOptions {
  rerankEndpoint?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface RetrievedKnowledgeHit {
  documentId: string;
  title: string;
  source: string;
  url?: string;
  parentId: string;
  snippet: string;
  parentContext: string;
  score: number;
}

/**
 * ACL 隔离的混合检索 + RRF 融合 + 可选 HTTP Rerank 精排引擎：
 * 1. 先强制执行 `canAccessDocument` 权限过滤，未授权内容永不进入召回排序；
 * 2. 结合词法检索与可选向量相似度做 Reciprocal Rank Fusion (RRF)；
 * 3. 配置了 Rerank API 时自动精排，异常时平滑降级到 RRF 分数并按 parentId 去重。
 */
export class HybridRerankRetriever {
  private readonly chunker: ParentChildChunker;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private chunks: KnowledgeChunk[] = [];

  constructor(
    private readonly options: HybridRerankOptions = {},
    chunker?: ParentChildChunker,
  ) {
    this.chunker = chunker ?? new ParentChildChunker();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  public indexDocuments(docs: KnowledgeDocument[]): number {
    this.chunks = docs.flatMap((doc) => this.chunker.chunkDocument(doc));
    return this.chunks.length;
  }

  public chunkCount(): number {
    return this.chunks.length;
  }

  public async search(input: {
    query: string;
    principal: KnowledgePrincipal;
    queryEmbedding?: number[];
    topK?: number;
  }): Promise<RetrievedKnowledgeHit[]> {
    const query = input.query.trim();
    if (!query || this.chunks.length === 0) return [];
    const topK = Math.min(20, Math.max(1, input.topK ?? 5));

    const permitted = this.chunks.filter((chunk) =>
      canAccessDocument(chunk.acl, input.principal),
    );
    if (permitted.length === 0) return [];

    const lexRanked = permitted
      .map((chunk) => ({
        chunk,
        score: lexicalScore(query, `${chunk.title}\n${chunk.text}`),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);

    const vecRanked = input.queryEmbedding
      ? permitted
          .filter((chunk) => Boolean(chunk.embedding))
          .map((chunk) => ({
            chunk,
            score: cosineSimilarity(input.queryEmbedding!, chunk.embedding!),
          }))
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score)
      : [];

    const rrfScores = new Map<string, { chunk: KnowledgeChunk; score: number }>();
    const addRanks = (
      ranked: Array<{ chunk: KnowledgeChunk; score: number }>,
    ) => {
      ranked.forEach((item, rank) => {
        const rrf = 1 / (60 + rank + 1);
        const existing = rrfScores.get(item.chunk.id);
        rrfScores.set(item.chunk.id, {
          chunk: item.chunk,
          score: (existing?.score ?? 0) + rrf,
        });
      });
    };
    addRanks(lexRanked);
    addRanks(vecRanked);

    const fused = [...rrfScores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, topK * 3);

    if (fused.length === 0) return [];

    let scored = fused;
    if (this.options.rerankEndpoint) {
      try {
        const response = await this.fetchImpl(this.options.rerankEndpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.options.rerankApiKey
              ? { authorization: `Bearer ${this.options.rerankApiKey}` }
              : {}),
          },
          body: JSON.stringify({
            model: this.options.rerankModel ?? 'bge-reranker-v2-m3',
            query,
            documents: fused.map((item) => item.chunk.text),
            top_n: topK * 2,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.ok) {
          const body = (await response.json()) as {
            results?: Array<{ index: number; relevance_score: number }>;
          };
          if (Array.isArray(body.results)) {
            scored = body.results
              .filter(
                (r) =>
                  Number.isInteger(r.index) &&
                  r.index >= 0 &&
                  r.index < fused.length,
              )
              .map((r) => ({
                chunk: fused[r.index].chunk,
                score: r.relevance_score,
              }))
              .sort((a, b) => b.score - a.score);
          }
        }
      } catch {
        // Rerank 服务异常时回退到 RRF 分数
      }
    }

    const seenParents = new Set<string>();
    const hits: RetrievedKnowledgeHit[] = [];
    for (const item of scored) {
      if (seenParents.has(item.chunk.parentId)) continue;
      seenParents.add(item.chunk.parentId);
      hits.push({
        documentId: item.chunk.documentId,
        title: item.chunk.title,
        source: item.chunk.source,
        ...(item.chunk.url ? { url: item.chunk.url } : {}),
        parentId: item.chunk.parentId,
        snippet: item.chunk.text,
        parentContext: item.chunk.parentText,
        score: Number(item.score.toFixed(6)),
      });
      if (hits.length >= topK) break;
    }
    return hits;
  }
}
