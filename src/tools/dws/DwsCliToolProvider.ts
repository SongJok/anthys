import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExecutionContext,
  IToolProvider,
  ToolDefinition,
} from '../../types/core.js';
import type { DwsCommandRequest } from '../../types/mcp-and-sandbox.js';
import {
  DwsCliRunner,
  type DwsRunResult,
} from './DwsCliRunner.js';
import {
  DWS_CONSENT_VERSION,
  DwsIdentityError,
  type DwsIdentityService,
  type DwsIdentityStatus,
} from './DwsIdentityService.js';
import type { DwsIdentityRecord } from '../../types/dws-identity.js';
import {
  DWS_PERMISSION_GUIDES,
  formatDwsPermissionInstruction,
  isDwsPermissionError,
  type DwsPermissionNotice,
  type DwsPermissionNotifier,
} from './DwsPermissionNotice.js';
import { type DwsToolRuntime, formatResult } from './dwsToolHelpers.js';
import { createDocManageTool, createDocReadTool } from './tools/docTools.js';
import {
  createContactManageTool,
  createOrgReadTool,
} from './tools/orgAndContactTools.js';
import {
  createCalendarCancelTool,
  createCalendarManageTool,
  createTodoManageTool,
} from './tools/calendarAndTodoTools.js';
import {
  createApprovalManageTool,
  createReportReadTool,
  createReportSubmitTool,
} from './tools/approvalAndReportTools.js';
import {
  createAitableTool,
  createMinutesTool,
} from './tools/aitableAndMinutesTools.js';

const PERMISSION_NOTICE_INTERVAL_MS = 10 * 60_000;

export interface DwsCliToolProviderOptions {
  runner?: DwsCliRunner;
  /** 每员工独立身份；配置后所有调用强制使用提问人自己的 profile */
  identity?: DwsIdentityService;
  /** 群聊里把授权链接私聊推给提问人，避免在群里暴露授权码 */
  personalNotifier?: (
    staffId: string,
    text: string,
  ) => Promise<boolean> | boolean;
  /** 检测到应用权限缺失时主动通知管理员 */
  permissionNotifier?: DwsPermissionNotifier;
  now?: () => number;
}

export interface DwsAuthorizationGate {
  userText: string;
  /** 本次检查是否真的发起了设备码登录（用于登记授权后自动续跑的写任务） */
  loginStarted: boolean;
  code: 'auth' | 'write-opt-out';
}

interface AuthBlock {
  json: string;
  userText: string;
  loginStarted: boolean;
  code: DwsAuthorizationGate['code'];
}

export class DwsCliToolProvider implements IToolProvider {
  public readonly providerName = 'dws';
  private readonly runner: DwsCliRunner;
  private readonly identity?: DwsIdentityService;
  private readonly personalNotifier?: DwsCliToolProviderOptions['personalNotifier'];
  private readonly permissionNotifier?: DwsPermissionNotifier;
  private readonly now: () => number;
  /** 同一会话 2 分钟内只提示一次，避免同轮多次工具调用重复弹消息 */
  private readonly lastNoticeAt = new Map<string, number>();
  /** 同一会话同类权限问题 10 分钟内只通知管理员一次 */
  private readonly lastPermissionNoticeAt = new Map<string, number>();
  private readonly toolRuntime: DwsToolRuntime = {
    execute: (ctx, toolName, request, page, write) =>
      this.execute(ctx, toolName, request, page, write),
    executeWithFile: (
      ctx,
      toolName,
      request,
      page,
      write,
      fileFlag,
      content,
      extension,
    ) =>
      this.executeWithFile(
        ctx,
        toolName,
        request,
        page,
        write,
        fileFlag,
        content,
        extension,
      ),
  };

  constructor(options: DwsCliToolProviderOptions = {}) {
    this.runner = options.runner ?? new DwsCliRunner();
    this.identity = options.identity;
    this.personalNotifier = options.personalNotifier;
    this.permissionNotifier = options.permissionNotifier;
    this.now = options.now ?? Date.now;
  }

