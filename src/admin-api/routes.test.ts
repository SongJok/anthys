import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import { readNumber } from './routes/configRoutes.js';
import type { DynamicConfigCenter } from '../config/DynamicConfigCenter.js';
import { DynamicConfigCenter as Center } from '../config/DynamicConfigCenter.js';
import type { IConfigProvider } from '../config/IConfigProvider.js';
import type {
  AdminAuditInput,
  AdminAuditLog,
  ConfigSections,
  ConfigStore,
  GroupPolicyStore,
} from '../db/configSchema.js';
import type {
  GroupDirectory,
  KnownGroup,
  McpServerStatusView,
  McpServerTestResult,
  ReActTracePage,
  ReActTraceQuery,
  ReActTraceRecord,
  ReActTraceStore,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskUpdate,
  TraceDailyStats,
} from '../types/admin-and-console.js';
import type { EnterpriseMcpServerConfig } from '../types/mcp-and-sandbox.js';
import {
  TraceCollector,
  formatTraceSenderNick,
  policySnapshot,
} from './runtime.js';
import type { GroupBystanderPolicy } from '../types/bystander-and-memory.js';
import {
  createDefaultBystanderPolicy,
  normalizeActivationPolicy,
} from '../types/bystander-and-memory.js';
import {
  GlossaryConflictError,
  GlossaryNotFoundError,
  type GlossaryAdminPort,
  type GlossaryListFilter,
  type GlossaryListResult,
  type GlossaryPromptPreview,
  type GlossaryStats,
  type GlossaryTerm,
  type GlossaryTermInput,
  type GlossaryTermPatch,
  type GlossaryValidationReport,
} from '../types/glossary.js';
import { createAdminApp } from './server.js';
import { MCP_SECRET_MASK } from './routes/mcpRoutes.js';
import { MetricsRegistry, recordStreamEventMetrics } from './metrics.js';
import { GroupActivationRegistry } from '../bystander/GroupActivationRegistry.js';
import { ActivationDecisionLog } from '../bystander/ActivationDecisionLog.js';
import { MemorySharedStateStore } from '../cluster/SharedStateStore.js';

const TOKEN = 'test-token';
const NOW = new Date('2026-10-30T10:00:00Z').getTime();

class MemoryConfigStore implements ConfigStore {
  constructor(public sections: ConfigSections = {}) {}
  async loadAll(): Promise<ConfigSections> {
    return structuredClone(this.sections);
  }
  async save<K extends keyof ConfigSections>(
    key: K,
    value: NonNullable<ConfigSections[K]>,
  ): Promise<void> {
    this.sections[key] = structuredClone(value) as ConfigSections[K];
  }
}

class MemoryGroupPolicyStore implements GroupPolicyStore {
  private readonly policies = new Map<string, GroupBystanderPolicy>();
  async getPolicy(conversationId: string): Promise<GroupBystanderPolicy | null> {
    return this.policies.get(conversationId) ?? null;
  }
  async upsertPolicy(policy: GroupBystanderPolicy): Promise<void> {
    this.policies.set(policy.conversationId, structuredClone(policy));
  }
  async listPolicies(): Promise<GroupBystanderPolicy[]> {
    return [...this.policies.values()];
  }
}

class MemoryAuditStore {
  public readonly entries: AdminAuditLog[] = [];
  async append(input: AdminAuditInput): Promise<AdminAuditLog> {
    const entry: AdminAuditLog = {
      id: `audit-${this.entries.length + 1}`,
      ...input,
      createdAt: new Date(NOW).toISOString(),
    };
    this.entries.unshift(entry);
    return entry;
  }
  async list(limit: number): Promise<AdminAuditLog[]> {
    return this.entries.slice(0, limit);
  }
}

class FakeGlossary implements GlossaryAdminPort {
  public readonly terms: GlossaryTerm[] = [];

  async list(filter: GlossaryListFilter): Promise<GlossaryListResult> {
    const query = filter.query?.trim().toLowerCase() ?? '';
    const filtered = this.terms.filter((term) => {
      if (filter.timeliness && term.timeliness !== filter.timeliness) return false;
      if (filter.sensitivity && term.sensitivity !== filter.sensitivity) return false;
      if (filter.onlyInjected && !term.injectToPrompt) return false;
      if (!query) return true;
      return [term.standardName, ...term.aliases, term.definition].some((field) =>
        field.toLowerCase().includes(query),
      );
    });
    const limit = filter.limit ?? 200;
    const offset = filter.offset ?? 0;
    return { total: filtered.length, terms: filtered.slice(offset, offset + limit) };
  }

  async get(id: string): Promise<GlossaryTerm | null> {
    return this.terms.find((term) => term.id === id) ?? null;
  }

  async create(input: GlossaryTermInput, updatedBy: string): Promise<GlossaryTerm> {
    if (this.terms.some((term) => term.standardName === input.standardName)) {
      throw new GlossaryConflictError('标准名称已存在');
    }
    const term: GlossaryTerm = {
      id: `glossary-${this.terms.length + 1}`,
      standardName: input.standardName,
      aliases: input.aliases ?? [],
      definition: input.definition,
      usageScenarios: input.usageScenarios ?? '',
      examples: input.examples ?? [],
      misconceptions: input.misconceptions ?? '',
      department: input.department ?? '',
      timeliness: input.timeliness ?? 'long_term',
      sensitivity: input.sensitivity ?? 'team',
      docLinks: input.docLinks ?? [],
      injectToPrompt: input.injectToPrompt ?? true,
      promptPriority: input.promptPriority ?? 0,
      hitCount: 0,
      lastUpdatedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
      updatedBy,
    };
    this.terms.push(term);
    return term;
  }

  async update(
    id: string,
    patch: GlossaryTermPatch,
    updatedBy: string,
  ): Promise<GlossaryTerm> {
    const index = this.terms.findIndex((term) => term.id === id);
    if (index < 0) throw new GlossaryNotFoundError('未找到术语');
    const next: GlossaryTerm = {
      ...this.terms[index]!,
      ...patch,
      aliases: patch.aliases ?? this.terms[index]!.aliases,
      examples: patch.examples ?? this.terms[index]!.examples,
      docLinks: patch.docLinks ?? this.terms[index]!.docLinks,
      updatedBy,
      updatedAt: NOW,
      lastUpdatedAt: NOW,
    };
    this.terms[index] = next;
    return next;
  }

  async remove(id: string): Promise<boolean> {
    const index = this.terms.findIndex((term) => term.id === id);
    if (index < 0) return false;
    this.terms.splice(index, 1);
    return true;
  }

  async validate(): Promise<GlossaryValidationReport> {
    return {
      checked: this.terms.length,
      errors: 0,
      warnings: 0,
      infos: 0,
      issues: [],
    };
  }

  async stats(): Promise<GlossaryStats> {
    return {
      total: this.terms.length,
      injected: this.terms.filter((term) => term.injectToPrompt).length,
      retired: this.terms.filter((term) => term.timeliness === 'retired').length,
      sensitive: this.terms.filter((term) => term.sensitivity === 'sensitive')
        .length,
      missingDefinition: this.terms.filter((term) => !term.definition.trim())
        .length,
      byTimeliness: { long_term: 0, project: 0, retired: 0 },
      bySensitivity: { public: 0, team: 0, sensitive: 0 },
    };
  }

  async previewPrompt(limit?: number): Promise<GlossaryPromptPreview> {
    const terms = this.terms.slice(0, limit ?? 80);
    return { terms, prompt: `## 企业术语知识库（${terms.length}）` };
  }
}

class FakeTraces implements ReActTraceStore {
  public readonly records: ReActTraceRecord[] = [];

  async append(record: ReActTraceRecord): Promise<void> {
    this.records.push(record);
  }

  async query(input: ReActTraceQuery): Promise<ReActTracePage> {
    const filtered = this.records.filter(
      (record) =>
        (!input.conversationId ||
          record.conversationId === input.conversationId) &&
        (input.sinceMs === undefined ||
          Date.parse(record.createdAt) >= input.sinceMs),
    );
    const start = (input.page - 1) * input.pageSize;
    return {
      items: filtered.slice(start, start + input.pageSize),
      total: filtered.length,
      page: input.page,
      pageSize: input.pageSize,
    };
  }

  async dailyStats(): Promise<TraceDailyStats> {
    return {
      totalTokens: 5_000,
      totalTurns: 3,
      byGroup: [
        {
          conversationId: 'cid-dev',
          turns: 3,
          proactiveReplies: 2,
          totalTokens: 5_000,
        },
      ],
    };
  }
}

class FakeGroups implements GroupDirectory {
  async listGroups(): Promise<KnownGroup[]> {
    return [
      {
        conversationId: 'cid-dev',
        title: '研发大群',
        conversationType: '2',
        bystanderEnabled: true,
        proactiveReplyEnabled: true,
        lastActiveAt: NOW,
      },
      {
        conversationId: 'cid-quiet',
        title: '安静群',
        conversationType: '2',
        bystanderEnabled: true,
        proactiveReplyEnabled: true,
        lastActiveAt: NOW,
      },
    ];
  }
}

