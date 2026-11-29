import { spawn as spawnProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { InboundMessage, QuotedMessageContext } from '../types/core.js';

export const DWS_GROUP_MESSAGE_EVENT = 'user_im_message_receive_group_all';

const DEFAULT_SETTLE_MS = 3_000;
const DEFAULT_RESTART_DELAY_MS = 5_000;
const DEFAULT_MAX_RESTART_DELAY_MS = 60_000;
const SEEN_LIMIT = 2_000;
/** 订阅的是群消息，但保险起见丢弃已读/撤回/表情/群变更等动作事件 */
const ACTION_EVENT_MARKERS = [
  'read',
  'recall',
  'reaction',
  'member_',
  'updated',
  'disband',
];

export interface DwsGroupListenerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface DwsGroupChildProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export type DwsGroupSpawn = (
  command: string,
  args: readonly string[],
) => DwsGroupChildProcess;

export interface DwsGroupMessageListenerOptions {
  /** 收到群消息后交给旁听链路，调用方负责落缓冲与三级漏斗 */
  onMessage: (message: InboundMessage) => Promise<void> | void;
  /** 非订阅群发言的归档回调：只落盘归档供群记忆/黑话读取，不进入主动回复漏斗 */
  onTranscript?: (message: InboundMessage) => void;
  binary?: string;
  /** 需要旁听主动回复的群（openConversationId）；不在其中的群只归档、不回复 */
  allowedConversations?: Iterable<string>;
  /** 已被 StreamGateway 处理过的消息直接跳过，可异步查询共享去重状态 */
  shouldIgnore?: (
    messageId: string,
  ) => Promise<boolean> | boolean;
  /** 与 Stream 共用业务 messageId 原子领取，先到者独占处理 */
  claimMessage?: (messageId: string) => Promise<boolean>;
  /**
   * 用户白名单准入：DWS 群事件只有 openDingTalkId，
   * 由调用方解析为员工后判定；未提供时保持旧行为。
   */
  isSenderAllowed?: (message: InboundMessage) => Promise<boolean> | boolean;
  /** 忽略的发送人（展示名或 sender_open_dingtalk_id），用于过滤机器人自己的发言 */
  ignoreSenders?: string[];
  /** 等待 StreamGateway 先处理 @ 消息的静默窗口，默认 3000ms */
  settleMs?: number;
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  logger?: DwsGroupListenerLogger;
  spawn?: DwsGroupSpawn;
  sleep?: (ms: number) => Promise<void>;
}

export interface DwsGroupEventFields {
  messageId: string;
  conversationId: string;
  senderOpenId: string;
  senderName: string;
  content: string;
  timestamp: number;
  eventId?: string;
  quotedMessage?: QuotedMessageContext;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(
  obj: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function pickNumber(
  obj: Record<string, unknown>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/** 正文既可能是纯文本，也可能是 `{content|text|title}` 结构 */
function pickContent(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  const obj = asRecord(value);
  return obj ? pickString(obj, ['content', 'text', 'title']) : undefined;
}

function parseDwsQuotedMessage(
  raw: unknown,
): QuotedMessageContext | undefined {
  let record = asRecord(raw);
  if (!record && typeof raw === 'string' && raw.trim()) {
    try {
      record = asRecord(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  if (!record) return undefined;

  const messageId = pickString(record, ['message_id', 'messageId']);
  const senderStaffId = pickString(record, [
    'sender_staff_id',
    'senderStaffId',
    'sender_open_dingtalk_id',
    'senderOpenDingTalkId',
    'sender_open_id',
    'sender_id',
  ]);
  const senderNick = pickString(record, [
    'sender_nick',
    'senderNick',
    'sender_name',
    'senderName',
    'sender_nickname',
    'sender',
  ]);
  const msgtype = pickString(record, ['msgtype', 'msg_type', 'type']);
  const rawText =
    pickContent(record.text) ??
    pickContent(record.content) ??
    pickString(record, ['summary', 'title']);
  const text =
    rawText && !looksLikeJsonPayload(rawText) ? rawText : undefined;

  if (!messageId && !senderStaffId && !senderNick && !text && !msgtype) {
    return undefined;
  }
  return {
    ...(messageId ? { messageId } : {}),
    ...(senderStaffId ? { senderStaffId } : {}),
    ...(senderNick ? { senderNick } : {}),
    ...(text ? { text } : {}),
    ...(msgtype ? { msgtype } : {}),
  };
}

/** 富文本/卡片正文是 JSON 载荷，交给 LLM 只会污染上下文，直接跳过 */
function looksLikeJsonPayload(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析 `dws event consume ... --flatten` 输出的单行 NDJSON。
 * 兼容未展平的 transport envelope（业务字段在 data 字符串里）。
 */
export function parseDwsGroupEvent(raw: unknown): DwsGroupEventFields | null {
  const top = asRecord(raw);
  if (!top) return null;

  let fields = top;
  // 未展平时业务字段同时可能出现在 data 字符串或 payload 对象里
  for (const key of ['data', 'payload']) {
    const value = top[key];
    if (typeof value === 'string') {
      try {
        const inner = asRecord(JSON.parse(value));
        if (inner) fields = { ...fields, ...inner };
      } catch {
        // data 不是 JSON 时继续使用顶层字段
      }
      continue;
    }
    const inner = asRecord(value);
    if (inner) fields = { ...fields, ...inner };
  }

  const eventType =
    pickString(fields, ['event_type', 'type']) ??
    pickString(top, ['event_type', 'type']);
  if (
    eventType &&
    !eventType.includes('message_receive') &&
    ACTION_EVENT_MARKERS.some((marker) => eventType.includes(marker))
  ) {
    return null;
  }

  const messageId = pickString(fields, ['message_id', 'messageId']);
  const conversationId = pickString(fields, [
    'conversation_id',
    'conversationId',
  ]);
  if (!messageId || !conversationId) return null;

  const content = pickContent(fields.content) ?? pickContent(fields.text);
  if (!content || looksLikeJsonPayload(content)) return null;

  const senderOpenId =
    pickString(fields, [
      'sender_open_dingtalk_id',
      'senderOpenDingTalkId',
      'sender_open_id',
      'sender_id',
    ]) ?? '';
  const senderName =
    pickString(fields, ['sender_name', 'sender_nick', 'sender_nickname']) ??
    pickString(fields, ['sender']) ??
    '';
  if (!senderOpenId && !senderName) return null;

  const timestamp =
    pickNumber(fields, ['timestamp', 'create_time', 'event_time']) ?? Date.now();
  const eventId = pickString(fields, ['event_id', 'eventId']);
  const quotedMessage = parseDwsQuotedMessage(
    fields.quoted_message ?? fields.quotedMessage,
  );

  return {
    messageId,
    conversationId,
    senderOpenId,
    senderName,
    content,
    timestamp,
    ...(eventId ? { eventId } : {}),
    ...(quotedMessage ? { quotedMessage } : {}),
  };
}

export function toInboundMessage(
  fields: DwsGroupEventFields,
): InboundMessage {
  return {
    messageId: fields.messageId,
    conversationId: fields.conversationId,
    conversationType: '2',
    // DWS 个人事件只提供 openDingTalkId，它不是可以投递卡片的 staffId
    senderStaffId: fields.senderOpenId,
    senderNick: fields.senderName || fields.senderOpenId,
    isAtBot: false,
    text: fields.content,
    cardDeliverUserId: '',
    ...(fields.quotedMessage ? { quotedMessage: fields.quotedMessage } : {}),
    rawPayload: {
      source: 'dws_event',
      ...(fields.eventId ? { eventId: fields.eventId } : {}),
      senderOpenDingTalkId: fields.senderOpenId,
      senderName: fields.senderName,
    },
    timestamp: fields.timestamp,
  };
}

/**
 * 用 DWS 个人事件长连接补齐「群里不 @ 机器人」的消息来源：
 * 钉钉机器人回调只推送 @ 消息，旁听能力必须另接一路群消息流。
 * 本监听器只负责把 NDJSON 转成 InboundMessage 并按需过滤，
 * 三级漏斗、冷却与主动回复仍复用既有旁听链路。
 */
export class DwsGroupMessageListener {
  private readonly binary: string;
  private readonly settleMs: number;
  private readonly restartDelayMs: number;
  private readonly maxRestartDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly spawn: DwsGroupSpawn;
  private readonly logger?: DwsGroupListenerLogger;
  private readonly shouldIgnore?: (
    messageId: string,
  ) => Promise<boolean> | boolean;
  private readonly ignoreSenders: Set<string>;
  private readonly reportedDeniedSenders = new Set<string>();
  private allowed: Set<string>;
  private seen = new Map<string, number>();
  private readonly reportedUnlistened = new Set<string>();
  private readonly reportedIgnoredSenders = new Set<string>();
  private readonly reportedShapes = new Set<string>();
  private pending = new Set<Promise<void>>();
  private child?: DwsGroupChildProcess;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private restartDelay: number;
  private retryAfterMs = 0;
  private started = false;

  constructor(private readonly options: DwsGroupMessageListenerOptions) {
    this.binary = options.binary?.trim() || 'dws';
    this.settleMs = Math.max(0, options.settleMs ?? DEFAULT_SETTLE_MS);
    this.restartDelayMs = Math.max(
      100,
      options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS,
    );
    this.maxRestartDelayMs = Math.max(
      this.restartDelayMs,
      options.maxRestartDelayMs ?? DEFAULT_MAX_RESTART_DELAY_MS,
    );
    this.restartDelay = this.restartDelayMs;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.spawn = options.spawn ?? defaultSpawn;
    this.logger = options.logger;
    this.shouldIgnore = options.shouldIgnore;
    this.ignoreSenders = new Set(
      (options.ignoreSenders ?? [])
        .map((item) => item.trim())
        .filter(Boolean),
    );
    this.allowed = new Set(options.allowedConversations ?? []);
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.launch();
  }

  public stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const child = this.child;
    this.child = undefined;
    if (child) {
      try {
        // SIGTERM 让 dws 走优雅退订；kill -9 会泄漏服务端订阅
        child.kill('SIGTERM');
      } catch (error) {
        this.logger?.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'dws group listener stop failed',
        );
      }
    }
    this.logger?.info({}, 'dws group message listener stopped');
  }

  public setAllowedConversations(ids: Iterable<string>): void {
    const next = new Set([...ids].map((id) => id.trim()).filter(Boolean));
    const added = [...next].filter((id) => !this.allowed.has(id));
    const removed = [...this.allowed].filter((id) => !next.has(id));
    this.allowed = next;
    for (const id of added) {
      this.reportedUnlistened.delete(id);
    }
    if (added.length > 0 || removed.length > 0) {
      this.logger?.info(
        { count: next.size, added, removed },
        'dws group listen allowlist updated',
      );
    }
  }

  /** 对已在 Stream 建连/发消息或刚被 @ 的群立即补充订阅，避免等待轮询间隔 */
  public addAllowedConversation(id: string): boolean {
    const trimmed = id.trim();
    if (!trimmed || this.allowed.has(trimmed)) return false;
    this.allowed.add(trimmed);
    this.reportedUnlistened.delete(trimmed);
    this.logger?.info(
      { count: this.allowed.size, added: [trimmed], removed: [] },
      'dws group listen allowlist updated',
    );
    return true;
  }

  public get isRunning(): boolean {
    return this.started;
  }

  public get allowedCount(): number {
    return this.allowed.size;
  }

  /** 当前真正订阅的群（白名单 ∪ 开启旁听的群策略） */
  public get allowedConversations(): string[] {
    return [...this.allowed];
  }

  private buildArgs(): string[] {
    return [
      'event',
      'consume',
      DWS_GROUP_MESSAGE_EVENT,
      '--flatten',
      '--ephemeral',
      '--format',
      'ndjson',
      '--yes',
    ];
  }

  private launch(): void {
    if (!this.started) return;
    const args = this.buildArgs();
    let child: DwsGroupChildProcess;
    try {
      child = this.spawn(this.binary, args);
    } catch (error) {
      this.logger?.error(
        {
          binary: this.binary,
          error: error instanceof Error ? error.message : String(error),
        },
        'dws group listener spawn failed',
      );
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.logger?.info(
      { binary: this.binary, args, allowedConversations: this.allowed.size },
      'dws group message listener starting',
    );

    if (child.stdout) {
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => this.onLine(line));
    }
    if (child.stderr) {
      const lines = createInterface({ input: child.stderr });
      lines.on('line', (line) => this.onStderr(line));
    }

    child.on('error', (error) => {
      this.logger?.error(
        { error: error.message },
        'dws group listener process error',
      );
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined;
      if (!this.started) return;
      this.logger?.warn(
        { code, signal, retryInMs: this.restartDelay },
        'dws group listener exited, restarting',
      );
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    if (!this.started || this.restartTimer) return;
    const delay = Math.max(this.restartDelay, this.retryAfterMs);
    this.retryAfterMs = 0;
    this.restartDelay = Math.min(this.maxRestartDelayMs, this.restartDelay * 2);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.launch();
    }, delay);
    this.restartTimer.unref?.();
  }

  private onStderr(line: string): void {
    const text = line.trim();
    if (!text) return;
    if (text.includes('[event] ready')) {
      this.restartDelay = this.restartDelayMs;
      this.retryAfterMs = 0;
      this.logger?.info({ detail: text }, 'dws group listener ready');
      return;
    }
    if (text.includes('[event]')) return;
    // dws 的错误是逐行 JSON，只保留可读的错误消息，避免刷屏
    const retryAfter = /"retry_after_seconds"\s*:\s*"?(\d+)/u.exec(text);
    if (retryAfter?.[1]) {
      this.retryAfterMs = Math.min(
        10 * 60_000,
        Math.max(this.retryAfterMs, Number(retryAfter[1]) * 1_000),
      );
    }
    if (!text.includes('"message"') && !text.includes('"cause"')) return;
    this.logger?.warn({ detail: text }, 'dws group listener stderr');
  }

  private onLine(line: string): void {
    const text = line.trim();
    if (!text || !text.startsWith('{')) return;
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      this.logger?.warn({ line: text.slice(0, 200) }, 'invalid dws event line');
      return;
    }
    const fields = parseDwsGroupEvent(payload);
    if (!fields) {
      // 解析失败时只报一次同样的字段形状，避免刷屏又能定位协议变化
      const shape = Object.keys(asRecord(payload) ?? {})
        .sort()
        .slice(0, 12)
        .join(',');
      if (!this.reportedShapes.has(shape)) {
        this.reportedShapes.add(shape);
        this.logger?.info(
          { shape },
          'dws group message dropped, no usable message fields',
        );
      }
      return;
    }
    if (this.isDuplicate(fields.messageId)) return;
    const senderKey = fields.senderOpenId || fields.senderName;
    if (
      this.ignoreSenders.has(fields.senderOpenId) ||
      this.ignoreSenders.has(fields.senderName)
    ) {
      if (!this.reportedIgnoredSenders.has(senderKey)) {
        this.reportedIgnoredSenders.add(senderKey);
        this.logger?.info(
          {
            conversationId: fields.conversationId,
            sender: fields.senderName,
            senderOpenId: fields.senderOpenId,
          },
          'dws group message skipped, sender is in the ignore list',
        );
      }
      return;
    }
    if (!this.allowed.has(fields.conversationId)) {
      // 非订阅群仍归档发言（供群记忆/黑话离线读取），但不进入主动回复漏斗
      this.options.onTranscript?.(toInboundMessage(fields));
      // 每个群只提示一次，既证明事件流已连通，也方便排查漏配的群
      if (!this.reportedUnlistened.has(fields.conversationId)) {
        this.reportedUnlistened.add(fields.conversationId);
        this.logger?.info(
          { conversationId: fields.conversationId },
          'dws group message archived without proactive reply, add the conversationId to BYSTANDER_LISTEN_GROUPS to enable replies',
        );
      }
      return;
    }

    this.schedule(toInboundMessage(fields));
  }

  private schedule(message: InboundMessage): void {
    const task = this.deliver(message).catch((error) => {
      this.logger?.error(
        {
          messageId: message.messageId,
          conversationId: message.conversationId,
          error: error instanceof Error ? error.stack ?? error.message : String(error),
        },
        'dws group message handling failed',
      );
    });
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  private async deliver(message: InboundMessage): Promise<void> {
    if (this.settleMs > 0) await this.sleep(this.settleMs);
    if (!this.started) return;
    if (this.options.claimMessage && !(await this.options.claimMessage(message.messageId))) {
      this.logger?.info(
        { messageId: message.messageId },
        'dws event already claimed by another ingress',
      );
      return;
    }
    if (await this.shouldIgnore?.(message.messageId)) {
      this.logger?.info(
        { messageId: message.messageId },
        'dws event already handled by stream gateway',
      );
      return;
    }
    if (this.options.isSenderAllowed) {
      let allowed = false;
      try {
        allowed = await this.options.isSenderAllowed(message);
      } catch (error) {
        this.logger?.error(
          {
            messageId: message.messageId,
            senderOpenId: message.senderStaffId,
            error: error instanceof Error ? error.message : String(error),
          },
          'dws group message whitelist check failed, message denied',
        );
      }
      if (!allowed) {
        const senderKey = message.senderStaffId || message.senderNick;
        if (!this.reportedDeniedSenders.has(senderKey)) {
          this.reportedDeniedSenders.add(senderKey);
          this.logger?.info(
            {
              conversationId: message.conversationId,
              senderOpenId: message.senderStaffId,
              sender: message.senderNick,
            },
            'dws group message denied by user whitelist',
          );
        }
        return;
      }
    }
    await this.options.onMessage(message);
  }

  private isDuplicate(messageId: string): boolean {
    if (this.seen.has(messageId)) return true;
    this.seen.set(messageId, Date.now());
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.keys().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
    return false;
  }
}

function defaultSpawn(
  command: string,
  args: readonly string[],
): DwsGroupChildProcess {
  return spawnProcess(command, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as DwsGroupChildProcess;
}