  public async getTools(_ctx: ExecutionContext): Promise<ToolDefinition[]> {
    return [
      createDocReadTool(this.toolRuntime),
      createOrgReadTool(this.toolRuntime),
      createCalendarManageTool(this.toolRuntime),
      createCalendarCancelTool(this.toolRuntime),
      createTodoManageTool(this.toolRuntime),
      createContactManageTool(this.toolRuntime),
      createApprovalManageTool(this.toolRuntime),
      createDocManageTool(this.toolRuntime),
      createReportReadTool(this.toolRuntime),
      createReportSubmitTool(this.toolRuntime),
      createAitableTool(this.toolRuntime),
      createMinutesTool(this.toolRuntime),
    ];
  }

  private async execute(
    ctx: ExecutionContext,
    toolName: string,
    request: DwsCommandRequest,
    page: number,
    write = false,
  ): Promise<string> {
    if (ctx.deadlineAt - this.now() <= 0) {
      throw new Error('执行已超时，无法调用 DWS');
    }
    const identity = this.identity;
    if (identity) {
      const blocked = await this.authCheck(ctx, write);
      if (blocked) return blocked.json;
    }

    const remaining = ctx.deadlineAt - this.now();
    if (remaining <= 0) {
      throw new Error('执行已超时，无法调用 DWS');
    }
    let result: DwsRunResult;
    try {
      result = identity
        ? await identity.run(ctx.senderStaffId, request, {
            page,
            timeoutMs: Math.min(15_000, remaining),
          })
        : await this.runner.run(request, {
            page,
            timeoutMs: Math.min(15_000, remaining),
          });
    } catch (error) {
      if (identity && error instanceof DwsIdentityError) {
        const record = await identity.getRecord(ctx.senderStaffId);
        const consentOk = record?.consentVersion === DWS_CONSENT_VERSION;
        const prompt = await this.identityPrompt(
          ctx,
          consentOk ? record : null,
          'unbound',
        );
        return prompt.json;
      }
      throw error;
    }
    if (
      result.exitCode !== 0 &&
      identity &&
      identity.isAuthFailure(`${result.stdout}\n${result.stderr}`)
    ) {
      const status = await identity.status(ctx.senderStaffId, { force: true });
      if (status.state === 'expired') {
        const prompt = await this.identityPrompt(
          ctx,
          status.record,
          'expired',
          status,
        );
        return prompt.json;
      }
    }
    if (
      result.exitCode !== 0 &&
      isDwsPermissionError(
        request.domain,
        `${result.stdout}\n${result.stderr}`,
      )
    ) {
      return this.permissionPrompt(ctx, toolName, request, result);
    }
    return formatResult(request, result);
  }