function fakeDefaults(): IConfigProvider {
  return {
    getLLMConfig: () => ({
      provider: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-env-secret-key',
      model: 'deepseek-reasoner',
      enableNativeReasoning: true,
      temperature: 0.3,
      persona: { name: '小钉', rolePrompt: '企业助手', speakingStyle: '专业' },
    }),
    getLoopPolicy: () => ({
      maxWallTimeMs: 120_000,
      maxTotalTokens: 64_000,
      maxConsecutiveSameTool: 2,
      convergenceCheck: true,
    }),
    getDingTalkConfig: () => ({
      clientId: 'ding-app-key',
      clientSecret: 'ding-app-secret-123456',
      robotCode: 'robot-code',
      cardTemplateId: 'card-template',
    }),
    getMemoryConfig: () => ({
      windowMessages: 20,
      singleWindowMessages: 10,
      compressionThresholdTokens: 12_000,
      compressionRatio: 0.6,
      semanticLimit: 6,
    }),
    getBystanderConfig: () => ({
      bystanderEnabled: true,
      proactiveReplyEnabled: true,
      silentInvestigationEnabled: true,
      slidingWindowSize: 20,
      cooldownSeconds: 180,
      confidenceThreshold: 0.82,
      triggerTopics: ['线上故障'],
      debounceMs: 8_000,
      ...normalizeActivationPolicy({}),
    }),
    getWebSearchConfig: () => ({
      enabled: true,
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'sk-env-secret-key',
      engine: 'search_pro',
      count: 5,
      contentSize: 'medium',
      timeoutMs: 12_000,
      redactOutbound: true,
      cacheTtlSeconds: 300,
      maxCallsPerHour: 30,
      dailyLimit: 500,
      fallbackEngine: 'search_pro_quark',
    }),
    getDatabaseUrl: () => 'postgres://localhost:5432/test',
    assertReady: () => undefined,
  };
}

const LOG_SERVER: EnterpriseMcpServerConfig = {
  id: 'logs',
  name: '日志 MCP',
  domain: 'log',
  transport: 'streamable-http',
  endpointOrCommand: 'https://logs.example.com/mcp',
  envOrHeaders: { authorization: 'Bearer logs-secret' },
  timeoutMs: 5_000,
  maxResultChars: 8_000,
  enabled: true,
};

interface TestContext {
  app: Hono;
  center: DynamicConfigCenter;
  traces: FakeTraces;
  glossary: FakeGlossary;
  applied: EnterpriseMcpServerConfig[][];
  tested: string[];
  metrics: MetricsRegistry;
  ranTasks: string[];
}

function headers(): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
    'x-admin-staff-id': 'admin-001',
  };
}

// Node 类型下 Response.json() 为 unknown，测试中统一收窄为宽松结构
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function body(response: Response): Promise<any> {
  return await response.json();
}

async function createTestContext(staticDir?: string): Promise<TestContext> {
  const traces = new FakeTraces();
  const glossary = new FakeGlossary();
  traces.records.push(
    {
      id: 'trace-1',
      conversationId: 'cid-dev',
      messageId: 'm-1',
      senderStaffId: 'u-1',
      senderNick: '张三',
      conversationType: '2',
      proactive: true,
      question: '统计错误日志',
      reasoning: '调用日志 MCP',
      steps: [
        {
          index: 0,
          type: 'tool',
          toolName: 'mcp__logs__search_logs',
          arguments: { keyword: 'error' },
          durationMs: 1_200,
        },
      ],
      answer: '共 3 条',
      totalTokens: 2_100,
      stepCount: 2,
      durationMs: 4_000,
      createdAt: new Date(NOW - 60_000).toISOString(),
    },
    {
      id: 'trace-2',
      conversationId: 'cid-ops',
      messageId: 'm-2',
      senderStaffId: 'u-2',
      senderNick: '李四',
      conversationType: '2',
      proactive: false,
      question: '今天天气',
      reasoning: '',
      steps: [],
      answer: '晴',
      totalTokens: 800,
      stepCount: 1,
      durationMs: 900,
      createdAt: new Date(NOW - 120_000).toISOString(),
    },
  );

  const center = new Center({
    defaults: fakeDefaults(),
    store: new MemoryConfigStore(),
    groupPolicies: new MemoryGroupPolicyStore(),
    auditStore: new MemoryAuditStore(),
    initialMcpServers: [LOG_SERVER],
    initialAdminStaffIds: ['admin-001'],
    initialDwsCliEnabled: true,
    initialWebSearchEnabled: true,
    now: () => NOW,
  });
  await center.init();

  const applied: EnterpriseMcpServerConfig[][] = [];
  const tested: string[] = [];
  const metrics = new MetricsRegistry();
  metrics.set('agent_active_runs', 0);
  const tasks: ScheduledTask[] = [];
  const ranTasks: string[] = [];
  const scheduledTasks = {
    list: async () => tasks,
    create: async (input: ScheduledTaskInput): Promise<ScheduledTask> => {
      const task: ScheduledTask = {
        id: `task-${tasks.length + 1}`,
        conversationId: input.conversationId,
        conversationType: input.conversationType,
        kind: input.kind ?? 'prompt',
        title: input.title ?? '',
        prompt: input.prompt,
        intervalSeconds: input.intervalSeconds ?? null,
        cron: input.cron ?? null,
        enabled: input.enabled ?? true,
        lastRunAt: null,
        nextRunAt: new Date(NOW).toISOString(),
        createdBy: input.createdBy ?? '',
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
      };
      tasks.push(task);
      return task;
    },
    update: async (
      id: string,
      input: ScheduledTaskUpdate,
    ): Promise<ScheduledTask> => {
      const task = tasks.find((item) => item.id === id);
      if (!task) throw new Error('not found');
      Object.assign(task, input, { updatedAt: new Date(NOW).toISOString() });
      return task;
    },
    remove: async (id: string): Promise<boolean> => {
      const index = tasks.findIndex((item) => item.id === id);
      if (index < 0) return false;
      tasks.splice(index, 1);
      return true;
    },
    runNow: async (id: string): Promise<void> => {
      ranTasks.push(id);
    },
    systemLoops: () => [
      {
        id: 'scheduled-task-scheduler',
        name: '定时任务调度',
        purpose: '轮询到期的定时任务并执行',
        intervalSeconds: 15,
        intervalLabel: '15 秒',
        source: '内置默认 15 秒',
        running: true,
        leaderGated: true,
      },
    ],
  };
  const status = (): McpServerStatusView[] =>
    center.getMcpServers().map((server) => ({
      id: server.id,
      name: server.name,
      enabled: server.enabled,
      connected: server.enabled,
      toolCount: server.enabled ? 1 : 0,
      lastError: null,
    }));

  const app = createAdminApp({
    configCenter: center,
    traces,
    groups: new FakeGroups(),
    listeningGroups: () => ['cid-dev'],
    glossary,
    mcp: {
      status,
      applyServers: async (servers) => {
        applied.push(structuredClone(servers));
      },
      testServer: async (serverId): Promise<McpServerTestResult> => {
        tested.push(serverId);
        return {
          serverId,
          ok: true,
          latencyMs: 42,
          tools: [
            {
              name: 'search_logs',
              description: '检索日志',
              inputSchema: { type: 'object', properties: { keyword: { type: 'string' } } },
            },
          ],
        };
      },
    },
    llmTester: async ({ question, systemPrompt }) => ({
      answer: `收到：${question}`,
      reasoning: systemPrompt ? '已应用临时人设' : '默认人设',
      usage: { totalTokens: 120, durationMs: 300 },
    }),
    dingtalkTester: {
      streamStatus: () => ({ connected: true, detail: 'STREAM_READY' }),
      sendTestCard: async () => ({ ok: true }),
    },
    authToken: TOKEN,
    chatStream: async ({ question }, emit) => {
      emit({ type: 'turn_start', turnId: 'console-1', step: 1 });
      emit({
        type: 'answer_delta',
        turnId: 'console-1',
        content: `收到：${question}`,
        final: true,
      });
      emit({
        type: 'completed',
        usage: { totalTokens: 10, steps: 1, durationMs: 5 },
      });
    },
    metrics,
    readiness: async () => ({ ready: true }),
    feedback: { list: async () => [] },
    scheduledTasks,
    usage: {
      summary: async (days = 1) => ({
        sinceMs: days * 1_000,
        totalTokens: 120,
        totalInputTokens: 80,
        totalOutputTokens: 40,
        totalTurns: 2,
        totalCostMicros: 240,
        pricedTurns: 2,
        byUser: [
          { key: 'u-1', label: '张三', tokens: 120, turns: 2, costMicros: 240 },
        ],
        byConversation: [
          {
            key: 'cid-dev',
            label: 'cid-dev',
            tokens: 120,
            turns: 2,
            costMicros: 240,
          },
        ],
        byModel: [
          {
            key: 'glm-5.3-flash',
            label: 'glm-5.3-flash',
            tokens: 120,
            turns: 2,
            costMicros: 240,
          },
        ],
        byWorker: [],
        byJobKind: [],
      }),
    },
    ...(staticDir ? { staticDir } : {}),
    now: () => NOW,
  });

  return { app, center, traces, glossary, applied, tested, metrics, ranTasks };
}

