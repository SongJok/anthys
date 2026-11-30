import { randomUUID } from 'node:crypto';
import type { MetricsRegistry } from '../../admin-api/metrics.js';
import { CommandRouter } from '../../commands/CommandRouter.js';
import type { DynamicConfigCenter } from '../../config/DynamicConfigCenter.js';
import type { DrizzleReActTraceStore } from '../../db/configSchema.js';
import { isUnresolvedDwsEventSender } from '../../dingtalk/userIds.js';
import {
  conversationKeyFor,
  conversationTitleFor,
  type HarnessLogger,
} from '../../harness/AgentHarness.js';
import { buildConfirmedActionContext } from '../../harness/approvalContext.js';
import type { RunControlRegistry } from '../../harness/RunControlRegistry.js';
import { hashToolArgs } from '../../harness/ToolExecutionLedger.js';
import { formatJob, formatJobList, formatJobStatus } from '../../jobs/JobService.js';
import { sharedLlmGateStats } from '../../react/LlmRequestGate.js';
import { formatShanghaiDateTime } from '../../time/shanghaiTime.js';
import {
  DWS_CONSENT_VERSION,
  DwsIdentityError,
  formatDwsConsentText,
} from '../../tools/dws/DwsIdentityService.js';
import type { DwsWriteTaskService } from '../../tools/dws/DwsWriteTaskService.js';
import type { ExecutionContext, InboundMessage } from '../../types/core.js';
import type { AgentJobStore } from '../../types/jobs.js';
import type { TestcaseWorkspaceSnapshot } from '../../types/testcase-workspace.js';
import { isWorkerName } from '../../types/workers.js';
import type { AgentRuntimesContext } from '../agentRuntimes.js';
import type { BackgroundSchedulersContext } from '../backgroundSchedulers.js';
import { errorText, runWithTimeout } from '../envHelpers.js';
import type { MemoryAndBystanderContext } from '../memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from '../toolsAndGovernance.js';

export interface IngressCommandRouterDeps {
  configCenter: DynamicConfigCenter;
  traceStore: DrizzleReActTraceStore;
  feedbackStore: {
    append: (entry: {
      conversationId: string;
      messageId: string;
      senderStaffId: string;
      senderNick: string;
      content: string;
    }) => Promise<unknown>;
  };
  runControl: RunControlRegistry;
  metrics: MetricsRegistry;
  logger: HarnessLogger;
  tools: ToolsAndGovernanceContext;
  runtimes: AgentRuntimesContext;
  memory: MemoryAndBystanderContext;
  jobStore: AgentJobStore;
  dwsWriteTasksService: DwsWriteTaskService;
  getSchedulers: () => BackgroundSchedulersContext;
  isStreamConnected: () => boolean;
  resolveCommandPersonKey: (message: InboundMessage) => Promise<string>;
  snapshotTestcaseWorkspace: (
    message: InboundMessage,
  ) => Promise<TestcaseWorkspaceSnapshot | null>;
  replyTo: (
    message: InboundMessage,
    text: string,
    proactive?: boolean,
    options?: { recordActivation?: boolean },
  ) => Promise<boolean>;
  retryLastMessage: (message: InboundMessage) => void;
}

