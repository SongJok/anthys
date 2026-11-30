import type { Database } from '../../db/client.js';
import { DrizzleDwsWriteTaskStore } from '../../db/dwsWriteTaskSchema.js';
import type { HarnessLogger } from '../../harness/AgentHarness.js';
import type { RunControlRegistry } from '../../harness/RunControlRegistry.js';
import { formatApprovalPrompt } from '../../harness/ToolApprovalGate.js';
import { defaultPersonKeyFor } from '../../identity/PersonIdentityService.js';
import { DwsWriteTaskService } from '../../tools/dws/DwsWriteTaskService.js';
import type { ExecutionContext, InboundMessage } from '../../types/core.js';
import type { DwsWriteTask } from '../../types/dws-write-task.js';
import {
  errorText,
  requiresExplicitDwsConfirmation,
  runWithTimeout,
} from '../envHelpers.js';
import type { MemoryAndBystanderContext } from '../memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from '../toolsAndGovernance.js';

export interface DwsWriteRecoveryDeps {
  db: Database;
  logger: HarnessLogger;
  tools: ToolsAndGovernanceContext;
  memory: MemoryAndBystanderContext;
  runControl: RunControlRegistry;
  replyTo: (
    message: InboundMessage,
    text: string,
    proactive?: boolean,
  ) => Promise<boolean>;
  handleIncoming: (
    message: InboundMessage,
    options?: { bypassDeliveryArbiter?: boolean },
  ) => Promise<void>;
}

export interface DwsWriteRecoveryContext {
  dwsWriteTasksService: DwsWriteTaskService;
  resolveCommandPersonKey: (message: InboundMessage) => Promise<string>;
  subscribeAuthEvents: () => void;
}