let ctx: TestContext;
let staticDir: string;

beforeAll(async () => {
  staticDir = await mkdtemp(join(tmpdir(), 'admin-console-'));
  await writeFile(
    join(staticDir, 'index.html'),
    '<!doctype html><html><body>web-console</body></html>',
    'utf8',
  );
  ctx = await createTestContext(staticDir);
});

afterAll(async () => {
  await rm(staticDir, { recursive: true, force: true });
});

describe('管理后台鉴权', () => {
  it('未携带 Bearer Token 时返回 401，健康检查开放', async () => {
    const unauth = await ctx.app.request('/api/v1/admin/config/llm');
    expect(unauth.status).toBe(401);
    expect((await body(unauth)).ok).toBe(false);

    const health = await ctx.app.request('/health');
    expect(health.status).toBe(200);
    expect((await body(health)).ok).toBe(true);
  });

  it('静态资源托管 web-console 构建产物并回退到 index.html', async () => {
    const root = await ctx.app.request('/', { headers: headers() });
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('web-console');

    const fallback = await ctx.app.request('/mcp', { headers: headers() });
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toContain('web-console');

    const api404 = await ctx.app.request('/api/v1/admin/unknown', {
      headers: headers(),
    });
    expect(api404.status).toBe(404);
  });
});

describe('钉钉与 LLM 配置接口', () => {
  it('GET 返回脱敏配置与 Stream 状态，PUT 热更新生效', async () => {
    const get = await ctx.app.request('/api/v1/admin/config/dingtalk', {
      headers: headers(),
    });
    const getBody = await body(get);
    expect(getBody.config.clientSecretMasked).toBe('ding****3456');
    expect(getBody.stream.connected).toBe(true);

    const put = await ctx.app.request('/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({
        robotCode: 'robot-code-v2',
        adminStaffIds: ['admin-001', 'admin-002'],
        dwsCliEnabled: false,
        webSearchEnabled: false,
      }),
    });
    expect(put.status).toBe(200);
    const putBody = await body(put);
    expect(putBody.config.robotCode).toBe('robot-code-v2');
    expect(putBody.config.adminStaffIds).toEqual(['admin-001', 'admin-002']);
    expect(ctx.center.getSystemConfig().dingtalk.dwsCliEnabled).toBe(false);
    expect(ctx.center.getSystemConfig().dingtalk.webSearchEnabled).toBe(false);
    expect(ctx.center.getWebSearchConfig()?.enabled).toBe(false);
    expect(ctx.center.getDingTalkConfig().clientSecret).toBe(
      'ding-app-secret-123456',
    );
    const audit = await ctx.center.listAuditLogs(20);
    const entry = audit.find((item) => item.actionType === 'UPDATE_DINGTALK');
    expect(entry?.afterSnapshot.robotCode).toBe('robot-code-v2');
    expect(JSON.stringify(entry)).not.toContain('ding-app-secret-123456');
  });

  it('回传掩码时保持 AppSecret 与模型 API Key 不变', async () => {
    const dingtalk = await ctx.app.request('/api/v1/admin/config/dingtalk', {
      headers: headers(),
    });
    const clientSecretMasked = (await body(dingtalk)).config.clientSecretMasked;
    const maskedPut = await ctx.app.request('/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ clientSecret: clientSecretMasked }),
    });
    expect(maskedPut.status).toBe(200);
    expect(ctx.center.getDingTalkConfig().clientSecret).toBe(
      'ding-app-secret-123456',
    );

    const llm = await ctx.app.request('/api/v1/admin/config/llm', {
      headers: headers(),
    });
    const apiKeyMasked = (await body(llm)).llm.apiKey;
    expect(apiKeyMasked).not.toBe('sk-env-secret-key');
    const maskedLlmPut = await ctx.app.request('/api/v1/admin/config/llm', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ apiKey: apiKeyMasked }),
    });
    expect(maskedLlmPut.status).toBe(200);
    expect(ctx.center.getLLMConfig().apiKey).toBe('sk-env-secret-key');
  });

  it('PUT 更新 LLM 与循环预算，POST 发起沙盒对话测试', async () => {
    const put = await ctx.app.request('/api/v1/admin/config/llm', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({
        model: 'DeepSeek-R1',
        temperature: 1.1,
        enableNativeReasoning: false,
        persona: { speakingStyle: '幽默' },
        loop: { maxTotalTokens: 20_000 },
      }),
    });
    expect(put.status).toBe(200);
    const putBody = await body(put);
    expect(putBody.llm.model).toBe('DeepSeek-R1');
    expect(putBody.llm.persona.speakingStyle).toBe('幽默');
    expect(putBody.loopPolicy.maxTotalTokens).toBe(20_000);
    expect(ctx.center.getLLMConfig().enableNativeReasoning).toBe(false);

    const test = await ctx.app.request('/api/v1/admin/config/llm/test', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ question: '介绍一下你自己' }),
    });
    expect(test.status).toBe(200);
    const testBody = await body(test);
    expect(testBody.result.answer).toBe('收到：介绍一下你自己');

    const invalid = await ctx.app.request('/api/v1/admin/config/llm', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ provider: 'unknown-vendor' }),
    });
    expect(invalid.status).toBe(400);
  });
});

describe('企业 MCP 管理接口', () => {
  it('完成 MCP 节点增删改查、连通性测试与工具 Schema 浏览', async () => {
    const list = await ctx.app.request('/api/v1/admin/mcp-servers', {
      headers: headers(),
    });
    expect((await body(list)).servers).toHaveLength(1);

    const created = await ctx.app.request('/api/v1/admin/mcp-servers', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'apidocs',
        name: '接口文档 MCP',
        domain: 'apidoc',
        transport: 'sse',
        endpointOrCommand: 'https://apidocs.example.com/sse',
      }),
    });
    expect(created.status).toBe(200);
    expect(ctx.center.getMcpServers().map((server) => server.id)).toEqual([
      'logs',
      'apidocs',
    ]);
    expect(ctx.applied.at(-1)).toHaveLength(2);

    const duplicate = await ctx.app.request('/api/v1/admin/mcp-servers', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'apidocs',
        domain: 'apidoc',
        transport: 'sse',
        endpointOrCommand: 'https://apidocs.example.com/sse',
      }),
    });
    expect(duplicate.status).toBe(409);

    const updated = await ctx.app.request('/api/v1/admin/mcp-servers/apidocs', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ enabled: false, timeoutMs: 9_000 }),
    });
    expect(updated.status).toBe(200);
    const updatedServer = ctx.center
      .getMcpServers()
      .find((server) => server.id === 'apidocs');
    expect(updatedServer?.enabled).toBe(false);
    expect(updatedServer?.timeoutMs).toBe(9_000);
    expect(updatedServer?.endpointOrCommand).toBe(
      'https://apidocs.example.com/sse',
    );

    const tested = await ctx.app.request(
      '/api/v1/admin/mcp-servers/apidocs/test',
      { method: 'POST', headers: headers() },
    );
    expect(tested.status).toBe(200);
    const testedBody = await body(tested);
    expect(testedBody.result.ok).toBe(true);
    expect(testedBody.result.tools[0].inputSchema).toMatchObject({
      type: 'object',
    });
    expect(ctx.tested).toEqual(['apidocs']);

    const deleted = await ctx.app.request(
      '/api/v1/admin/mcp-servers/apidocs',
      { method: 'DELETE', headers: headers() },
    );
    expect(deleted.status).toBe(200);
    expect(ctx.center.getMcpServers().map((server) => server.id)).toEqual([
      'logs',
    ]);

    const missing = await ctx.app.request('/api/v1/admin/mcp-servers/none/test', {
      method: 'POST',
      headers: headers(),
    });
    expect(missing.status).toBe(404);
  });

  it('读取 MCP 节点时掩码密钥，更新时回传占位符保留原值', async () => {
    const created = await ctx.app.request('/api/v1/admin/mcp-servers', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'secret-node',
        name: '密钥节点',
        domain: 'general',
        transport: 'sse',
        endpointOrCommand: 'https://secret.example.com/sse',
        envOrHeaders: { authorization: 'Bearer super-secret' },
      }),
    });
    expect(created.status).toBe(200);
    expect((await body(created)).server.envOrHeaders.authorization).toBe(
      MCP_SECRET_MASK,
    );

    const listed = await body(
      await ctx.app.request('/api/v1/admin/mcp-servers', {
        headers: headers(),
      }),
    );
    const listedNode = listed.servers.find(
      (item: { id: string }) => item.id === 'secret-node',
    );
    expect(listedNode.envOrHeaders.authorization).toBe(MCP_SECRET_MASK);

    const maskedCreate = await ctx.app.request('/api/v1/admin/mcp-servers', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        id: 'masked-node',
        domain: 'general',
        transport: 'sse',
        endpointOrCommand: 'https://masked.example.com/sse',
        envOrHeaders: { authorization: MCP_SECRET_MASK },
      }),
    });
    expect(maskedCreate.status).toBe(400);

    const updated = await ctx.app.request(
      '/api/v1/admin/mcp-servers/secret-node',
      {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify({ envOrHeaders: { authorization: MCP_SECRET_MASK } }),
      },
    );
    expect(updated.status).toBe(200);
    const stored = ctx.center
      .getMcpServers()
      .find((server) => server.id === 'secret-node');
    expect(stored?.envOrHeaders?.authorization).toBe('Bearer super-secret');

    const deleted = await ctx.app.request(
      '/api/v1/admin/mcp-servers/secret-node',
      { method: 'DELETE', headers: headers() },
    );
    expect(deleted.status).toBe(200);
  });

  it('维护按群/角色的 MCP 工具访问策略', async () => {
    const put = await ctx.app.request('/api/v1/admin/mcp-access-policies', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({
        policies: [
          {
            id: 'dev-group',
            conversationId: 'cid-dev',
            allowedServerIds: ['logs'],
            allowedTools: [],
            enabled: true,
          },
        ],
      }),
    });
    expect(put.status).toBe(200);
    const policyBody = await body(put);
    expect(policyBody.policies[0].id).toBe('dev-group');
    expect(ctx.center.getMcpAccessPolicies()).toHaveLength(1);
    const audit = await ctx.center.listAuditLogs(20);
    expect(audit.some((item) => item.actionType === 'UPDATE_MCP_POLICY')).toBe(
      true,
    );
  });
});