export function createIngressCommandRouter(
  deps: IngressCommandRouterDeps,
): CommandRouter {
  const {
    configCenter,
    traceStore,
    feedbackStore,
    runControl,
    metrics,
    logger,
    tools,
    runtimes,
    memory,
    jobStore,
    dwsWriteTasksService,
    getSchedulers,
    isStreamConnected,
    resolveCommandPersonKey,
    snapshotTestcaseWorkspace,
    replyTo,
    retryLastMessage,
  } = deps;

  return new CommandRouter({
    isAdmin: (staffId) => configCenter.isAdmin(staffId),
    stopRun: (conversationId) => {
      const stopped = runControl.stop(conversationId);
      void memory.activationRegistry.close(conversationId).catch((error) => {
        logger.warn(
          { conversationId, error: errorText(error) },
          'failed to close group activation on stop',
        );
      });
      return stopped;
    },
    steerRun: (conversationId, instruction) =>
      runControl.pushSteering(conversationId, instruction)
        ? '已收到实时引导指令，将在下一轮思考前注入执行上下文。'
        : '当前没有正在进行的回答，或引导指令为空；请直接发送新问题。',
    retryLast: async (conversationId) => {
      const last = runControl.lastMessage(conversationId);
      if (!last) return 'none';
      retryLastMessage(last);
      return 'started';
    },
    resetConversation: async (message) => {
      const conversation = await memory.repository.ensureConversation({
        conversationKey: conversationKeyFor(message),
        conversationType: message.conversationType,
        title: conversationTitleFor(message),
        metadata: {
          conversationId: message.conversationId,
          senderStaffId: message.senderStaffId,
        },
      });
      await memory.repository.clearMessages(conversation.id);
      if (message.conversationType === '2') {
        await memory.activationRegistry.close(message.conversationId).catch((error) => {
          logger.warn(
            { conversationId: message.conversationId, error: errorText(error) },
            'failed to close group activation on reset',
          );
        });
      }
    },
    status: () => {
      const llm = configCenter.getLLMConfig();
      const limit = runControl.concurrencyLimit();
      const gates = sharedLlmGateStats();
      const llmActive = gates.reduce((sum, gate) => sum + gate.active, 0);
      const llmWaiting = gates.reduce((sum, gate) => sum + gate.waiting, 0);
      return [
        `模型：${llm.provider} / ${llm.model}`,
        `进行中的回答：${runControl.activeCount()}${limit > 0 ? ` / 上限 ${limit}` : '（未限流）'}`,
        `排队中的问题：${runControl.pendingCount()}（等待全局槽位 ${runControl.slotWaiterCount()}）`,
        `LLM 在途请求：${llmActive}${llmWaiting > 0 ? `，排队 ${llmWaiting}` : ''}`,
        `Stream：${isStreamConnected() ? '已连接' : '未连接'}`,
        `运行时长：${Math.floor(process.uptime() / 60)} 分钟`,
      ].join('\n');
    },
    lastTrace: async (conversationId) => {
      const page = await traceStore.query({
        page: 1,
        pageSize: 1,
        conversationId,
      });
      const latest = page.items[0];
      if (!latest) return '本会话暂无执行轨迹。';
      const at = formatShanghaiDateTime(Date.parse(latest.createdAt));
      return [
        `最近一次执行：${at}`,
        `问题：${latest.question.slice(0, 120)}`,
        `步骤：${latest.stepCount} · tokens：${latest.totalTokens} · 耗时：${(latest.durationMs / 1000).toFixed(1)}s`,
        `答案摘要：${latest.answer.slice(0, 200)}`,
      ].join('\n');
    },
    dwsStatus: async (message) => {
      if (isUnresolvedDwsEventSender(message)) {
        return '当前非 @ 群消息未能解析到你的企业员工 ID，暂时无法查询个人 DWS 授权状态。请在群里 @ 我或私聊发送「授权状态」。';
      }
      const status = await tools.identityService.status(message.senderStaffId, {
        force: true,
      });
      const label =
        status.state === 'authenticated'
          ? '已授权'
          : status.state === 'expired'
            ? '已过期，需要重新授权'
            : status.state === 'unbound'
              ? status.record
                ? status.record.consentVersion === DWS_CONSENT_VERSION
                  ? '已同意，尚未完成设备授权'
                  : '授权范围已更新，需要重新同意'
                : '尚未同意授权'
              : '不可用';
      const record = status.record;
      return [
        `本人 DWS 授权：${label}`,
        ...(record?.userName
          ? [
              `账号：${record.userName}${record.corpName ? ` @ ${record.corpName}` : ''}`,
            ]
          : []),
        ...(record?.profile ? [`profile：${record.profile}`] : []),
        ...(record
          ? [
              `授权范围：${
                record.writeEnabled
                  ? '只读 + 自动写操作'
                  : record.writeOptOut
                    ? '仅只读（已手动关闭自动写）'
                    : '仅只读（下次写请求会自动升级）'
              }`,
            ]
          : []),
        ...(status.token?.expiresAt
          ? [`访问令牌到期：${status.token.expiresAt}`]
          : []),
        ...(status.token?.refreshExpiresAt
          ? [`刷新令牌到期：${status.token.refreshExpiresAt}`]
          : []),
        ...(status.message ? [`说明：${status.message}`] : []),
        ...(status.state !== 'authenticated'
          ? ['发送「授权范围」查看授权说明，同意后发送「授权」完成设备码授权。']
          : []),
      ].join('\n');
    },
    dwsLogin: async (message) => {
      const current = await tools.identityService.status(message.senderStaffId, {
        force: true,
      });
      if (current.state === 'authenticated') {
        return `本人 DWS 授权当前有效${
          current.record?.userName ? `（${current.record.userName}）` : ''
        }，无需重新登录。如需切换到其他账号或撤销授权，先发送「退出授权」或「撤销授权」。`;
      }
      let ticket: Awaited<ReturnType<typeof tools.identityService.startLogin>>;
      try {
        ticket = await tools.identityService.startLogin(message.senderStaffId);
      } catch (error) {
        if (error instanceof DwsIdentityError && error.code === 'consent-required') {
          return '请先发送「授权范围」查看授权说明，再发送「同意授权」表示同意。';
        }
        const reason = error instanceof Error ? error.message : String(error);
        return `发起本人 DWS 授权失败：${reason}`;
      }
      tools.identityService.markPending(
        message.senderStaffId,
        message.conversationId,
        { resume: false, messageId: message.messageId },
      );
      return [
        '已发起本人 DWS 设备授权，请在钉钉中打开以下链接完成授权（15 分钟内有效）：',
        ticket.verifyUrl,
        `授权码：${ticket.userCode}`,
        '请务必使用你本人的钉钉账号完成授权，授权完成后我会在这里通知你。',
      ].join('\n');
    },
    dwsConsent: async (message, args) => {
      const action = args[0]?.toLowerCase();
      if (!action || action === 'show') {
        return formatDwsConsentText(
          await tools.identityService.getRecord(message.senderStaffId),
        );
      }
      if (action === 'agree') {
        const record = await tools.identityService.recordConsent(
          message.senderStaffId,
        );
        return [
          '已记录你对 DWS 授权范围的同意（日程、待办、审批、通讯录、文档 / 知识库）。',
          '下一步请在单聊发送「授权」完成设备码授权。',
          record.writeEnabled
            ? '授权完成后普通写操作会直接执行，高危操作仍需回复「确认」。'
            : '授权完成后，你提出创建或修改日程、待办、审批时，我会自动获得写权限并直接执行；只想只读可随时发送「改回只读」。',
        ]
          .filter(Boolean)
          .join('\n');
      }
      if (action === 'write' || action === 'read') {
        try {
          await tools.identityService.setWriteEnabled(
            message.senderStaffId,
            action === 'write',
          );
        } catch (error) {
          if (
            error instanceof DwsIdentityError &&
            error.code === 'consent-required'
          ) {
            return '请先发送「同意授权」同意只读授权范围。';
          }
          throw error;
        }
        if (action === 'write') {
          return '已允许写操作：日程、待办、审批等普通写操作会直接执行；取消日程、覆盖文档等高危操作仍需回复「确认」。发送「改回只读」可改回只读。';
        }
        await dwsWriteTasksService.cancelForStaff(
          message.senderStaffId,
          '用户已改回只读',
          '已改回只读，等待授权后自动执行的写操作已取消。',
        );
        return '已改回只读：后续写操作不会自动执行，需要时发送「允许写操作」重新允许。';
      }
      if (action === 'revoke') {
        await dwsWriteTasksService.cancelForStaff(
          message.senderStaffId,
          '用户已撤销 DWS 授权',
          '已撤销 DWS 授权，等待中的写操作已取消。',
        );
        await tools.identityService.revokeConsent(message.senderStaffId);
        return '已撤销 DWS 授权同意，并清除本机绑定的加密凭据目录。如需再次使用，请重新发送「同意授权」并发送「授权」。';
      }
      return '可用口令：发送「授权范围」、「同意授权」、「允许写操作」、「改回只读」、「撤销授权」';
    },
    dwsLogout: async (message) => {
      await dwsWriteTasksService.cancelForStaff(
        message.senderStaffId,
        '用户已退出 DWS 登录',
        '已退出 DWS 登录，等待授权后自动执行的写操作已取消。',
      );
      const cleared = await tools.identityService.logout(message.senderStaffId);
      return cleared
        ? '已清除你本机的 DWS 登录态，授权同意记录仍保留。如需重新授权，发送「重新授权」；如需彻底撤销同意，发送「撤销授权」。'
        : '当前没有可清除的 DWS 登录态。如需撤销同意记录，发送「撤销授权」。';
    },
    dwsSystemStatus: async () => {
      const status = await tools.authManager.status({ force: true });
      const label =
        status.state === 'authenticated'
          ? '已授权'
          : status.state === 'expired'
            ? '已过期，需要重新授权'
            : '不可用';
      return [
        `系统级 DWS 授权（仅用于旁听等基础设施）：${label}`,
        ...(status.userName
          ? [
              `账号：${status.userName}${status.corpName ? ` @ ${status.corpName}` : ''}`,
            ]
          : []),
        ...(status.expiresAt ? [`访问令牌到期：${status.expiresAt}`] : []),
        ...(status.refreshExpiresAt
          ? [`刷新令牌到期：${status.refreshExpiresAt}`]
          : []),
        ...(status.message ? [`说明：${status.message}`] : []),
      ].join('\n');
    },
    dwsSystemLogin: async (message) => {
      const current = await tools.authManager.status({ force: true });
      if (current.state === 'authenticated') {
        return '系统级 DWS 授权当前有效，无需重新登录。员工个人业务请让他们自行发送「授权」。';
      }
      let ticket = tools.authManager.activeLogin();
      if (!ticket) {
        try {
          ticket = await tools.authManager.startLogin({
            startedBy: message.senderStaffId,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return `发起系统级 DWS 授权失败：${reason}`;
        }
      }
      tools.authManager.markPending(message.conversationId, {
        resume: false,
        messageId: message.messageId,
      });
      return [
        '已发起系统级 DWS 设备授权（仅用于旁听等基础设施），请在钉钉中打开以下链接完成授权（15 分钟内有效）：',
        ticket.verifyUrl,
        `授权码：${ticket.userCode}`,
        '授权完成后我会在这里通知你。',
      ].join('\n');
    },
    setMuted: async (conversationId, muted) => {
      const defaultActivation =
        configCenter.getBystanderConfig?.().activationEnabled ?? true;
      await configCenter.updateGroupPolicy(conversationId, {
        bystanderEnabled: !muted,
        proactiveReplyEnabled: !muted,
        activationEnabled: muted ? false : defaultActivation,
      });
    },
    recordFeedback: async (input) => {
      await feedbackStore.append({
        conversationId: input.conversationId,
        messageId: input.messageId,
        senderStaffId: input.staffId,
        senderNick: input.nick,
        content: input.text,
      });
      metrics.inc('agent_feedback_total');
    },
    confirmAction: async (message, actionId) => {
      const query = actionId
        ? { actionIdPrefix: actionId }
        : { staffId: message.senderStaffId };
      const action = tools.pendingActions.peek(message.conversationId, query);
      if (!action) {
        return actionId
          ? `未找到编号以 \`${actionId}\` 开头的待确认操作，可能已过期或已被处理。`
          : '没有待确认的操作，可能已过期或已被处理。';
      }
      const isRequester = action.requestedBy.staffId === message.senderStaffId;
      if (!isRequester && !configCenter.isAdmin(message.senderStaffId)) {
        return '只有发起人或管理员可以确认该操作。';
      }
      const claimed = await tools.pendingActions.claimForExecution(
        message.conversationId,
        { actionIdPrefix: action.id },
        `confirm:${process.pid}`,
      );
      if (!claimed) {
        return '该操作已被处理、正在执行或已过期，请勿重复确认。';
      }
      if (!tools.executionPolicy.allows(action.toolName)) {
        metrics.inc('agent_tool_confirmations_total', { result: 'blocked' });
        await tools.pendingActions.settle(
          action.id,
          'cancelled',
          `工具 ${action.toolName} 已被执行策略禁用`,
        );
        return `工具 \`${action.toolName}\` 已被执行策略禁用，操作已取消。`;
      }
      const base = buildConfirmedActionContext({ action, fallback: message });
      const personKey =
        action.requestedBy.personKey ??
        (await resolveCommandPersonKey(base.requesterMessage));
      const ctx: ExecutionContext = {
        ...base.context,
        personKey,
        notify: async (text) => {
          await replyTo(message, text);
        },
      };
      if (!isRequester) {
        logger.info(
          {
            conversationId: action.conversationId,
            toolName: action.toolName,
            requester: action.requestedBy.staffId,
            confirmer: message.senderStaffId,
          },
          'admin confirmed tool action on behalf of requester',
        );
      }
      const tool = (await tools.toolRegistry.assembleTools(ctx)).find(
        (item) => item.name === action.toolName,
      );
      if (!tool) {
        metrics.inc('agent_tool_confirmations_total', { result: 'unavailable' });
        await tools.pendingActions.settle(
          action.id,
          'cancelled',
          `工具 ${action.toolName} 当前不可用`,
        );
        return `工具 \`${action.toolName}\` 当前不可用，操作已取消。`;
      }
      const ledgerKey = `confirm:${action.id}`;
      try {
        const begin = await tools.writeLedger.begin(ledgerKey, {
          actionId: action.id,
          toolName: action.toolName,
          argsHash: hashToolArgs(action.args),
        });
        if (begin.outcome === 'replay') {
          return `该操作此前已执行成功，未重复执行。台账记录：\n${begin.result}`;
        }
        if (begin.outcome === 'blocked') {
          return begin.reason;
        }
      } catch (error) {
        return `写执行台账不可用，已阻止执行 \`${action.toolName}\`：${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      try {
        const output = await runWithTimeout(
          tool.executeStructured
            ? tool.executeStructured(action.args, ctx).then((result) =>
                typeof result === 'string' ? result : result.text,
              )
            : tool.execute(action.args, ctx),
          120_000,
          action.toolName,
        );
        metrics.inc('agent_tool_confirmations_total', { result: 'executed' });
        const clipped =
          output.length > 2_000 ? `${output.slice(0, 2_000)}…` : output;
        const settled = await tools.pendingActions.settle(
          action.id,
          'succeeded',
          clipped,
        );
        if (!settled) {
          metrics.inc('agent_pending_action_settle_failures_total');
        }
        await tools.writeLedger.settle(ledgerKey, 'succeeded', clipped);
        return `已执行 \`${action.toolName}\`：\n${clipped}`;
      } catch (error) {
        metrics.inc('agent_tool_confirmations_total', { result: 'failed' });
        const detail =
          error instanceof Error ? error.message : String(error);
        const settled = await tools.pendingActions.settle(
          action.id,
          'failed',
          detail,
        );
        if (!settled) {
          metrics.inc('agent_pending_action_settle_failures_total');
        }
        await tools.writeLedger.settle(ledgerKey, 'failed', detail);
        return `执行 \`${action.toolName}\` 失败：${detail}`;
      }
    },
    cancelAction: async (conversationId, staffId, actionId) => {
      const isAdmin = Boolean(staffId && configCenter.isAdmin(staffId));
      const query = actionId
        ? { actionIdPrefix: actionId }
        : staffId && !isAdmin
          ? { staffId }
          : undefined;
      const cancelled = await tools.pendingActions.cancel(conversationId, query);
      const cancelledWrite = actionId
        ? false
        : isAdmin
          ? await dwsWriteTasksService.cancelByConversation(conversationId)
          : staffId
            ? await dwsWriteTasksService.cancelByConversationForStaff(
                conversationId,
                staffId,
              )
            : false;
      metrics.inc('agent_tool_confirmations_total', {
        result: cancelled || cancelledWrite ? 'cancelled' : 'none',
      });
      return cancelled || cancelledWrite
        ? '已取消待确认或待授权后自动执行的操作。'
        : '没有待确认的操作。';
    },
    remind: (message, args) =>
      tools.personalAssistant.handleRemindCommand(message, args),
    reports: (message, args) =>
      tools.personalAssistant.handleReportCommand(message, args),
    submitJob: async (message, prompt) => {
      const testcaseWorkspace = await snapshotTestcaseWorkspace(message);
      const job = await jobStore.enqueue({
        conversationId: message.conversationId,
        conversationType: message.conversationType,
        messageId: `job_${randomUUID()}`,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        kind: 'task',
        prompt,
        metadata: {
          source: 'command',
          requestedAt: Date.now(),
          ...(testcaseWorkspace
            ? {
                workspaceId: testcaseWorkspace.workspaceId,
                baseRevision: testcaseWorkspace.baseRevision,
                workspaceAutoSnapshotted: true,
              }
            : {}),
        },
      });
      metrics.inc('agent_jobs_total', { kind: 'task', status: 'queued' });
      logger.info(
        { jobId: job.id, conversationId: job.conversationId },
        'agent job enqueued',
      );
      return [
        `已提交后台任务 ${job.id.slice(0, 8)}，完成后会通过机器人单聊通知你。`,
        '查看进度：`/jobs`；查看详情：`/job-status <id>`；取消：`/job-cancel <id>`。',
      ].join('\n');
    },
    submitWorker: async (message, worker, prompt) => {
      if (!isWorkerName(worker)) {
        return '未知 Worker，可选：research、ops、report。';
      }
      const profile = runtimes.workerRegistry.get(worker);
      const testcaseWorkspace = await snapshotTestcaseWorkspace(message);
      const job = await jobStore.enqueue({
        conversationId: message.conversationId,
        conversationType: message.conversationType,
        messageId: `job_${randomUUID()}`,
        senderStaffId: message.senderStaffId,
        senderNick: message.senderNick,
        kind: 'worker',
        prompt,
        metadata: {
          source: 'command',
          worker,
          requestedAt: Date.now(),
          ...(testcaseWorkspace
            ? {
                workspaceId: testcaseWorkspace.workspaceId,
                baseRevision: testcaseWorkspace.baseRevision,
                workspaceAutoSnapshotted: true,
              }
            : {}),
        },
      });
      metrics.inc('agent_jobs_total', {
        kind: 'worker',
        status: 'queued',
        worker,
      });
      logger.info(
        { jobId: job.id, conversationId: job.conversationId, worker },
        'worker job enqueued',
      );
      return [
        `已提交 ${profile.title} 任务 ${job.id.slice(0, 8)}，完成后会通过机器人单聊通知你。`,
        `执行范围：${profile.description}。查看进度：\`/jobs\`；详情：\`/job-status <id>\`；取消：\`/job-cancel <id>\`。`,
      ].join('\n');
    },
    tasks: (message, args) => getSchedulers().taskService.handleCommand(message, args),
    group: async (message, args) => {
      const personKey = await resolveCommandPersonKey(message);
      if (args[0]?.toLowerCase() === 'report') {
        return memory.groupReport.handleCommand(message, args.slice(1));
      }
      return memory.groupWorkspace.handleCommand(message, args, personKey);
    },
    pref: async (message, args) =>
      memory.personSettings.handlePreferenceCommand(
        message,
        args,
        await resolveCommandPersonKey(message),
      ),
    privacy: async (message, args) =>
      memory.personSettings.handleConsentCommand(
        message,
        args,
        await resolveCommandPersonKey(message),
      ),
    memory: async (message, args) =>
      memory.personalMemory.handleCommand(
        message,
        args,
        await resolveCommandPersonKey(message),
      ),
    listJobs: async (message) =>
      formatJobList(
        await jobStore.list({
          conversationId: message.conversationId,
          limit: 10,
        }),
      ),
    jobStatus: async (message, id) => {
      const resolved = await getSchedulers().resolveJobForMessage(message, id);
      if ('error' in resolved) return resolved.error;
      return formatJob(resolved.job);
    },
    cancelJob: async (message, id) => {
      const resolved = await getSchedulers().resolveJobForMessage(message, id);
      if ('error' in resolved) return resolved.error;
      const { job } = resolved;
      if (
        job.senderStaffId !== message.senderStaffId &&
        !configCenter.isAdmin(message.senderStaffId)
      ) {
        return '只有任务发起人或管理员可以取消该任务。';
      }
      if (
        job.status === 'succeeded' ||
        job.status === 'failed' ||
        job.status === 'cancelled'
      ) {
        return `任务 ${job.id.slice(0, 8)} 已${formatJobStatus(job.status)}，无需取消。`;
      }
      const cancelled = await jobStore.cancel(job.id);
      if (!cancelled) return '任务状态已变化，请发送 /jobs 重新查看。';
      await jobStore.deleteCheckpoint?.(job.id).catch(() => undefined);
      metrics.inc('agent_jobs_total', {
        kind: cancelled.kind,
        status: 'cancelled',
      });
      logger.info({ jobId: job.id }, 'agent job cancelled');
      try {
        await getSchedulers().taskService.completeForJob(
          cancelled,
          'failed',
          '后台任务已取消',
        );
      } catch (error) {
        logger.warn(
          { jobId: job.id, error: errorText(error) },
          'failed to sync cancelled task thread',
        );
      }
      return `已取消后台任务 ${job.id.slice(0, 8)}。`;
    },
    resumeJob: async (message, id, note) => {
      const resolved = await getSchedulers().resolveJobForMessage(message, id);
      if ('error' in resolved) return resolved.error;
      const { job } = resolved;
      if (
        job.senderStaffId !== message.senderStaffId &&
        !configCenter.isAdmin(message.senderStaffId)
      ) {
        return '只有任务发起人或管理员可以恢复该任务。';
      }
      if (job.status !== 'paused') {
        return `任务 ${job.id.slice(0, 8)} 当前为「${formatJobStatus(job.status)}」，只有已暂停的任务可以恢复。`;
      }
      const trimmedNote = note?.trim().slice(0, 500) || undefined;
      const prompt = trimmedNote
        ? `${job.prompt}\n\n恢复时补充要求：${trimmedNote}`
        : undefined;
      const resumed = await jobStore.resume(
        job.id,
        prompt
          ? { prompt, ...(trimmedNote ? { resumeGuidance: trimmedNote } : {}) }
          : {},
      );
      if (!resumed) return '任务状态已变化，请发送 /jobs 重新查看。';
      metrics.inc('agent_jobs_total', { kind: resumed.kind, status: 'queued' });
      logger.info(
        { jobId: job.id, withNote: Boolean(trimmedNote) },
        'agent job resumed',
      );
      return [
        `已恢复后台任务 ${resumed.id.slice(0, 8)}，将重新排队执行。`,
        trimmedNote ? `已追加补充要求：${trimmedNote.slice(0, 200)}` : '',
        '查看进度：`/jobs`；再次取消：`/job-cancel <id>`。',
      ]
        .filter(Boolean)
        .join('\n');
    },
    reply: (message, text) =>
      replyTo(message, text, false, { recordActivation: false }),
  });
}
