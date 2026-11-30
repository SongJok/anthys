import { DWClient } from 'dingtalk-stream';
import type { MetricsRegistry } from '../admin-api/metrics.js';
import type { OtelExporter } from '../observability/OtelExporter.js';
import {
  formatTraceSenderNick,
  type TraceCollector,
} from '../admin-api/runtime.js';
import type { SharedStateStore } from '../cluster/SharedStateStore.js';
import type { DynamicConfigCenter } from '../config/DynamicConfigCenter.js';
import type { Database } from '../db/client.js';
import type {
  DrizzleGroupDirectory,
  DrizzleReActTraceStore,
} from '../db/configSchema.js';
import type { DrizzleWhitelistStore } from '../db/whitelistSchema.js';
import type { CardActionEvent } from '../dingtalk/CardActions.js';
import {
  OpenApiCardApi,
  type CardLogger,
  type CardStreamer,
} from '../dingtalk/CardStreamer.js';
import { StreamGateway, type StreamGatewayLogger } from '../dingtalk/StreamGateway.js';
import type { CommandRouter } from '../commands/CommandRouter.js';
import type { HarnessLogger } from '../harness/AgentHarness.js';
import type { RunControlRegistry } from '../harness/RunControlRegistry.js';
import type { DwsWriteTaskService } from '../tools/dws/DwsWriteTaskService.js';
import type { InboundMessage, RunResult } from '../types/core.js';
import type { AgentJobStore } from '../types/jobs.js';
import type { WhitelistService } from '../whitelist/WhitelistService.js';
import type { AgentRuntimesContext } from './agentRuntimes.js';
import type { BackgroundSchedulersContext } from './backgroundSchedulers.js';
import { errorText } from './envHelpers.js';
import { createBystanderFlow } from './ingress/bystanderFlow.js';
import { createCardDeliveryContext } from './ingress/cardDelivery.js';
import { createIngressCommandRouter } from './ingress/commandHandlers.js';
import { createDwsWriteRecovery } from './ingress/dwsWriteRecovery.js';
import { createTurnExecutor } from './ingress/turnExecution.js';
import type { MemoryAndBystanderContext } from './memoryAndBystander.js';
import type { ToolsAndGovernanceContext } from './toolsAndGovernance.js';

export interface DingTalkIngressDeps {
  db: Database;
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
  groupDirectory: DrizzleGroupDirectory;
  whitelistStore: DrizzleWhitelistStore;
  whitelist: WhitelistService;
  runControl: RunControlRegistry;
  metrics: MetricsRegistry;
  otelExporter?: OtelExporter;
  sharedState?: SharedStateStore;
  clusterEnabled: boolean;
  isLeader: () => boolean;
  redactionEnabled: boolean;
  harnessLogger: HarnessLogger;
  gatewayLogger: StreamGatewayLogger;
  cardLogger: CardLogger;
  tools: ToolsAndGovernanceContext;
  runtimes: AgentRuntimesContext;
  memory: MemoryAndBystanderContext;
  jobStore: AgentJobStore;
  getSchedulers: () => BackgroundSchedulersContext;
  setActiveClient: (client: DWClient | undefined) => void;
  resetTokenCache: () => void;
  getAccessToken: () => Promise<string>;
}

export interface DingTalkIngressContext {
  createStreamer: (
    message: InboundMessage,
    options?: { mention?: string; atAll?: boolean },
  ) => CardStreamer;
  resolveEmployeeDisplayName: (
    staffId: string | undefined,
  ) => Promise<string | undefined>;
  recordTrace: (
    collector: TraceCollector,
    message: InboundMessage,
    result: RunResult | null,
    proactive: boolean,
  ) => Promise<void>;
  dwsWriteTasksService: DwsWriteTaskService;
  startGateway: () => Promise<void>;
  startGatewayIfLeader: () => Promise<void>;
  stopGateway: () => void;
  rebuildGatewayForCredentials: () => void;
  refreshBystanderListenGroups: () => Promise<void>;
  startBystanderListener: () => Promise<void>;
  stopBystanderListener: () => void;
  isStreamConnected: () => boolean;
  isBystanderListenRunning: () => boolean;
  getAllowedListenConversations: () => Iterable<string>;
  getGatewaySeen: (messageId: string) => boolean;
}