describe('群策略、轨迹与审计大盘', () => {
  it('群列表返回生效策略，PUT 调整冷却时间并支持紧急静音', async () => {
    const groups = await ctx.app.request('/api/v1/admin/groups', {
      headers: headers(),
    });
    const groupsBody = await body(groups);
    expect(groupsBody.groups[0].policy.cooldownSeconds).toBe(180);
    expect(groupsBody.groups[0].listening).toBe(true);
    expect(groupsBody.groups[0].policyOverridden).toBe(false);
    // 全局默认旁听开启不代表在监听：未订阅的群必须显式标记
    expect(groupsBody.groups[1].policy.bystanderEnabled).toBe(true);
    expect(groupsBody.groups[1].listening).toBe(false);

    const put = await ctx.app.request(
      '/api/v1/admin/groups/cid-dev/policy',
      {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify({
          cooldownSeconds: 600,
          activationEnabled: true,
          activationTtlSeconds: 420,
          activationConfidence: 0.76,
          activationDebounceMs: 2000,
          activationJudgeTimeoutMs: 5000,
          activationModelRole: 'default',
          activationMaxReplies: 3,
          activationReplyWindowSeconds: 900,
          activationReplyLockSeconds: 240,
          activationRefreshOnScheduled: true,
          activationShadowMode: true,
        }),
      },
    );
    expect(put.status).toBe(200);
    const updatedPolicy = await body(put);
    expect(updatedPolicy.policy.cooldownSeconds).toBe(600);
    expect(updatedPolicy.policy).toMatchObject({
      activationEnabled: true,
      activationTtlSeconds: 420,
      activationConfidence: 0.76,
      activationDebounceMs: 2000,
      activationJudgeTimeoutMs: 5000,
      activationModelRole: 'default',
      activationMaxReplies: 3,
      activationReplyWindowSeconds: 900,
      activationReplyLockSeconds: 240,
      activationRefreshOnScheduled: true,
      activationShadowMode: true,
    });

    const invalidRole = await ctx.app.request(
      '/api/v1/admin/groups/cid-dev/policy',
      {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify({ activationModelRole: 'cheap' }),
      },
    );
    expect(invalidRole.status).toBe(400);
    expect((await body(invalidRole)).error).toContain('activationModelRole');

    const mute = await ctx.app.request('/api/v1/admin/groups/emergency-mute', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ conversationId: 'cid-dev' }),
    });
    expect(mute.status).toBe(200);
    expect((await body(mute)).muted).toEqual(['cid-dev']);
    expect(
      (await ctx.center.getGroupPolicy('cid-dev')).proactiveReplyEnabled,
    ).toBe(false);
    expect((await ctx.center.getGroupPolicy('cid-dev')).activationEnabled).toBe(
      false,
    );
  });

  it('分页查询 ReAct 轨迹并返回大盘聚合数据', async () => {
    const traces = await ctx.app.request(
      '/api/v1/admin/traces?page=1&pageSize=1',
      { headers: headers() },
    );
    const tracesBody = await body(traces);
    expect(tracesBody.total).toBe(2);
    expect(tracesBody.items).toHaveLength(1);
    expect(tracesBody.items[0].steps[0].toolName).toBe('mcp__logs__search_logs');

    const scoped = await ctx.app.request(
      '/api/v1/admin/traces?conversationId=cid-ops',
      { headers: headers() },
    );
    expect((await body(scoped)).total).toBe(1);

    const dashboard = await ctx.app.request('/api/v1/admin/dashboard', {
      headers: headers(),
    });
    const dashBody = await body(dashboard);
    expect(dashBody.today.totalTokens).toBe(5_000);
    expect(dashBody.mcpServers).toHaveLength(1);
    expect(dashBody.system.llm.apiKey).not.toContain('sk-env-secret-key');
    expect(
      dashBody.system.mcpServers.find(
        (server: { id: string }) => server.id === 'logs',
      ).envOrHeaders.authorization,
    ).toBe(MCP_SECRET_MASK);
    expect(JSON.stringify(dashBody.system)).not.toContain('logs-secret');
  });
});