export async function createDwsWriteRecovery(
  deps: DwsWriteRecoveryDeps,
): Promise<DwsWriteRecoveryContext> {
  const { db, logger, tools, memory, runControl, replyTo, handleIncoming } = deps;

  const notifyDwsWriteTask = async (
    message: InboundMessage,
    text: string,
  ): Promise<void> => {
    try {
      await replyTo(message, text);
    } catch (error) {
      logger.warn(
        { conversationId: message.conversationId, error: errorText(error) },
        'dws write task reply failed, fallback to direct message',
      );
      const result = await tools.adminTextSender.send([message.senderStaffId], text);
      if (!result.ok) {
        throw new Error(result.failed[0]?.error ?? '单聊消息发送失败');
      }
    }
  };

  const resolveCommandPersonKey = async (
    message: InboundMessage,
  ): Promise<string> => {
    try {
      return (await memory.personIdentity.resolve(message)).personKey;
    } catch (error) {
      logger.warn(
        {
          conversationId: message.conversationId,
          senderStaffId: message.senderStaffId,
          error: errorText(error),
        },
        'command identity resolution failed, using isolated fallback',
      );
      return defaultPersonKeyFor(message);
    }
  };

  const executeDwsWriteTask = async (task: DwsWriteTask): Promise<void> => {
    const registry = tools.toolRegistry;
    if (!tools.executionPolicy.allows(task.toolName)) {
      throw new Error(`工具 ${task.toolName} 已被执行策略禁用`);
    }
    const requester = task.message;
    const personKey = await resolveCommandPersonKey(requester);
    const ctx: ExecutionContext = {
      conversationId: requester.conversationId,
      messageId: requester.messageId,
      senderStaffId: requester.senderStaffId,
      senderNick: requester.senderNick,
      conversationType: requester.conversationType,
      personKey,
      deadlineAt: Date.now() + 120_000,
      now: Date.now,
      notify: async (text) => {
        await notifyDwsWriteTask(requester, text);
      },
    };
    const gate = await registry.dwsAuthorizationGate(ctx, true);
    if (gate) throw new Error(gate.userText);
    if (requiresExplicitDwsConfirmation(task)) {
      const action = await tools.pendingActions.put({
        conversationId: task.conversationId,
        toolName: task.toolName,
        args: task.args,
        risk: task.risk,
        requestedBy: {
          staffId: requester.senderStaffId,
          ...(requester.senderNick ? { nick: requester.senderNick } : {}),
          ...(requester.messageId ? { messageId: requester.messageId } : {}),
          ...(requester.conversationType
            ? { conversationType: requester.conversationType }
            : {}),
          ...(personKey ? { personKey } : {}),
        },
      });
      await notifyDwsWriteTask(
        requester,
        `${formatApprovalPrompt(action, tools.pendingActions.ttlSeconds)}\n\n这是授权前你发起的写操作，确认后才会执行。`,
      );
      return;
    }
    const tool = (await registry.assembleTools(ctx)).find(
      (item) => item.name === task.toolName,
    );
    if (!tool) throw new Error(`工具 ${task.toolName} 当前不可用`);
    const output = await runWithTimeout(
      tool.executeStructured
        ? tool.executeStructured(task.args, ctx).then((result) =>
            typeof result === 'string' ? result : result.text,
          )
        : tool.execute(task.args, ctx),
      120_000,
      task.toolName,
    );
    const clipped =
      output.length > 2_000 ? `${output.slice(0, 2_000)}…` : output;
    await notifyDwsWriteTask(
      requester,
      `已按本人授权自动执行 \`${task.toolName}\`：\n${clipped}`,
    );
  };

  const dwsWriteTasksService = new DwsWriteTaskService({
    store: new DrizzleDwsWriteTaskStore(db),
    identity: tools.identityService,
    resume: (task) => executeDwsWriteTask(task),
    notify: notifyDwsWriteTask,
    logger,
  });
  await dwsWriteTasksService.start();

  const pendingNoticeMessage = (
    entry: { conversationId: string; messageId?: string },
    staffId?: string,
  ): InboundMessage | null => {
    const byId = entry.messageId ? runControl.messageById(entry.messageId) : null;
    if (byId) {
      return staffId && byId.senderStaffId !== staffId ? null : byId;
    }
    const last = runControl.lastMessage(entry.conversationId);
    if (!last) return null;
    return staffId && last.senderStaffId !== staffId ? null : last;
  };

  const subscribeAuthEvents = (): void => {
    tools.authManager.on('login-success', ({ staffId, status }) => {
      const pending = tools.authManager.takePending();
      logger.info(
        { staffId, user: status.userName, pending: pending.length },
        'dws authorization restored',
      );
      for (const entry of pending) {
        const last = pendingNoticeMessage(entry);
        if (!last) continue;
        if (!entry.resume) {
          void replyTo(
            last,
            `DWS 授权已恢复${status.userName ? `（${status.userName}）` : ''}，可以继续使用 DWS 查询。`,
          ).catch((error) =>
            logger.warn({ error: errorText(error) }, 'dws resume notice failed'),
          );
          continue;
        }
        void (async () => {
          await replyTo(last, 'DWS 授权已恢复，正在继续刚才的问题…');
          await handleIncoming(last, { bypassDeliveryArbiter: true });
        })().catch((error) =>
          logger.warn(
            { conversationId: entry.conversationId, error: errorText(error) },
            'dws resume failed',
          ),
        );
      }
    });

    tools.authManager.on('login-failed', ({ staffId, reason }) => {
      const pending = tools.authManager.takePending();
      logger.warn(
        { staffId, reason, pending: pending.length },
        'dws authorization not restored',
      );
      for (const entry of pending) {
        const last = pendingNoticeMessage(entry);
        if (!last) continue;
        void replyTo(
          last,
          `DWS 重新授权未完成：${reason}。发送「系统重新授权」可重试。`,
        ).catch((error) =>
          logger.warn({ error: errorText(error) }, 'dws failure notice failed'),
        );
      }
    });

    tools.identityService.on('login-success', ({ staffId, status }) => {
      const pending = tools.identityService.takePending(staffId);
      logger.info(
        {
          staffId,
          user: status.record?.userName,
          profile: status.record?.profile,
          pending: pending.length,
        },
        'personal dws identity linked',
      );
      void (async () => {
        const claimed = new Set(await dwsWriteTasksService.resumeForStaff(staffId));
        for (const entry of pending) {
          if (claimed.has(entry.conversationId)) continue;
          const last = pendingNoticeMessage(entry, staffId);
          if (!last) continue;
          if (!entry.resume) {
            await replyTo(
              last,
              `本人 DWS 授权已完成${
                status.record?.userName ? `（${status.record.userName}）` : ''
              }，可以继续使用 DWS 查询。`,
            );
            continue;
          }
          await replyTo(last, '本人 DWS 授权已完成，正在继续刚才的问题…');
          await handleIncoming(last, { bypassDeliveryArbiter: true });
        }
      })().catch((error) =>
        logger.warn({ staffId, error: errorText(error) }, 'personal dws resume failed'),
      );
    });

    tools.identityService.on('login-failed', ({ staffId, reason }) => {
      const pending = tools.identityService.takePending(staffId);
      logger.warn(
        { staffId, reason, pending: pending.length },
        'personal dws identity not linked',
      );
      void (async () => {
        const failed = new Set(
          await dwsWriteTasksService.failForStaff(staffId, reason),
        );
        for (const entry of pending) {
          if (failed.has(entry.conversationId)) continue;
          const last = pendingNoticeMessage(entry, staffId);
          if (!last) continue;
          await replyTo(
            last,
            `本人 DWS 授权未完成：${reason}。发送「授权范围」查看授权说明后，再发送「重新授权」重试。`,
          );
        }
      })().catch((error) =>
        logger.warn(
          { staffId, error: errorText(error) },
          'personal dws failure notice failed',
        ),
      );
    });
  };

  return {
    dwsWriteTasksService,
    resolveCommandPersonKey,
    subscribeAuthEvents,
  };
}