/** 初始化钉钉交互流水线（AI 卡片、命令路由、延迟多模态增强、Async ReAct Handoff、旁听漏斗、DWS 授权恢复） */
export async function setupDingTalkIngress(
  deps: DingTalkIngressDeps,
): Promise<DingTalkIngressContext> {
  const {
    db,
    configCenter,
    traceStore,
    feedbackStore,
    groupDirectory,
    whitelistStore,
    whitelist,
    runControl,
    metrics,
    otelExporter,
    sharedState,
    clusterEnabled,
    isLeader,
    redactionEnabled,
    harnessLogger: logger,
    gatewayLogger,
    cardLogger,
    tools,
    runtimes,
    memory,
    jobStore,
    getSchedulers,
    setActiveClient,
    resetTokenCache,
    getAccessToken,
  } = deps;

  let gateway: StreamGateway | undefined;
  let streamConnected = false;
  let commandRouterRef: CommandRouter | undefined;
  let addAllowedConversationRef: (conversationId: string) => void = () => undefined;

  const delivery = createCardDeliveryContext({
    configCenter,
    traceStore,
    whitelistStore,
    whitelist,
    runControl,
    metrics,
    ...(otelExporter ? { otelExporter } : {}),
    redactionEnabled,
    logger,
    cardLogger,
    tools,
    memory,
    getAccessToken,
  });

  const turnExecutor = createTurnExecutor({
    configCenter,
    groupDirectory,
    runControl,
    metrics,
    logger,
    tools,
    memory,
    jobStore,
    delivery,
    getCommandRouter: () => {
      if (!commandRouterRef) throw new Error('command router not ready');
      return commandRouterRef;
    },
    onBystanderGroupDiscovered: (conversationId) =>
      addAllowedConversationRef(conversationId),
  });

  const dwsRecovery = await createDwsWriteRecovery({
    db,
    logger,
    tools,
    memory,
    runControl,
    replyTo: (msg, text, proactive) => delivery.replyTo(msg, text, proactive),
    handleIncoming: (msg, opts) => turnExecutor.handleIncoming(msg, opts),
  });

  const commandRouter = createIngressCommandRouter({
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
    dwsWriteTasksService: dwsRecovery.dwsWriteTasksService,
    getSchedulers,
    isStreamConnected: () => streamConnected,
    resolveCommandPersonKey: dwsRecovery.resolveCommandPersonKey,
    snapshotTestcaseWorkspace: turnExecutor.snapshotTestcaseWorkspace,
    replyTo: (msg, text, proactive, opts) =>
      delivery.replyTo(msg, text, proactive, opts),
    retryLastMessage: (last) => {
      void turnExecutor.handleIncoming(last, { bypassDeliveryArbiter: true });
    },
  });
  commandRouterRef = commandRouter;

  dwsRecovery.subscribeAuthEvents();

  const bystanderFlow = createBystanderFlow({
    db,
    configCenter,
    groupDirectory,
    whitelist,
    runControl,
    metrics,
    logger,
    cardLogger,
    tools,
    memory,
    delivery,
    turnExecutor,
    getCommandRouter: () => commandRouter,
    getGatewayHasSeen: (messageId) => gateway?.hasSeen(messageId) === true,
  });
  addAllowedConversationRef = bystanderFlow.addAllowedConversation;

  const gatewayOptions = () => ({
    logger: gatewayLogger,
    transcriptBuffer: memory.transcriptBuffer,
    ...(sharedState ? { dedupeStore: sharedState } : {}),
    whitelist,
    handler: (message: InboundMessage) => turnExecutor.handleIncoming(message),
    cardActionHandler: async (action: CardActionEvent) => {
      const allowed = await whitelist.isStaffAllowed(
        action.userId ?? '',
        action.nick,
      );
      if (!allowed) {
        logger.info(
          {
            actionId: action.actionId,
            conversationId: action.conversationId,
            userId: action.userId,
          },
          'card action denied by user whitelist',
        );
        return;
      }
      const cardUserName =
        action.nick?.trim() ||
        (await delivery.resolveEmployeeDisplayName(action.userId));
      const senderStaffId = action.userId || `card_user_${action.conversationId}`;
      const senderNick = formatTraceSenderNick({
        senderNick: '卡片用户',
        source: 'card_action',
        ...(cardUserName ? { employeeName: cardUserName } : {}),
      });

      if (action.actionKind === 'feedback' && action.rating) {
        const ratingLabel = action.rating === 'up' ? '👍 有用' : '👎 有误/需改进';
        const content = [
          `[卡片反馈:${action.rating}]`,
          action.command.replace(/^\/feedback\s*/u, '').trim() || ratingLabel,
          ...(action.traceId ? [`trace=${action.traceId}`] : []),
          ...(action.outTrackId ? [`card=${action.outTrackId}`] : []),
        ].join(' ');
        await feedbackStore.append({
          conversationId: action.conversationId,
          messageId:
            action.targetMessageId ||
            action.outTrackId ||
            `card_fb_${Date.now()}`,
          senderStaffId,
          senderNick,
          content,
        });
        metrics.inc('agent_feedback_total');
        metrics.inc('agent_card_feedback_total', { rating: action.rating });
        return;
      }

      let resolvedCommand = action.command;
      if (action.actionKind === 'convert_to_job' && resolvedCommand === '/job') {
        const prev =
          (action.targetMessageId
            ? runControl.messageById(action.targetMessageId)
            : null) ?? runControl.lastMessage(action.conversationId);
        if (prev?.text.trim()) {
          resolvedCommand = `/job ${prev.text.trim()}`;
        }
      }

      const message: InboundMessage = {
        messageId: `card_${action.actionId}_${action.outTrackId || action.conversationId}_${Date.now()}`,
        conversationId: action.conversationId,
        conversationType: action.conversationType,
        senderStaffId,
        senderNick,
        isAtBot: true,
        text: resolvedCommand,
        rawPayload: {
          source: 'card_action',
          actionId: action.actionId,
          actionKind: action.actionKind,
          outTrackId: action.outTrackId,
          ...(action.pendingActionId
            ? { pendingActionId: action.pendingActionId }
            : {}),
        },
        timestamp: Date.now(),
      };
      await commandRouter.tryHandle(message);
    },
    bystanderHandler: bystanderFlow.handleBystanderMessage,
    claimMessage: (messageId: string) =>
      memory.activationGuard.claimMessageId(messageId),
    markStreamHandled: (messageId: string) =>
      memory.activationGuard.markStreamHandled(messageId),
  });

  const startGateway = async (): Promise<void> => {
    const dingtalk = configCenter.getDingTalkConfig();
    const client = new DWClient({
      clientId: dingtalk.clientId,
      clientSecret: dingtalk.clientSecret,
      keepAlive: true,
    });
    setActiveClient(client);
    resetTokenCache();
    delivery.cardApiRef.current = new OpenApiCardApi({
      clientId: dingtalk.clientId,
      clientSecret: dingtalk.clientSecret,
      getAccessToken,
      logger: cardLogger,
    });
    const next = new StreamGateway({ client, ...gatewayOptions() });
    await next.start();
    gateway = next;
    streamConnected = true;
    metrics.set('agent_stream_connected', 1);
  };

  const startGatewayIfLeader = async (): Promise<void> => {
    if (clusterEnabled && !isLeader()) return;
    if (gateway) return;
    await startGateway();
  };

  const stopGateway = (): void => {
    streamConnected = false;
    metrics.set('agent_stream_connected', 0);
    gateway?.stop();
    gateway = undefined;
  };

  const rebuildGatewayForCredentials = (): void => {
    stopGateway();
    void startGatewayIfLeader()
      .then(() => logger.info({}, 'stream gateway rebuilt'))
      .catch((error) =>
        logger.error({ error: errorText(error) }, 'stream gateway rebuild failed'),
      );
  };

  // 空载时也要写入并发 gauge，否则监控无法区分「0 在途」与「没有数据」
  turnExecutor.refreshLoadMetrics();
  bystanderFlow.subscribeActivationPolicyLifecycle();

  return {
    createStreamer: delivery.createStreamer,
    resolveEmployeeDisplayName: delivery.resolveEmployeeDisplayName,
    recordTrace: delivery.recordTrace,
    dwsWriteTasksService: dwsRecovery.dwsWriteTasksService,
    startGateway,
    startGatewayIfLeader,
    stopGateway,
    rebuildGatewayForCredentials,
    refreshBystanderListenGroups: bystanderFlow.refreshBystanderListenGroups,
    startBystanderListener: bystanderFlow.startBystanderListener,
    stopBystanderListener: bystanderFlow.stopBystanderListener,
    isStreamConnected: () => streamConnected,
    isBystanderListenRunning: bystanderFlow.isBystanderListenRunning,
    getAllowedListenConversations: bystanderFlow.getAllowedListenConversations,
    getGatewaySeen: (messageId) => gateway?.hasSeen(messageId) === true,
  };
}