describe('在线对话与可观测性接口', () => {
  it('换取一次性 SSE 票据后流式返回回答，票据不可复用', async () => {
    const unauth = await ctx.app.request('/api/v1/admin/chat/tickets', {
      method: 'POST',
    });
    expect(unauth.status).toBe(401);

    const issued = await ctx.app.request('/api/v1/admin/chat/tickets', {
      method: 'POST',
      headers: headers(),
    });
    expect(issued.status).toBe(200);
    const ticketBody = await body(issued);
    expect(typeof ticketBody.ticket).toBe('string');
    expect(ticketBody.expiresAt).toBeGreaterThan(NOW);

    const stream = await ctx.app.request(
      `/api/v1/chat/stream?ticket=${ticketBody.ticket}&question=${encodeURIComponent('你好')}`,
    );
    expect(stream.status).toBe(200);
    const text = await stream.text();
    expect(text).toContain('turn_start');
    expect(text).toContain('收到：你好');
    expect(text).toContain('event: done');
    expect(ctx.metrics.get('console_chat_total')).toBe(1);

    const replay = await ctx.app.request(
      `/api/v1/chat/stream?ticket=${ticketBody.ticket}&question=again`,
    );
    expect(replay.status).toBe(401);
  });

  it('缺少票据或问题参数时拒绝订阅', async () => {
    const noTicket = await ctx.app.request('/api/v1/chat/stream?question=hi');
    expect(noTicket.status).toBe(401);

    const issued = await body(
      await ctx.app.request('/api/v1/admin/chat/tickets', {
        method: 'POST',
        headers: headers(),
      }),
    );
    const noQuestion = await ctx.app.request(
      `/api/v1/chat/stream?ticket=${issued.ticket}`,
    );
    expect(noQuestion.status).toBe(400);
  });

  it('指标接口鉴权后输出 Prometheus 文本，就绪探针返回 ready', async () => {
    const denied = await ctx.app.request('/metrics');
    expect(denied.status).toBe(401);

    const metrics = await ctx.app.request('/metrics', { headers: headers() });
    expect(metrics.status).toBe(200);
    const text = await metrics.text();
    expect(text).toContain('dingtalk_agent_metrics');
    expect(text).toContain('agent_active_runs 0');

    const ready = await ctx.app.request('/readyz');
    expect(ready.status).toBe(200);
    expect((await body(ready)).ready).toBe(true);
  });

  it('定时任务支持创建、列表、更新、立即执行与删除', async () => {
    const denied = await ctx.app.request('/api/v1/admin/scheduled-tasks', {
      method: 'POST',
    });
    expect(denied.status).toBe(401);

    const invalid = await ctx.app.request('/api/v1/admin/scheduled-tasks', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ conversationId: 'cid-dev', prompt: '' }),
    });
    expect(invalid.status).toBe(400);

    const created = await ctx.app.request('/api/v1/admin/scheduled-tasks', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        conversationId: 'cid-dev',
        conversationType: '2',
        title: '每日巡检',
        prompt: '汇总昨日错误日志',
        intervalSeconds: 3600,
        createdBy: 'admin-001',
      }),
    });
    expect(created.status).toBe(200);
    const task = (await body(created)).task as ScheduledTask;
    expect(task.title).toBe('每日巡检');

    const listed = await ctx.app.request('/api/v1/admin/scheduled-tasks', {
      headers: headers(),
    });
    expect((await body(listed)).tasks).toHaveLength(1);

    const updated = await ctx.app.request(
      `/api/v1/admin/scheduled-tasks/${task.id}`,
      {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect((await body(updated)).task.enabled).toBe(false);

    const ran = await ctx.app.request(
      `/api/v1/admin/scheduled-tasks/${task.id}/run`,
      { method: 'POST', headers: headers() },
    );
    expect(ran.status).toBe(200);
    expect(ctx.ranTasks).toEqual([task.id]);

    const removed = await ctx.app.request(
      `/api/v1/admin/scheduled-tasks/${task.id}`,
      { method: 'DELETE', headers: headers() },
    );
    expect((await body(removed)).removed).toBe(true);

    const scheduleAudits = (await ctx.center.listAuditLogs(200)).filter(
      (entry) => entry.actionType === 'UPDATE_SCHEDULES',
    );
    expect(scheduleAudits).toHaveLength(4);
    const createAudit = scheduleAudits.find(
      (entry) =>
        entry.afterSnapshot.title === '每日巡检' &&
        Object.keys(entry.beforeSnapshot).length === 0,
    );
    expect(createAudit?.beforeSnapshot).toEqual({});
    expect(createAudit?.adminStaffId).toBe('web-console');
    const updateAudit = scheduleAudits.find(
      (entry) => entry.afterSnapshot.enabled === false,
    );
    expect(updateAudit?.beforeSnapshot.enabled).toBe(true);
    const runAudit = scheduleAudits.find(
      (entry) => entry.afterSnapshot.trigger === 'run-now',
    );
    expect(runAudit?.afterSnapshot.id).toBe(task.id);
    const deleteAudit = scheduleAudits.find(
      (entry) => Object.keys(entry.afterSnapshot).length === 0,
    );
    expect(deleteAudit?.beforeSnapshot.id).toBe(task.id);
  });

  it('系统级周期循环只读接口需要鉴权并返回循环列表', async () => {
    const denied = await ctx.app.request(
      '/api/v1/admin/scheduled-tasks/system-loops',
    );
    expect(denied.status).toBe(401);

    const res = await ctx.app.request(
      '/api/v1/admin/scheduled-tasks/system-loops',
      { headers: headers() },
    );
    expect(res.status).toBe(200);
    const payload = await body(res);
    expect(payload.loops).toHaveLength(1);
    expect(payload.loops[0].id).toBe('scheduled-task-scheduler');
    expect(payload.loops[0].leaderGated).toBe(true);
  });

  it('用量汇总接口返回按员工与按群聚合', async () => {
    const denied = await ctx.app.request('/api/v1/admin/usage');
    expect(denied.status).toBe(401);

    const response = await ctx.app.request('/api/v1/admin/usage?days=7', {
      headers: headers(),
    });
    expect(response.status).toBe(200);
    const payload = await body(response);
    expect(payload.summary.totalTokens).toBe(120);
    expect(payload.summary.sinceMs).toBe(7_000);
    expect(payload.summary.byUser[0].label).toBe('张三');
  });

  it('消息流评测接口汇总真实轨迹质量', async () => {
    const response = await ctx.app.request('/api/v1/admin/flow-eval?days=7', {
      headers: headers(),
    });
    expect(response.status).toBe(200);
    const payload = await body(response);
    expect(payload.report.totalTurns).toBe(2);
    expect(payload.report.toolTurns).toBe(1);
    expect(payload.report.answeredRate).toBe(1);
  });

  it('用户反馈接口在未接入存储时返回空列表', async () => {
    const response = await ctx.app.request('/api/v1/admin/feedback', {
      headers: headers(),
    });
    expect(response.status).toBe(200);
    expect((await body(response)).items).toEqual([]);
  });
});

describe('术语知识库管理接口', () => {
  it('未带 Token 时拒绝访问术语库', async () => {
    const response = await ctx.app.request('/api/v1/admin/glossary');
    expect(response.status).toBe(401);
  });

  it('完成术语的增删改查、校验与提示词预览', async () => {
    const created = await ctx.app.request('/api/v1/admin/glossary', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        standardName: 'CQ',
        aliases: ['变更请求'],
        definition: '变更请求单，用于线上变更审批',
        usageScenarios: '上线前提交',
        examples: ['这个改动先提个 CQ'],
        misconceptions: '不是客服工单',
        department: '研发效能',
        timeliness: 'long_term',
        sensitivity: 'team',
        docLinks: ['https://docs.example.com/cq'],
        promptPriority: 90,
      }),
    });
    expect(created.status).toBe(200);
    const createdBody = await body(created);
    expect(createdBody.term.standardName).toBe('CQ');
    expect(createdBody.term.aliases).toEqual(['变更请求']);

    const listed = await ctx.app.request(
      '/api/v1/admin/glossary?query=CQ&sort=priority',
      { headers: headers() },
    );
    const listedBody = await body(listed);
    expect(listedBody.total).toBe(1);
    expect(listedBody.terms[0].id).toBe(createdBody.term.id);

    const stats = await body(
      await ctx.app.request('/api/v1/admin/glossary/stats', {
        headers: headers(),
      }),
    );
    expect(stats.stats.total).toBe(1);

    const validation = await body(
      await ctx.app.request('/api/v1/admin/glossary/validate', {
        headers: headers(),
      }),
    );
    expect(validation.report.checked).toBe(1);

    const preview = await body(
      await ctx.app.request('/api/v1/admin/glossary/prompt-preview?limit=5', {
        headers: headers(),
      }),
    );
    expect(preview.prompt).toContain('企业术语知识库');
    expect(preview.terms).toHaveLength(1);

    const updated = await ctx.app.request(
      `/api/v1/admin/glossary/${createdBody.term.id}`,
      {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify({ sensitivity: 'sensitive', promptPriority: 10 }),
      },
    );
    expect(updated.status).toBe(200);
    expect((await body(updated)).term.sensitivity).toBe('sensitive');

    const audit = await ctx.center.listAuditLogs(50);
    const entries = audit.filter((item) => item.actionType === 'UPDATE_GLOSSARY');
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(entries)).not.toContain('变更请求单，用于线上变更审批');
    expect(entries[0]?.afterSnapshot).toMatchObject({ action: 'update' });

    const removed = await ctx.app.request(
      `/api/v1/admin/glossary/${createdBody.term.id}`,
      { method: 'DELETE', headers: headers() },
    );
    expect(removed.status).toBe(200);
    expect((await body(removed)).removed).toBe(true);

    const missing = await ctx.app.request(
      `/api/v1/admin/glossary/${createdBody.term.id}`,
      { headers: headers() },
    );
    expect(missing.status).toBe(404);
  });

  it('重复名称返回 409，非法枚举返回 400', async () => {
    const payload = {
      standardName: 'PB 系统',
      definition: '价格配置后台',
    };
    const first = await ctx.app.request('/api/v1/admin/glossary', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(200);

    const duplicate = await ctx.app.request('/api/v1/admin/glossary', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload),
    });
    expect(duplicate.status).toBe(409);

    const invalid = await ctx.app.request('/api/v1/admin/glossary', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        standardName: '非法时效',
        definition: '测试',
        timeliness: 'forever',
      }),
    });
    expect(invalid.status).toBe(400);
  });

  it('紧急静音审计快照保留完整群激活配置', () => {
    const snapshot = policySnapshot(
      createDefaultBystanderPolicy('cid-dev', {
        activationEnabled: true,
        activationTtlSeconds: 420,
        activationShadowMode: true,
      }),
    );
    expect(snapshot).toMatchObject({
      qaModeEnabled: false,
      activationEnabled: true,
      activationTtlSeconds: 420,
      activationConfidence: 0.7,
      activationModelRole: 'proactive',
      activationShadowMode: true,
    });
  });

  it('ReAct 轨迹员工字段在定时任务或非员工类型时附带员工名称括号', () => {
    expect(
      formatTraceSenderNick({
        senderNick: '定时任务',
        source: 'scheduled_task',
        employeeName: 'Alice',
      }),
    ).toBe('定时任务（Alice）');
    expect(
      formatTraceSenderNick({
        senderNick: '定时任务（Alice）',
        source: 'scheduled_task',
        employeeName: 'Alice',
      }),
    ).toBe('定时任务（Alice）');
    expect(
      formatTraceSenderNick({
        senderNick: 'Alice',
      }),
    ).toBe('Alice');

    const collector = new TraceCollector(() => NOW);
    const trace = collector.build({
      message: {
        messageId: 'scheduled_1',
        conversationId: 'cid-1',
        conversationType: '1',
        senderStaffId: '013526256623740528',
        senderNick: '定时任务',
        isAtBot: true,
        text: '每日AI新闻',
        rawPayload: {
          source: 'scheduled_task',
          creatorNick: 'Alice',
        },
        timestamp: NOW,
      },
      result: {
        answer: '今日新闻',
        reasoning: '',
        usage: { totalTokens: 100, steps: 1, durationMs: 500 },
      },
      proactive: true,
    });
    expect(trace.senderNick).toBe('定时任务（Alice）');
  });
});

