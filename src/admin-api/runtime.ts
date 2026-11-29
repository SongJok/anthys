import { randomUUID } from 'node:crypto';
import type { McpClientPool, McpPoolLogger } from '../tools/mcp/McpClientPool.js';
import type {
  GroupBystanderPolicy,
  McpAdminPort,
  McpServerStatusView,
  McpServerTestResult,
  ReActTraceRecord,
  ReActTraceStep,
} from '../types/admin-and-console.js';
import type { EnterpriseMcpServerConfig } from '../types/mcp-and-sandbox.js';
import type {
  AgentStreamEvent,
  InboundMessage,
  RunResult,
} from '../types/core.js';
import { normalizeActivationPolicy } from '../types/bystander-and-memory.js';

/** McpClientPool 适配为 ChatOps / Web 共用的管控端口 */
export function createMcpAdminPort(
  getPool: () => McpClientPool | null,
  logger?: McpPoolLogger,
): McpAdminPort {
  const requirePool = (): McpClientPool => {
    const pool = getPool();
    if (!pool) throw new Error('MCP 连接池未初始化');
    return pool;
  };

  return {
    status(): McpServerStatusView[] {
      const pool = getPool();
      if (!pool) return [];
      return pool.status().map((server) => ({
        id: server.id,
        name: server.name,
        enabled: server.enabled,
        connected: server.connected,
        toolCount: server.toolCount,
        lastError: server.lastError,
        ...(server.source ? { source: server.source } : {}),
        ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      }));
    },
    healthCheck: async () => {
      const pool = getPool();
      if (!pool) return [];
      return pool.healthCheck();
    },
    reloadServer: async (serverId) => {
      try {
        return (await requirePool().reloadServer(serverId)).map((tool) => ({
          serverId: tool.serverId,
          originalName: tool.originalName,
          namespacedName: tool.namespacedName,
          description: tool.description,
        }));
      } catch (error) {
        logger?.warn?.(
          {
            serverId,
            error: error instanceof Error ? error.message : String(error),
          },
          'mcp reload failed',
        );
        throw error;
      }
    },
    applyServers: async (servers: EnterpriseMcpServerConfig[]) => {
      const tools = await requirePool().applyServers(servers);
      return tools.map((tool) => ({
        serverId: tool.serverId,
        originalName: tool.originalName,
        namespacedName: tool.namespacedName,
        description: tool.description,
      }));
    },
    testServer: async (serverId: string): Promise<McpServerTestResult> => {
      const startedAt = Date.now();
      try {
        const tools = await requirePool().reloadServer(serverId);
        return {
          serverId,
          ok: true,
          latencyMs: Date.now() - startedAt,
          tools: tools.map((tool) => ({
            name: tool.originalName,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        };
      } catch (error) {
        return {
          serverId,
          ok: false,
          latencyMs: Date.now() - startedAt,
          tools: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

interface OpenToolStep {
  step: ReActTraceStep;
  startedAt: number;
}

const NON_EMPLOYEE_LABELS = new Set([
  '定时任务',
  '群定时播报',
  '后台任务',
  '卡片用户',
  '管理员',
  '管理控制台',
  '静默调查',
  '系统任务',
]);

const SOURCE_TYPE_LABELS: Record<string, string> = {
  scheduled_task: '定时任务',
  agent_job: '后台任务',
  card_action: '卡片用户',
};

export function isNonEmployeeTraceLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (NON_EMPLOYEE_LABELS.has(trimmed)) return true;
  const wrapped = trimmed.match(/^([^（(]+)[（(].*[)）]$/u);
  return Boolean(wrapped?.[1] && NON_EMPLOYEE_LABELS.has(wrapped[1].trim()));
}

/**
 * 定时任务或非员工触发类型统一在括号内附上员工名称，例如：定时任务（Joony）。
 */
export function formatTraceSenderNick(input: {
  senderNick: string;
  source?: string;
  employeeName?: string;
}): string {
  const rawNick = input.senderNick.trim();
  const sourceLabel = input.source ? SOURCE_TYPE_LABELS[input.source] : undefined;
  const existingWrapped = rawNick.match(/^([^（(]+)[（(]([^（）()]+)[)）]$/u);
  if (
    existingWrapped?.[1] &&
    NON_EMPLOYEE_LABELS.has(existingWrapped[1].trim()) &&
    existingWrapped[2]?.trim()
  ) {
    return `${existingWrapped[1].trim()}（${existingWrapped[2].trim()}）`;
  }

  const employee =
    input.employeeName?.trim() && !isNonEmployeeTraceLabel(input.employeeName)
      ? input.employeeName.trim()
      : !isNonEmployeeTraceLabel(rawNick)
        ? rawNick
        : '';

  if (NON_EMPLOYEE_LABELS.has(rawNick)) {
    return employee ? `${rawNick}（${employee}）` : rawNick;
  }
  if (sourceLabel) {
    return employee ? `${sourceLabel}（${employee}）` : sourceLabel;
  }
  return rawNick;
}

/**
 * 把 AgentStreamEvent 流累积成一条 ReAct 轨迹：
 * 原生思维链片段合并为 reasoning 步骤，工具调用记录入参/耗时/输出，
 * 最终答案单列 answer 步骤，供 Web 审计大盘与管理员 ChatOps 复盘。
 */
export class TraceCollector {
  private readonly steps: ReActTraceStep[] = [];
  private readonly openTools: OpenToolStep[] = [];
  private reasoningBuffer = '';
  private reasoningText = '';
  private narrationBuffer = '';
  private answerBuffer = '';
  private totalTokens = 0;
  private stepCount = 0;
  private durationMs = 0;
  private errorMessage?: string;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  public handle(event: AgentStreamEvent): void {
    switch (event.type) {
      case 'reasoning_delta':
        this.reasoningBuffer += event.content;
        this.reasoningText += event.content;
        return;
      case 'narration_delta':
        this.narrationBuffer += event.content;
        return;
      case 'answer_reset':
        if (event.narration.trim()) {
          this.flushReasoning();
          this.narrationBuffer += event.narration;
          this.flushNarration();
        }
        this.answerBuffer = '';
        return;
      case 'plan': {
        this.flushReasoning();
        this.steps.push({
          index: this.steps.length,
          type: 'plan',
          content: event.items
            .map((item) => `- [${item.status}] ${item.text}`)
            .join('\n'),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          ...(event.initial || event.tokens !== undefined
            ? {
                subTraces: [
                  {
                    kind: 'planner',
                    name: 'planner',
                    steps: event.items.length,
                    tokens: event.tokens ?? 0,
                    durationMs: event.durationMs ?? 0,
                  },
                ],
              }
            : {}),
        });
        return;
      }
      case 'citation': {
        this.flushReasoning();
        for (const citation of event.citations) {
          this.steps.push({
            index: this.steps.length,
            type: 'citation',
            content: `${citation.index}. ${citation.title}${citation.url ? ` ${citation.url}` : ''}`,
          });
        }
        return;
      }
      case 'tool_start': {
        this.flushReasoning();
        const isSubagentTool =
          event.toolName === 'delegate_research' ||
          event.toolName === 'dispatch_worker';
        const step: ReActTraceStep = {
          index: this.steps.length,
          type: isSubagentTool
            ? 'subagent'
            : event.toolName.startsWith('sandbox_')
              ? 'sandbox'
              : 'tool',
          toolName: event.toolName,
          arguments: event.args,
        };
        this.steps.push(step);
        this.openTools.push({ step, startedAt: this.now() });
        return;
      }
      case 'tool_end': {
        const open = [...this.openTools]
          .reverse()
          .find(
            (item) =>
              item.step.toolName === event.toolName &&
              item.step.durationMs === undefined,
          );
        if (open) {
          open.step.durationMs =
            event.durationMs ?? this.now() - open.startedAt;
          open.step.output = event.summary;
          open.step.isError = event.isError;
          if (event.traces?.length) {
            open.step.subTraces = event.traces;
          }
          this.openTools.splice(this.openTools.indexOf(open), 1);
        }
        this.flushNarration();
        return;
      }
      case 'answer_delta':
        this.answerBuffer += event.content;
        return;
      case 'watchdog':
        this.flushReasoning();
        this.steps.push({
          index: this.steps.length,
          type: 'narration',
          content: `执行保护（${event.code}）：${event.reason}`,
          isError: event.action === 'pause' || event.action === 'cancel',
        });
        return;
      case 'completed':
        this.totalTokens = event.usage.totalTokens;
        this.stepCount = event.usage.steps;
        this.durationMs = event.usage.durationMs;
        return;
      case 'error':
        this.errorMessage = event.message;
        return;
      default:
        return;
    }
  }

  public build(input: {
    message: InboundMessage;
    question?: string;
    result: RunResult;
    proactive: boolean;
  }): ReActTraceRecord {
    this.flushReasoning();
    this.flushNarration();
    const answer = input.result.answer ?? this.answerBuffer;
    if (answer) {
      this.steps.push({
        index: this.steps.length,
        type: 'answer',
        content: answer,
      });
    }
    const reasoning = this.reasoningText || input.result.reasoning;
    const rawSource =
      typeof input.message.rawPayload?.source === 'string'
        ? input.message.rawPayload.source
        : undefined;
    const rawCreatorNick =
      typeof input.message.rawPayload?.creatorNick === 'string'
        ? input.message.rawPayload.creatorNick
        : undefined;
    return {
      id: randomUUID(),
      conversationId: input.message.conversationId,
      messageId: input.message.messageId,
      senderStaffId: input.message.senderStaffId,
      senderNick: formatTraceSenderNick({
        senderNick: input.message.senderNick,
        ...(rawSource ? { source: rawSource } : {}),
        ...(rawCreatorNick ? { employeeName: rawCreatorNick } : {}),
      }),
      conversationType: input.message.conversationType,
      proactive: input.proactive,
      question: input.question ?? input.message.text,
      reasoning,
      steps: this.steps,
      answer,
      totalTokens: this.totalTokens || input.result.usage.totalTokens,
      stepCount: this.stepCount || input.result.usage.steps,
      durationMs: this.durationMs || input.result.usage.durationMs,
      createdAt: new Date(this.now()).toISOString(),
    };
  }

  public getErrorMessage(): string | undefined {
    return this.errorMessage;
  }

  private flushReasoning(): void {
    if (!this.reasoningBuffer.trim()) return;
    this.steps.push({
      index: this.steps.length,
      type: 'reasoning',
      content: this.reasoningBuffer,
    });
    this.reasoningBuffer = '';
  }

  private flushNarration(): void {
    if (!this.narrationBuffer.trim()) return;
    this.steps.push({
      index: this.steps.length,
      type: 'narration',
      content: this.narrationBuffer.trim(),
    });
    this.narrationBuffer = '';
  }
}

/** 紧急静音审计辅助：把策略裁剪成可落库的快照 */
export function policySnapshot(
  policy: GroupBystanderPolicy,
): Record<string, unknown> {
  return {
    conversationId: policy.conversationId,
    bystanderEnabled: policy.bystanderEnabled,
    proactiveReplyEnabled: policy.proactiveReplyEnabled,
    cooldownSeconds: policy.cooldownSeconds,
    confidenceThreshold: policy.confidenceThreshold,
    qaModeEnabled: policy.qaModeEnabled ?? false,
    qaModeExpiresAt: policy.qaModeExpiresAt ?? 0,
    ...normalizeActivationPolicy(policy),
  };
}
