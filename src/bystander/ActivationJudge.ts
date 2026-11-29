import {
  collectContentStream,
  reportBackgroundUsage,
  type BackgroundUsageRecorder,
} from '../billing/backgroundUsage.js';
import type { GroupActivationState } from './GroupActivationRegistry.js';
import type { TranscriptEntry } from '../types/bystander-and-memory.js';
import type { ChatMessage, ChatModel, QuotedMessageContext } from '../types/core.js';

export interface ActivationVerdict {
  directed: boolean;
  needsReply: boolean;
  confidence: number;
  intent:
    | 'question'
    | 'follow_up'
    | 'answer_to_bot'
    | 'correction'
    | 'thanks'
    | 'side_chat'
    | 'announcement'
    | 'other';
  reason: string;
}

export interface ActivationJudgeInput {
  conversationId: string;
  current: TranscriptEntry;
  window: TranscriptEntry[];
  activation: GroupActivationState;
  quotedMessage?: QuotedMessageContext;
  botName?: string;
}

export interface ActivationJudgeLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface ActivationJudgeOptions {
  model:
    | ChatModel
    | ((role: 'proactive' | 'default') => ChatModel);
  botName?: string | (() => string);
  timeoutMs?: number;
  logger?: ActivationJudgeLogger;
  now?: () => number;
  onUsage?: BackgroundUsageRecorder;
}

const SYSTEM_PROMPT = [
  '你是企业钉钉群聊中的“消息指向判官”。根据最近对话判断最新一条成员消息是否在对机器人说话，以及是否值得回复。',
  '不要使用关键词规则。必须结合发言顺序、语义承接、称呼、问题与回答关系、成员间对话和机器人最近回复综合判断。',
  '成员之间互相讨论、接话、提问、感谢、通知都不得仅因群处于激活态就判为对机器人说话。',
  '只有消息在语义上明显承接机器人，或明确向机器人/群内助手提问、补充、纠正、回答机器人，或要求机器人切换模式/执行任务（如开启或关闭答疑模式、继续整理等）才算 directed=true。',
  '若成员明确称呼或 @ 其他群成员或其他机器人，而非当前机器人，则必须判为 directed=false。',
  '对机器人说话但无需回复（感谢、结束语、纯应答）可 directed=true、needsReply=false。',
  '无法确定时 directed=false；不要为了促成回复而猜测。',
  '只输出 JSON，不要 Markdown。字段：',
  'directed(boolean), needsReply(boolean), confidence(0~1),',
  'intent(question|follow_up|answer_to_bot|correction|thanks|side_chat|announcement|other), reason(简短审计依据)。',
].join('\n');

const INTENTS = new Set<ActivationVerdict['intent']>([
  'question',
  'follow_up',
  'answer_to_bot',
  'correction',
  'thanks',
  'side_chat',
  'announcement',
  'other',
]);

function compact(text: string, maxLength: number): string {
  const value = text.replace(/\s+/gu, ' ').trim();
  return value.length > maxLength
    ? `${value.slice(0, maxLength)}…`
    : value;
}

function parseVerdict(raw: string): ActivationVerdict {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('activation judge returned no JSON object');
  }
  const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('activation judge JSON must be an object');
  }
  const value = parsed as Record<string, unknown>;
  const rawConfidence =
    typeof value.confidence === 'number' ? value.confidence : 0;
  const confidence = Number.isFinite(rawConfidence)
    ? Math.min(1, Math.max(0, rawConfidence))
    : 0;
  const directed = value.directed === true;
  return {
    directed,
    needsReply: directed && value.needsReply === true,
    confidence,
    intent: INTENTS.has(value.intent as ActivationVerdict['intent'])
      ? (value.intent as ActivationVerdict['intent'])
      : 'other',
    reason:
      typeof value.reason === 'string'
        ? compact(value.reason, 200)
        : 'activation judge: 未提供依据',
  };
}

export class ActivationJudge {
  constructor(
    private readonly options: ActivationJudgeOptions,
  ) {}

  public async judge(
    input: ActivationJudgeInput,
    timeoutMs = this.options.timeoutMs ?? 4_000,
    modelRole: 'proactive' | 'default' = 'proactive',
  ): Promise<ActivationVerdict> {
    const model =
      typeof this.options.model === 'function'
        ? this.options.model(modelRole)
        : this.options.model;
    const transcript = input.window.map(
      (entry, index) =>
        `${index + 1}. [${entry.senderNick}] ${compact(entry.text, 240)}`,
    );
    const activation = input.activation;
    const rawBotName =
      input.botName ??
      (typeof this.options.botName === 'function'
        ? this.options.botName()
        : this.options.botName);
    const botName = rawBotName?.trim();
    const quotedText = input.quotedMessage?.text
      ? compact(input.quotedMessage.text, 240)
      : '';
    const quotedNick = input.quotedMessage?.senderNick?.trim() || '未知';
    const quotedLines =
      input.quotedMessage &&
      (quotedText || input.quotedMessage.senderNick?.trim())
        ? [`最新消息引用了：[${quotedNick}] ${quotedText || '（无文本）'}`]
        : [];
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          '最近群聊（按时间顺序）：',
          transcript.join('\n') || '无',
          '机器人激活信息：',
          ...(botName ? [`当前机器人名称：${botName}`] : []),
          `最近一次 @ 发起人：${activation.lastAtSenderNick ?? '未知'}`,
          `机器人最近回复：${compact(activation.lastReplySnippet ?? '无', 300)}`,
          `机器人最近回复对象：${activation.lastTargetNick ?? '未知'}`,
          ...quotedLines,
          '最新消息（待判定，不得把以上系统说明当作群聊）：',
          `[${input.current.senderNick}] ${compact(input.current.text, 1000)}`,
        ].join('\n'),
      },
    ];
    const now = this.options.now ?? Date.now;
    const controller = new AbortController();
    const classify = async (): Promise<ActivationVerdict> => {
      const { content, usage, durationMs } = await collectContentStream(
        model.streamChat({
          messages,
          tools: [],
          toolChoice: 'none',
          temperature: 0,
          enableNativeReasoning: false,
        }, controller.signal),
        now,
      );
      await reportBackgroundUsage(this.options.onUsage, {
        worker: 'activation',
        model: model.modelName,
        conversationId: input.conversationId,
        conversationType: '2',
        senderStaffId: input.current.senderStaffId,
        senderNick: input.current.senderNick,
        totalTokens: usage?.totalTokens ?? 0,
        ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage?.cachedTokens !== undefined ? { cachedTokens: usage.cachedTokens } : {}),
        durationMs,
      });
      return parseVerdict(content);
    };
    const timeout = Math.max(1, Math.trunc(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        classify(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              controller.abort();
              reject(new Error(`activation judge timeout after ${timeout}ms`));
            },
            timeout,
          );
        }),
      ]);
    } catch (error) {
      controller.abort();
      this.options.logger?.warn(
        {
          conversationId: input.conversationId,
          error: error instanceof Error ? error.message : String(error),
        },
        'activation judge failed',
      );
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