describe('安全加固：RBAC、HttpOnly Cookie 会话与反代头校验', () => {
  const buildHardenedApp = async (extra?: {
    authToken?: string;
    viewerToken?: string;
    trustActorHeader?: boolean;
    trustProxy?: boolean;
    allowedOrigins?: string[];
    sso?: NonNullable<Parameters<typeof createAdminApp>[0]['sso']>;
    now?: () => number;
    sessionTtlMs?: number;
    nodeEnv?: string;
    allowInsecure?: boolean;
    loginRateLimit?: { maxAttempts?: number; windowMs?: number };
  }) => {
    const auditStore = new MemoryAuditStore();
    const center = new Center({
      defaults: fakeDefaults(),
      store: new MemoryConfigStore(),
      groupPolicies: new MemoryGroupPolicyStore(),
      auditStore,
      initialMcpServers: [LOG_SERVER],
      initialAdminStaffIds: ['admin-001'],
      initialDwsCliEnabled: true,
      initialWebSearchEnabled: true,
      now: () => NOW,
    });
    await center.init();
    const metrics = new MetricsRegistry();
    const app = createAdminApp({
      configCenter: center,
      traces: new FakeTraces(),
      groups: new FakeGroups(),
      glossary: new FakeGlossary(),
      mcp: {
        status: () => [],
        applyServers: async () => undefined,
      },
      authToken: extra?.authToken ?? TOKEN,
      ...(extra?.viewerToken ? { viewerToken: extra.viewerToken } : {}),
      ...(extra?.trustActorHeader !== undefined
        ? { trustActorHeader: extra.trustActorHeader }
        : {}),
      ...(extra?.trustProxy !== undefined ? { trustProxy: extra.trustProxy } : {}),
      ...(extra?.allowedOrigins ? { allowedOrigins: extra.allowedOrigins } : {}),
      ...(extra?.sso ? { sso: extra.sso } : {}),
      ...(extra?.now ? { now: extra.now } : {}),
      ...(extra?.sessionTtlMs ? { sessionTtlMs: extra.sessionTtlMs } : {}),
      ...(extra?.nodeEnv !== undefined ? { nodeEnv: extra.nodeEnv } : {}),
      ...(extra?.allowInsecure !== undefined
        ? { allowInsecure: extra.allowInsecure }
        : {}),
      ...(extra?.loginRateLimit ? { loginRateLimit: extra.loginRateLimit } : {}),
      metrics,
    });
    return { app, auditStore, metrics };
  };

  it('禁止 REST 与 /metrics 接受 ?token= 查询参数鉴权', async () => {
    const adminRes = await ctx.app.request(
      `/api/v1/admin/config/llm?token=${TOKEN}`,
    );
    expect(adminRes.status).toBe(401);

    const metricsRes = await ctx.app.request(`/metrics?token=${TOKEN}`);
    expect(metricsRes.status).toBe(401);
  });

  it('ADMIN_VIEWER_TOKEN 只允许只读 GET，写入操作返回 403', async () => {
    const { app } = await buildHardenedApp({ viewerToken: 'viewer-readonly' });
    const readRes = await app.request('/api/v1/admin/config/llm', {
      headers: { authorization: 'Bearer viewer-readonly' },
    });
    expect(readRes.status).toBe(200);

    const metricsRes = await app.request('/metrics', {
      headers: { authorization: 'Bearer viewer-readonly' },
    });
    expect(metricsRes.status).toBe(200);

    const writeRes = await app.request('/api/v1/admin/config/llm', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer viewer-readonly',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ temperature: 0.2 }),
    });
    expect(writeRes.status).toBe(403);
  });

  it('支持 HMAC HttpOnly Cookie 会话登录/校验/失效/登出并拒绝篡改 Cookie', async () => {
    let clock = NOW;
    const { app } = await buildHardenedApp({
      viewerToken: 'viewer-token',
      now: () => clock,
      sessionTtlMs: 60_000,
    });

    const initialStatus = await body(await app.request('/api/v1/auth/session'));
    expect(initialStatus).toMatchObject({
      ok: true,
      authRequired: true,
      authenticated: false,
      role: null,
    });

    const badLogin = await app.request('/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'wrong' }),
    });
    expect(badLogin.status).toBe(401);

    const adminLogin = await app.request('/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(adminLogin.status).toBe(200);
    const setCookie = adminLogin.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('anthys_admin_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const cookiePair = setCookie.split(';')[0]!;
    const authedGet = await app.request('/api/v1/admin/config/llm', {
      headers: { cookie: cookiePair },
    });
    expect(authedGet.status).toBe(200);

    const authedMetrics = await app.request('/metrics', {
      headers: { cookie: cookiePair },
    });
    expect(authedMetrics.status).toBe(200);

    const viewerLogin = await app.request('/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'viewer-token' }),
    });
    const viewerCookie = (viewerLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
    const viewerPut = await app.request('/api/v1/admin/config/llm', {
      method: 'PUT',
      headers: {
        cookie: viewerCookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ temperature: 0.1 }),
    });
    expect(viewerPut.status).toBe(403);

    const tampered = `${cookiePair.slice(0, -4)}0000`;
    expect(
      (
        await app.request('/api/v1/admin/config/llm', {
          headers: { cookie: tampered },
        })
      ).status,
    ).toBe(401);

    clock += 120_000;
    expect(
      (
        await app.request('/api/v1/admin/config/llm', {
          headers: { cookie: cookiePair },
        })
      ).status,
    ).toBe(401);

    const logout = await app.request('/api/v1/auth/session', {
      method: 'DELETE',
    });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('仅配置 viewerToken 时拒绝离线伪造的 admin 角色 Cookie（H1）', async () => {
    const { app } = await buildHardenedApp({
      authToken: '',
      viewerToken: 'viewer-only',
      now: () => NOW,
    });
    // 攻击者已知 viewerToken，可离线推导签名密钥并伪造任意角色会话
    const sessionKey = createHash('sha256')
      .update('anthys-admin-session-v1::viewer-only')
      .digest();
    const expiresAtMs = NOW + 60_000;
    const forge = (role: string): string => {
      const payload = `${role}.${expiresAtMs}`;
      const sig = createHmac('sha256', sessionKey).update(payload).digest('hex');
      return `anthys_admin_session=${encodeURIComponent(`${payload}.${sig}`)}`;
    };

    const adminRes = await app.request('/api/v1/admin/config/llm', {
      headers: { cookie: forge('admin') },
    });
    expect(adminRes.status).toBe(401);

    // 同密钥伪造的 viewer 角色仍有效，但只读
    const viewerGet = await app.request('/api/v1/admin/config/llm', {
      headers: { cookie: forge('viewer') },
    });
    expect(viewerGet.status).toBe(200);
    const viewerPut = await app.request('/api/v1/admin/config/llm', {
      method: 'PUT',
      headers: { cookie: forge('viewer'), 'content-type': 'application/json' },
      body: JSON.stringify({ temperature: 0.1 }),
    });
    expect(viewerPut.status).toBe(403);
  });

  it('默认忽略伪造的 x-admin-staff-id，仅 trustActorHeader=true 时采信', async () => {
    const untrusted = await buildHardenedApp();
    const res1 = await untrusted.app.request('/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        'x-admin-staff-id': 'spoofed-staff',
      },
      body: JSON.stringify({ webSearchEnabled: false }),
    });
    expect(res1.status).toBe(200);
    expect(untrusted.auditStore.entries[0]?.adminStaffId).toBe('web-console');

    const trusted = await buildHardenedApp({ trustActorHeader: true });
    const res2 = await trusted.app.request('/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        'x-admin-staff-id': 'trusted-staff',
      },
      body: JSON.stringify({ webSearchEnabled: false }),
    });
    expect(res2.status).toBe(200);
    expect(trusted.auditStore.entries[0]?.adminStaffId).toBe('trusted-staff');
  });

  it('生产环境未配置 Token 且未显式放行时拒绝启动（fail-closed）', async () => {
    await expect(
      buildHardenedApp({ authToken: '', nodeEnv: 'production' }),
    ).rejects.toThrow(/生产环境必须配置 ADMIN_API_TOKEN/);
  });

  it('生产环境显式 ADMIN_ALLOW_INSECURE=true 时允许开放访问', async () => {
    const { app } = await buildHardenedApp({
      authToken: '',
      nodeEnv: 'production',
      allowInsecure: true,
    });
    const res = await app.request('/api/v1/auth/session', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({ authRequired: false, role: 'admin' });
  });

  it('生产环境配置 Token 后正常启动并可登录', async () => {
    const { app } = await buildHardenedApp({ nodeEnv: 'production' });
    const res = await app.request('/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.status).toBe(200);
  });

  it('非生产环境未配置 Token 仍开放访问（本地开发）', async () => {
    const { app } = await buildHardenedApp({
      authToken: '',
      nodeEnv: 'development',
    });
    const res = await app.request('/api/v1/auth/session', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({ authRequired: false });
  });

  it('登录失败按 IP 限流：trustProxy=true 时按 XFF 分桶，超过阈值返回 429', async () => {
    const { app } = await buildHardenedApp({
      trustProxy: true,
      loginRateLimit: { maxAttempts: 3, windowMs: 60_000 },
    });
    const badLogin = (ip: string) =>
      app.request('/api/v1/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ token: 'wrong' }),
      });
    for (let i = 0; i < 3; i += 1) {
      expect((await badLogin('1.2.3.4')).status).toBe(401);
    }
    const blocked = await badLogin('1.2.3.4');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    // 即便携带正确 Token，被限流的 IP 仍拒绝
    const blockedGood = await app.request('/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(blockedGood.status).toBe(429);
    // 其他 IP 不受影响
    const otherIp = await app.request('/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '5.6.7.8' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(otherIp.status).toBe(200);
  });

  it('登录成功清零该 IP 的失败计数', async () => {
    const { app } = await buildHardenedApp({
      loginRateLimit: { maxAttempts: 3, windowMs: 60_000 },
    });
    const attempt = (token: string) =>
      app.request('/api/v1/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '9.9.9.9' },
        body: JSON.stringify({ token }),
      });
    expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt(TOKEN)).status).toBe(200); // 成功清零
    expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt('wrong')).status).toBe(429);
  });

  it('限流窗口过期后自动恢复', async () => {
    let clock = NOW;
    const { app } = await buildHardenedApp({
      now: () => clock,
      loginRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    });
    const badLogin = () =>
      app.request('/api/v1/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '7.7.7.7' },
        body: JSON.stringify({ token: 'wrong' }),
      });
    expect((await badLogin()).status).toBe(401);
    expect((await badLogin()).status).toBe(401);
    expect((await badLogin()).status).toBe(429);
    clock += 60_001;
    expect((await badLogin()).status).toBe(401);
  });

  it('默认 trustProxy=false 时忽略伪造的 X-Forwarded-For，防止绕过限流', async () => {
    const { app } = await buildHardenedApp({
      loginRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    });
    const spoofed = (ip: string) =>
      app.request('/api/v1/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ token: 'wrong' }),
      });
    expect((await spoofed('10.0.0.1')).status).toBe(401);
    expect((await spoofed('10.0.0.2')).status).toBe(401);
    expect((await spoofed('10.0.0.3')).status).toBe(429);
  });

  it('Cookie 会话拒绝跨源写请求（CSRF Origin 校验），并支持 logout-all 全员吊销', async () => {
    let clock = NOW;
    const { app } = await buildHardenedApp({
      now: () => clock,
    });
    const loginRes = await app.request('http://console.local/api/v1/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const csrfBlocked = await app.request('http://console.local/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: {
        cookie,
        origin: 'https://evil.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ webSearchEnabled: false }),
    });
    expect(csrfBlocked.status).toBe(403);

    const sameOriginOk = await app.request('http://console.local/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: {
        cookie,
        origin: 'http://console.local',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ webSearchEnabled: false }),
    });
    expect(sameOriginOk.status).toBe(200);

    clock += 1000;
    const revokeRes = await app.request('http://console.local/api/v1/auth/logout-all', {
      method: 'POST',
      headers: { cookie, origin: 'http://console.local' },
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await app.request('http://console.local/api/v1/admin/config/llm', {
      headers: { cookie },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('SSO 登录后按 RBAC 角色约束写入范围，并写入真实 staffId 审计', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('userAccessToken')) {
        return new Response(JSON.stringify({ accessToken: 'uat' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ unionId: 'staff-ed', nick: '知识编辑' }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const { app, auditStore } = await buildHardenedApp({
      sso: {
        enabled: true,
        clientId: 'sso-cid',
        clientSecret: 'sso-sec',
        callbackUrl: 'http://console.local/api/v1/auth/dingtalk/callback',
        editorStaffIds: ['staff-ed'],
        viewerStaffIds: [],
        groupAdminMap: {},
        fetchImpl: fetchMock,
      },
    });
    const loginRes = await app.request('http://console.local/api/v1/auth/dingtalk/login?format=json');
    const { state } = (await loginRes.json()) as { state: string };
    const cbRes = await app.request(
      `http://console.local/api/v1/auth/dingtalk/callback?authCode=code1&state=${encodeURIComponent(state)}&format=json`,
    );
    expect(cbRes.status).toBe(200);
    const cookie = (cbRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // editor 不能改全局钉钉系统配置
    const forbiddenSystemWrite = await app.request('http://console.local/api/v1/admin/config/dingtalk', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ webSearchEnabled: false }),
    });
    expect(forbiddenSystemWrite.status).toBe(403);

    // editor 可以更新术语知识库且审计记录真实 staffId
    const allowedGlossaryWrite = await app.request('http://console.local/api/v1/admin/glossary', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ standardName: 'GMV', definition: '成交总额' }),
    });
    expect(allowedGlossaryWrite.status).toBe(200);
    expect(auditStore.entries[0]?.adminStaffId).toBe('staff-ed');
  });
});