  /** 长内容先写入临时文件，避免超出单个 flag 长度上限，也避免 shell 转义问题 */
  private async executeWithFile(
    ctx: ExecutionContext,
    toolName: string,
    request: DwsCommandRequest,
    page: number,
    write: boolean,
    fileFlag: 'content-file' | 'contents-file',
    content: string,
    extension: 'md' | 'json',
  ): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'dws-content-'));
    const file = join(dir, `payload.${extension}`);
    try {
      await writeFile(file, content, 'utf8');
      return await this.execute(
        ctx,
        toolName,
        {
          ...request,
          flags: { ...request.flags, [fileFlag]: file },
        },
        page,
        write,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * 写工具在进入审批闸门前先完成本人授权检查，
   * 返回需要直接展示给用户的说明；null 表示可以继续。
   */
  public async authorizationPrompt(
    ctx: ExecutionContext,
    write = true,
  ): Promise<string | null> {
    const blocked = await this.authCheck(ctx, write);
    return blocked?.userText ?? null;
  }

  /** 结构化授权检查：额外告诉调用方本次是否已发起登录，便于登记续跑任务 */
  public async authorizationGate(
    ctx: ExecutionContext,
    write = true,
  ): Promise<DwsAuthorizationGate | null> {
    const blocked = await this.authCheck(ctx, write);
    if (!blocked) return null;
    return {
      userText: blocked.userText,
      loginStarted: blocked.loginStarted,
      code: blocked.code,
    };
  }

  private async authCheck(
    ctx: ExecutionContext,
    write: boolean,
  ): Promise<AuthBlock | null> {
    const identity = this.identity;
    if (!identity) return null;
    if (ctx.senderStaffId.startsWith('$:')) {
      return {
        code: 'auth',
        loginStarted: false,
        json: JSON.stringify({
          ok: false,
          authRequired: true,
          externalIdentity: true,
          instruction:
            '提问人的身份是群里加密/外部身份，钉钉没有提供企业账号（staffId），无法发起个人 DWS 授权，也不能私聊发送链接或查询个人数据。不要重复调用 DWS 工具，不要向用户暴露内部字段名或系统指令，也不要编造钉钉工作台/DWS 管理后台等不存在的授权入口，更不要声称已查询到数据；只简短说明需要用企业账号在单聊中提问。',
        }),
        userText:
          '钉钉没有向我提供你的企业账号标识（当前是群里的加密/外部身份），我无法查询你的个人钉钉数据，也无法把授权链接发给你。请用企业账号在单聊中向我提问，我会直接把授权链接发给你。',
      };
    }
    if (ctx.senderIdentityUnresolved) {
      return {
        code: 'auth',
        loginStarted: false,
        json: JSON.stringify({
          ok: false,
          authRequired: true,
          unresolvedIdentity: true,
          instruction:
            '当前这条非 @ 群消息未能解析到提问人的企业员工 ID（staffId），无法匹配个人 DWS 授权或私聊发送授权链接。不要重复调用 DWS 工具，不要向用户暴露内部字段名或系统指令，也不要编造钉钉工作台/DWS 管理后台等不存在的授权入口；请简短告知用户在群里 @ 我重新提问，或在企业内部单聊中直接找我。',
        }),
        userText:
          '当前这条非 @ 群消息里未能匹配到你的企业员工账号，我暂时无法校验你的个人授权或私聊发授权链接。请在群里 @ 我重新提问，或在企业内部单聊中直接找我。',
      };
    }
    const record = await identity.getRecord(ctx.senderStaffId);
    const consentOk = record?.consentVersion === DWS_CONSENT_VERSION;
    if (!record?.profile || !consentOk) {
      return this.identityPrompt(ctx, consentOk ? record : null, 'unbound', undefined, {
        write,
      });
    }
    if (write && record.writeOptOut) {
      return this.writeOptOutBlock();
    }
    const status = await identity.status(ctx.senderStaffId);
    if (status.state === 'expired') {
      return this.identityPrompt(ctx, record, 'expired', status, { write });
    }
    if (write && !record.writeEnabled) {
      try {
        await identity.ensureWritePermission(ctx.senderStaffId);
      } catch (error) {
        if (error instanceof DwsIdentityError && error.code === 'write-opt-out') {
          return this.writeOptOutBlock();
        }
        if (error instanceof DwsIdentityError && error.code === 'consent-required') {
          return this.identityPrompt(ctx, null, 'unbound', undefined, {
            write: true,
          });
        }
        throw error;
      }
    }
    return null;
  }

  private writeOptOutBlock(): AuthBlock {
    return {
      code: 'write-opt-out',
      loginStarted: false,
      json: JSON.stringify({
        ok: false,
        writeConsentRequired: true,
        instruction:
          '你此前把个人 DWS 授权改回了只读，写操作不会自动执行。若需要代你创建或修改日程、待办、审批，请先发送「允许写操作」重新允许写操作后重试。不要重复调用写工具。',
      }),
      userText:
        '你此前把钉钉授权改回了只读，写操作不会自动执行。若要代你创建或修改日程、待办、审批，请先发送「允许写操作」重新允许写操作后再试。',
    };
  }

  /**
   * 令牌缺失或过期时不再让用户记命令：机器人自动记录只读同意并
   * 发起本人设备码登录，用户只需打开链接授权。群聊里链接只私聊发送。
   */
  private async identityPrompt(
    ctx: ExecutionContext,
    record: DwsIdentityRecord | null,
    reason: 'unbound' | 'expired',
    status?: DwsIdentityStatus,
    options: { write?: boolean } = {},
  ): Promise<AuthBlock> {
    const identity = this.identity!;
    const write = options.write ?? false;
    const singleChat = ctx.conversationType === '1';
    const consentCurrent = record?.consentVersion === DWS_CONSENT_VERSION;
    let autoConsentRecorded = false;
    let ticket: { verifyUrl: string; userCode: string; expiresAt: number } | null =
      null;
    let failure: string | undefined;

    try {
      if (!consentCurrent) {
        await identity.ensureReadConsent(ctx.senderStaffId, { write });
        autoConsentRecorded = true;
      } else if (write) {
        await identity.ensureReadConsent(ctx.senderStaffId, { write: true });
      }
      const active = await identity.startLogin(ctx.senderStaffId);
      ticket = {
        verifyUrl: active.verifyUrl,
        userCode: active.userCode,
        expiresAt: active.expiresAt,
      };
      identity.markPending(ctx.senderStaffId, ctx.conversationId, {
        resume: true,
        messageId: ctx.messageId,
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    const intro =
      reason === 'expired'
        ? '你的钉钉授权已过期，需要你本人重新授权后才能继续。'
        : autoConsentRecorded
          ? write
            ? '首次代你执行写操作前，需要你本人完成一次授权。'
            : '首次查询你的钉钉数据前，需要你本人完成一次授权。'
          : '你还未完成钉钉授权，需要你本人授权后才能继续。';
    const text = ticket
      ? [
          intro,
          write
            ? '授权范围：日程、待办、审批、通讯录、文档与知识库的查询，以及代你创建或修改日程、待办、审批等普通写操作；取消日程、覆盖文档等高危操作仍会先请你回复「确认」。'
            : '授权范围：日程、待办、审批、通讯录、文档与知识库的只读查询；不会代替你创建或修改任何数据。',
          '请在 15 分钟内打开以下链接完成授权：',
          ticket.verifyUrl,
          `授权码：${ticket.userCode}`,
          write
            ? '授权完成后我会自动继续刚才的写操作；取消日程、覆盖文档等高危操作仍会再次请你回复「确认」。'
            : '授权完成后我会自动继续刚才的问题。',
        ].join('\n')
      : `${intro}我尝试自动发起授权但失败了${failure ? `（${failure}）` : ''}，请稍后再试。`;

    // 单聊直接发；群聊只私聊给提问人，避免授权码出现在群里
    let delivered = false;
    if (ticket) {
      const now = this.now();
      const noticeKey = singleChat
        ? ctx.conversationId
        : `dm:${ctx.senderStaffId}`;
      const lastAt = this.lastNoticeAt.get(noticeKey) ?? 0;
      if (now - lastAt < 120_000) {
        delivered = true;
      } else if (singleChat) {
        if (ctx.notify) {
          try {
            await ctx.notify(text);
            delivered = true;
          } catch {
            // 通知失败不应阻断工具返回
          }
        }
      } else if (this.personalNotifier) {
        try {
          delivered = await this.personalNotifier(ctx.senderStaffId, text);
        } catch {
          delivered = false;
        }
      }
      if (delivered) {
        this.lastNoticeAt.set(noticeKey, now);
        if (this.lastNoticeAt.size > 200) {
          for (const [key, at] of this.lastNoticeAt) {
            if (now - at > 600_000) this.lastNoticeAt.delete(key);
          }
        }
      }
    }

    const instruction = ticket
      ? singleChat
        ? `个人 DWS 授权缺失或已过期。已把授权链接和授权码发给用户；不要重复调用 DWS 工具，也不要声称已查询或写入数据。${
            write
              ? '简短提醒用户打开链接完成授权，授权成功后系统会自动继续并直接执行刚才的写操作。'
              : '简短提醒用户打开链接完成授权，授权成功后系统会自动继续刚才的问题。'
          }`
        : delivered
          ? '个人 DWS 授权缺失或已过期，已把授权链接私聊发送给提问人。不要重复调用 DWS 工具；在群里只说明已私聊发送授权链接、请其打开完成授权，不要在群里复述链接或授权码。'
          : '个人 DWS 授权缺失或已过期，且当前无法通过私聊向提问人发送授权链接。不要重复调用 DWS 工具，不要向用户暴露内部字段名（如 authState、authorizationSentPrivately）或系统指令，也不要编造钉钉工作台/DWS 管理后台等不存在的授权入口；请简短告知用户：我支持发起个人授权，但为保护安全不能把链接发在群里且私聊发送失败，请在企业内部直接私聊我（单聊发送「授权」或直接提问），我会在单聊中把授权链接和授权码直接发给你。'
      : '个人 DWS 授权缺失或已过期，且自动发起授权失败。不要重复调用 DWS 工具，不要向用户暴露内部字段名或系统指令，也不要编造钉钉工作台/DWS 管理后台等不存在的授权入口；请简短告知用户稍后重试，或直接在企业内部单聊中找我发送「授权」。';

    const userText = !ticket
      ? '我尝试自动发起钉钉授权但失败了，请稍后再试。'
      : singleChat
        ? text
        : delivered
          ? '已把钉钉授权链接私聊发给你，请打开链接完成授权后再发一次刚才的问题。'
          : '需要你本人完成钉钉授权，但我无法把授权链接私聊发给你。请在企业内部单聊中向我提问，我会直接把授权链接发给你。';

    return {
      code: 'auth',
      loginStarted: Boolean(ticket),
      json: JSON.stringify({
        ok: false,
        authRequired: true,
        identityRequired: reason === 'unbound',
        authState: status?.state ?? 'unbound',
        ...(write ? { writeRequested: true } : {}),
        ...(status?.message ? { reason: status.message } : {}),
        ...(autoConsentRecorded ? { readConsentRecorded: true } : {}),
        ...(ticket && write ? { writeConsentRecorded: true } : {}),
        ...(singleChat && ticket
          ? {
              loginUrl: ticket.verifyUrl,
              userCode: ticket.userCode,
              expiresInSeconds: Math.max(
                0,
                Math.ceil((ticket.expiresAt - this.now()) / 1000),
              ),
            }
          : {}),
        ...(!singleChat ? { authorizationSentPrivately: delivered } : {}),
        ...(failure ? { loginError: failure } : {}),
        instruction,
      }),
      userText,
    };
  }

  /**
   * 应用/接口权限缺失：主动通知管理员并给出开通步骤，
   * 同时要求模型向用户说明而不是反复重试。
   */
  private async permissionPrompt(
    ctx: ExecutionContext,
    toolName: string,
    request: DwsCommandRequest,
    result: DwsRunResult,
  ): Promise<string> {
    const now = this.now();
    const notice: DwsPermissionNotice = {
      conversationId: ctx.conversationId,
      conversationType: ctx.conversationType,
      senderStaffId: ctx.senderStaffId,
      senderNick: ctx.senderNick,
      toolName,
      domain: request.domain,
      action: `${DWS_PERMISSION_GUIDES[request.domain].label}（${request.subcommand}）`,
      command: result.command.join(' '),
      error: `${result.stdout}\n${result.stderr}`,
      occurredAt: now,
    };

    const key = `${ctx.conversationId}|${request.domain}|${request.subcommand}|${toolName}`;
    const lastAt = this.lastPermissionNoticeAt.get(key) ?? 0;
    let notified = now - lastAt < PERMISSION_NOTICE_INTERVAL_MS;
    if (this.permissionNotifier && !notified) {
      try {
        notified = await this.permissionNotifier(notice);
        if (notified) {
          this.lastPermissionNoticeAt.set(key, now);
          if (this.lastPermissionNoticeAt.size > 200) {
            for (const [entryKey, at] of this.lastPermissionNoticeAt) {
              if (now - at > 30 * 60_000) {
                this.lastPermissionNoticeAt.delete(entryKey);
              }
            }
          }
        }
      } catch {
        notified = false;
      }
    }

    return JSON.stringify({
      ok: false,
      permissionDenied: true,
      adminNotified: notified,
      domain: request.domain,
      subcommand: request.subcommand,
      command: result.command,
      stdout: result.stdout,
      stderr: result.stderr,
      instruction: formatDwsPermissionInstruction(notice, notified),
    });
  }
}