describe('可观测性增强：规划器/子代理轨迹与缓存命中指标', () => {
  it('TraceCollector 与 recordStreamEventMetrics 正确记录子代理、规划器与 cachedTokens', () => {
    let clock = NOW;
    const collector = new TraceCollector(() => clock);
    const metrics = new MetricsRegistry();

    const events = [
      {
        type: 'plan' as const,
        items: [
          { id: 's1', text: '检索日志', status: 'running' as const },
          { id: 's2', text: '总结输出', status: 'pending' as const },
        ],
        initial: true,
        durationMs: 320,
        tokens: 88,
      },
      {
        type: 'tool_start' as const,
        toolName: 'delegate_research',
        args: { task: '调查近期超时原因' },
      },
      {
        type: 'tool_end' as const,
        toolName: 'delegate_research',
        summary: '已收集 3 条错误',
        isError: false,
        durationMs: 450,
        traces: [
          {
            kind: 'subagent' as const,
            name: 'delegate_research',
            steps: 2,
            tokens: 180,
            durationMs: 440,
          },
        ],
      },
      {
        type: 'completed' as const,
        usage: {
          totalTokens: 500,
          steps: 2,
          durationMs: 900,
          cachedTokens: 64,
        },
      },
    ];

    for (const ev of events) {
      collector.handle(ev);
      recordStreamEventMetrics(metrics, ev);
      clock += 100;
    }

    const record = collector.build({
      message: {
        messageId: 'm-obs-1',
        conversationId: 'cid-1',
        conversationType: '1',
        senderStaffId: 'u-1',
        senderNick: '张三',
        isAtBot: true,
        text: '分析超时原因',
        rawPayload: {},
        timestamp: NOW,
      },
      result: {
        answer: '分析完成',
        reasoning: '',
        usage: { totalTokens: 500, steps: 2, durationMs: 900 },
      },
      proactive: false,
    });

    expect(record.steps[0]).toMatchObject({
      type: 'plan',
      durationMs: 320,
      subTraces: [
        { kind: 'planner', name: 'planner', steps: 2, tokens: 88, durationMs: 320 },
      ],
    });
    expect(record.steps[1]).toMatchObject({
      type: 'subagent',
      toolName: 'delegate_research',
      durationMs: 450,
      subTraces: [
        {
          kind: 'subagent',
          name: 'delegate_research',
          steps: 2,
          tokens: 180,
          durationMs: 440,
        },
      ],
    });

    expect(metrics.get('agent_planner_runs_total')).toBe(1);
    expect(
      metrics.get('agent_subagent_calls_total', { name: 'delegate_research' }),
    ).toBe(1);
    expect(metrics.get('agent_cached_tokens_total')).toBe(64);
    expect(metrics.get('agent_tokens_total')).toBe(500);
  });
});

describe('数字入参校验', () => {
  it('拒绝空串、布尔、数组等可被 Number 强转为 0 的非法值', () => {
    expect(readNumber({ activationConfidence: 0.7 }, 'activationConfidence')).toBe(0.7);
    expect(readNumber({ activationTtlSeconds: '300' }, 'activationTtlSeconds')).toBe(300);
    expect(readNumber({}, 'activationConfidence')).toBeUndefined();
    for (const value of ['', true, false, [], [0.9], {}]) {
      expect(() => readNumber({ activationConfidence: value }, 'activationConfidence')).toThrow(
        '必须是数字',
      );
    }
  });
});

describe('群激活运行态与全局默认策略接口', () => {
  it('未配置 activationRegistry 时 GET /groups 省略 runtime，运行态端点返回 501', async () => {
    const groupsRes = await ctx.app.request('/api/v1/admin/groups', {
      headers: headers(),
    });
    const groupsBody = await body(groupsRes);
    expect(groupsBody.groups[0].activationRuntime).toBeUndefined();

    const getRes = await ctx.app.request(
      '/api/v1/admin/groups/cid-dev/activation',
      { headers: headers() },
    );
    expect(getRes.status).toBe(501);

    const closeRes = await ctx.app.request(
      '/api/v1/admin/groups/cid-dev/activation/close',
      { method: 'POST', headers: headers() },
    );
    expect(closeRes.status).toBe(501);
  });

  it('配置 activationRegistry 后返回群激活运行态、支持手动关闭及 PUT /groups/default-policy', async () => {
    let nowMs = NOW;
    const auditStore = new MemoryAuditStore();
    const center = new Center({
      defaults: fakeDefaults(),
      store: new MemoryConfigStore(),
      groupPolicies: new MemoryGroupPolicyStore(),
      auditStore,
      initialMcpServers: [LOG_SERVER],
      initialAdminStaffIds: ['admin-001'],
      initialDwsCliEnabled: true,
      initialWebSearchEnabled: true,
      now: () => nowMs,
    });
    await center.init();

    const registry = new GroupActivationRegistry({
      sharedState: new MemorySharedStateStore(() => nowMs),
      now: () => nowMs,
    });
    const decisionLog = new ActivationDecisionLog();
    decisionLog.record({
      at: nowMs - 2_000,
      conversationId: 'cid-dev',
      messageId: 'm-1',
      senderNick: '张三',
      messageSnippet: '昨天那条报错还在吗',
      outcome: 'shadow_mode',
      handled: false,
      shadow: true,
      verdict: {
        directed: true,
        needsReply: true,
        confidence: 0.89,
        intent: 'follow_up',
        reason: '延续上轮话题',
      },
    });
    decisionLog.record({
      at: nowMs - 1_000,
      conversationId: 'cid-dev',
      messageId: 'm-2',
      senderNick: '李四',
      messageSnippet: '中午吃啥',
      outcome: 'not_directed',
      handled: false,
      shadow: false,
      verdict: {
        directed: false,
        needsReply: false,
        confidence: 0.96,
        intent: 'side_chat',
        reason: '成员间闲聊',
      },
    });
    await registry.touch(
      'cid-dev',
      { source: 'at', senderNick: '张三', senderStaffId: 'u-1' },
      300,
    );
    await registry.recordReply(
      'cid-dev',
      { ttlSeconds: 300 },
      {
        replySnippet: '已查网关日志',
        targetNick: '张三',
        targetStaffId: 'u-1',
      },
    );

    const app = createAdminApp({
      configCenter: center,
      traces: new FakeTraces(),
      groups: new FakeGroups(),
      listeningGroups: () => ['cid-dev'],
      activationRegistry: registry,
      activationDecisions: decisionLog,
      mcp: {
        status: () => [],
        applyServers: async () => undefined,
      },
      authToken: TOKEN,
      now: () => nowMs,
    });

    const groupsRes = await app.request('/api/v1/admin/groups', {
      headers: headers(),
    });
    expect(groupsRes.status).toBe(200);
    const groupsBody = await body(groupsRes);
    expect(groupsBody.groups[0].activationRuntime).toMatchObject({
      active: true,
      remainingSeconds: 300,
      replyCount: 1,
      lastAtSenderNick: '张三',
      lastTargetNick: '张三',
      lastTrigger: 'reply',
    });
    expect(groupsBody.groups[1].activationRuntime).toMatchObject({
      active: false,
      remainingSeconds: 0,
      replyCount: 0,
      lastTrigger: null,
    });

    nowMs += 30_000;
    const singleRes = await app.request(
      '/api/v1/admin/groups/cid-dev/activation?limit=1',
      { headers: headers() },
    );
    expect(singleRes.status).toBe(200);
    const singleBody = await body(singleRes);
    expect(singleBody.conversationId).toBe('cid-dev');
    expect(singleBody.runtime.remainingSeconds).toBe(270);
    expect(singleBody.recentDecisions).toHaveLength(1);
    expect(singleBody.recentDecisions[0]).toMatchObject({
      messageId: 'm-2',
      outcome: 'not_directed',
    });

    const closeRes = await app.request(
      '/api/v1/admin/groups/cid-dev/activation/close',
      { method: 'POST', headers: headers() },
    );
    expect(closeRes.status).toBe(200);
    const closeBody = await body(closeRes);
    expect(closeBody.closed).toBe(true);
    expect(closeBody.runtime.active).toBe(false);

    const closeAgain = await app.request(
      '/api/v1/admin/groups/cid-dev/activation/close',
      { method: 'POST', headers: headers() },
    );
    expect(closeAgain.status).toBe(200);
    expect((await body(closeAgain)).closed).toBe(false);

    const badDefault = await app.request('/api/v1/admin/groups/default-policy', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ activationModelRole: 'cheap' }),
    });
    expect(badDefault.status).toBe(400);

    const updateDefault = await app.request('/api/v1/admin/groups/default-policy', {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({
        cooldownSeconds: 240,
        activationEnabled: true,
        activationTtlSeconds: 600,
        activationModelRole: 'default',
        activationShadowMode: true,
      }),
    });
    expect(updateDefault.status).toBe(200);
    const defaultBody = await body(updateDefault);
    expect(defaultBody.defaults).toMatchObject({
      cooldownSeconds: 240,
      activationEnabled: true,
      activationTtlSeconds: 600,
      activationModelRole: 'default',
      activationShadowMode: true,
    });
    const audits = await center.listAuditLogs(10);
    expect(
      audits.filter((item) => item.actionType === 'UPDATE_GROUP_POLICY').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('POST /groups/sync-directory 同步目录后触发 onGroupDirectorySynced 回调', async () => {
    let syncedCount = 0;
    const syncApp = createAdminApp({
      configCenter: ctx.center,
      traces: ctx.traces,
      groups: {
        listGroups: async () => [],
        syncFromDws: async () => ({
          total: 2,
          created: 1,
          updated: 1,
          unchanged: 0,
          withBots: 2,
          syncedAt: new Date().toISOString(),
        }),
      },
      onGroupDirectorySynced: () => {
        syncedCount += 1;
      },
      mcp: {
        status: () => [],
        applyServers: async () => undefined,
      },
    });

    const res = await syncApp.request('/api/v1/admin/groups/sync-directory', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ includeBots: true }),
    });
    expect(res.status).toBe(200);
    expect(syncedCount).toBe(1);
  });

  it('GET /bots, GET /usage/departments (JSON/CSV), and /metrics histograms work cleanly', async () => {
    const { MetricsRegistry } = await import('./metrics.js');
    const { DepartmentBilling } = await import('../billing/DepartmentBilling.js');
    const registry = new MetricsRegistry();
    registry.observe('agent_turn_duration_seconds', 0.42, { proactive: 'false' }, [0.5, 1]);

    const billing = new DepartmentBilling({
      staffDepartments: { u1: '平台研发部' },
    });

    const enterpriseApp = createAdminApp({
      configCenter: ctx.center,
      traces: ctx.traces,
      groups: { listGroups: async () => [] },
      mcp: { status: () => [], applyServers: async () => undefined },
      metrics: registry,
      bots: {
        list: () => [{ id: 'hr-bot', name: 'HR 助手', running: true }],
      },
      usage: {
        summary: async () => ({
          sinceMs: 0,
          totalTokens: 1200,
          totalInputTokens: 800,
          totalOutputTokens: 400,
          totalTurns: 2,
          totalCostMicros: 500_000,
          pricedTurns: 2,
          byUser: [
            {
              key: 'u1',
              label: '张三',
              turns: 2,
              tokens: 1200,
              costMicros: 500_000,
            },
          ],
          byConversation: [],
          byModel: [],
          byWorker: [],
          byJobKind: [],
        }),
        departmentSummary: async () =>
          billing.summarize({
            sinceMs: 0,
            totalTokens: 1200,
            totalInputTokens: 800,
            totalOutputTokens: 400,
            totalTurns: 2,
            totalCostMicros: 500_000,
            pricedTurns: 2,
            byUser: [
              {
                key: 'u1',
                label: '张三',
                turns: 2,
                tokens: 1200,
                costMicros: 500_000,
              },
            ],
            byConversation: [],
            byModel: [],
            byWorker: [],
            byJobKind: [],
          }),
      },
    });

    const botsRes = await enterpriseApp.request('/api/v1/admin/bots', {
      headers: headers(),
    });
    expect(botsRes.status).toBe(200);
    expect(await body(botsRes)).toMatchObject({
      ok: true,
      bots: [{ id: 'hr-bot', name: 'HR 助手', running: true }],
    });

    const deptJsonRes = await enterpriseApp.request('/api/v1/admin/usage/departments', {
      headers: headers(),
    });
    expect(deptJsonRes.status).toBe(200);
    expect(await body(deptJsonRes)).toMatchObject({
      ok: true,
      departments: [{ department: '平台研发部', tokens: 1200 }],
    });

    const deptCsvRes = await enterpriseApp.request(
      '/api/v1/admin/usage/departments?format=csv',
      { headers: headers() },
    );
    expect(deptCsvRes.status).toBe(200);
    expect(deptCsvRes.headers.get('content-type')).toContain('text/csv');
    expect(await deptCsvRes.text()).toContain('"平台研发部",2,1200,0.5000');

    const metricsRes = await enterpriseApp.request('/metrics', {
      headers: headers(),
    });
    expect(metricsRes.status).toBe(200);
    expect(await metricsRes.text()).toContain('agent_turn_duration_seconds_bucket');
  });
});
