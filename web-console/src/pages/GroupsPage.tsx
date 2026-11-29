import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import { api } from '../api';
import { formatShanghaiDateTime } from '../time';
import type {
  ActivationDecisionRecord,
  DefaultGroupPolicy,
  GroupActivationRuntime,
  GroupDirectoryEntry,
  GroupModelProvider,
  GroupPolicy,
  KnownGroup,
} from '../types';

interface ModelRouteForm {
  enabled: boolean;
  provider: GroupModelProvider;
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
  temperature: number | null;
  thinking: 'off' | 'auto' | 'low' | 'high' | 'max' | '';
  maxTokens: number | null;
}

const ACTIVATION_DEFAULTS = {
  activationEnabled: true,
  activationTtlSeconds: 300,
  activationConfidence: 0.7,
  activationDebounceMs: 1500,
  activationJudgeTimeoutMs: 8000,
  activationModelRole: 'proactive',
  activationMaxReplies: 0,
  activationReplyWindowSeconds: 600,
  activationReplyLockSeconds: 180,
  activationRefreshOnScheduled: false,
  activationShadowMode: false,
} as const;

function isQaModeActive(
  policy: Pick<GroupPolicy, 'qaModeEnabled' | 'qaModeExpiresAt'> | undefined,
  now = Date.now(),
): boolean {
  return (
    policy?.qaModeEnabled === true &&
    (policy.qaModeExpiresAt === undefined ||
      policy.qaModeExpiresAt <= 0 ||
      policy.qaModeExpiresAt > now)
  );
}

function formatRemainingSeconds(seconds: number): string {
  if (seconds <= 0) return '0秒';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins === 0) return `${secs}秒`;
  return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
}

const OUTCOME_TAG: Record<string, { color?: string; label: string }> = {
  replied: { color: 'green', label: '已激活回复' },
  shadow_mode: { color: 'blue', label: '影子命中' },
  not_directed: { label: '非对机器人' },
  no_reply_needed: { color: 'cyan', label: '无需回复' },
  low_confidence: { color: 'gold', label: '置信度不足' },
  budget_exhausted: { color: 'orange', label: '预算耗尽' },
  circuit_open: { color: 'red', label: '判官熔断' },
  judge_error: { color: 'red', label: '判官异常' },
  context_moved: { label: '上下文已更新' },
  stream_handled: { label: '主链已处理' },
  reply_locked: { color: 'orange', label: '回复锁忙' },
  commit_blocked: { color: 'orange', label: '提交阻断' },
  reply_failed: { color: 'red', label: '回复失败' },
  stale_message: { label: '消息超时' },
  qa_mode: { color: 'purple', label: '答疑接管' },
};

interface PolicyForm
  extends Required<Pick<GroupPolicy, keyof typeof ACTIVATION_DEFAULTS>> {
  bystanderEnabled: boolean;
  proactiveReplyEnabled: boolean;
  silentInvestigationEnabled: boolean;
  cooldownSeconds: number;
  slidingWindowSize: number;
  confidenceThreshold: number;
  triggerTopics: string[];
}

export default function GroupsPage() {
  const [groups, setGroups] = useState<KnownGroup[]>([]);
  const [defaults, setDefaults] = useState<DefaultGroupPolicy | null>(null);
  const [loading, setLoading] = useState(false);
  const [modal, setModal] = useState<{
    open: boolean;
    mode: 'group' | 'default';
    group?: KnownGroup;
  }>({ open: false, mode: 'group' });
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<PolicyForm>();

  const [modelModal, setModelModal] = useState<{
    open: boolean;
    group?: KnownGroup;
    exists?: boolean;
    apiKeyConfigured?: boolean;
    updatedAt?: number;
  }>({ open: false });
  const [modelSaving, setModelSaving] = useState(false);
  const [modelForm] = Form.useForm<ModelRouteForm>();
  const [activationModal, setActivationModal] = useState<{
    open: boolean;
    loading: boolean;
    group?: KnownGroup;
    runtime?: GroupActivationRuntime;
    recentDecisions: ActivationDecisionRecord[];
  }>({ open: false, loading: false, recentDecisions: [] });
  const [directoryItems, setDirectoryItems] = useState<GroupDirectoryEntry[]>([]);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [syncingDirectory, setSyncingDirectory] = useState(false);
  const [directoryQuery, setDirectoryQuery] = useState('');
  const [onlyWithBots, setOnlyWithBots] = useState(true);

  const loadDirectory = useCallback(
    async (query = directoryQuery, withBots = onlyWithBots) => {
      setDirectoryLoading(true);
      try {
        const res = await api.groupDirectory({
          ...(query.trim() ? { query: query.trim() } : {}),
          ...(withBots ? { onlyWithBots: true } : {}),
          limit: 500,
        });
        setDirectoryItems(res.items);
      } catch (error) {
        message.error(error instanceof Error ? error.message : String(error));
      } finally {
        setDirectoryLoading(false);
      }
    },
    [directoryQuery, onlyWithBots],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.groups();
      setGroups(result.groups);
      setDefaults(result.defaults);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    void loadDirectory();
  }, [load, loadDirectory]);

  const handleSyncDirectory = async () => {
    setSyncingDirectory(true);
    try {
      const { result } = await api.syncGroupDirectory(true);
      message.success(
        `群与机器人目录已同步至数据库：共 ${result.total} 个群（含机器人 ${result.withBots} 个，新增 ${result.created}，更新 ${result.updated}）`,
      );
      await Promise.all([load(), loadDirectory()]);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncingDirectory(false);
    }
  };

  const populatePolicyForm = (
    source: DefaultGroupPolicy | GroupPolicy | undefined,
  ) => {
    form.setFieldsValue({
      bystanderEnabled: source?.bystanderEnabled ?? defaults?.bystanderEnabled ?? true,
      proactiveReplyEnabled:
        source?.proactiveReplyEnabled ?? defaults?.proactiveReplyEnabled ?? true,
      silentInvestigationEnabled:
        source?.silentInvestigationEnabled ??
        defaults?.silentInvestigationEnabled ??
        true,
      cooldownSeconds: source?.cooldownSeconds ?? defaults?.cooldownSeconds ?? 180,
      slidingWindowSize: source?.slidingWindowSize ?? defaults?.slidingWindowSize ?? 20,
      confidenceThreshold:
        source?.confidenceThreshold ?? defaults?.confidenceThreshold ?? 0.82,
      triggerTopics: source?.triggerTopics ?? defaults?.triggerTopics ?? [],
      activationEnabled:
        source?.activationEnabled ??
        defaults?.activationEnabled ??
        ACTIVATION_DEFAULTS.activationEnabled,
      activationTtlSeconds:
        source?.activationTtlSeconds ??
        defaults?.activationTtlSeconds ??
        ACTIVATION_DEFAULTS.activationTtlSeconds,
      activationConfidence:
        source?.activationConfidence ??
        defaults?.activationConfidence ??
        ACTIVATION_DEFAULTS.activationConfidence,
      activationDebounceMs:
        source?.activationDebounceMs ??
        defaults?.activationDebounceMs ??
        ACTIVATION_DEFAULTS.activationDebounceMs,
      activationJudgeTimeoutMs:
        source?.activationJudgeTimeoutMs ??
        defaults?.activationJudgeTimeoutMs ??
        ACTIVATION_DEFAULTS.activationJudgeTimeoutMs,
      activationModelRole:
        source?.activationModelRole ??
        defaults?.activationModelRole ??
        ACTIVATION_DEFAULTS.activationModelRole,
      activationMaxReplies:
        source?.activationMaxReplies ??
        defaults?.activationMaxReplies ??
        ACTIVATION_DEFAULTS.activationMaxReplies,
      activationReplyWindowSeconds:
        source?.activationReplyWindowSeconds ??
        defaults?.activationReplyWindowSeconds ??
        ACTIVATION_DEFAULTS.activationReplyWindowSeconds,
      activationReplyLockSeconds:
        source?.activationReplyLockSeconds ??
        defaults?.activationReplyLockSeconds ??
        ACTIVATION_DEFAULTS.activationReplyLockSeconds,
      activationRefreshOnScheduled:
        source?.activationRefreshOnScheduled ??
        defaults?.activationRefreshOnScheduled ??
        ACTIVATION_DEFAULTS.activationRefreshOnScheduled,
      activationShadowMode:
        source?.activationShadowMode ??
        defaults?.activationShadowMode ??
        ACTIVATION_DEFAULTS.activationShadowMode,
    });
  };

  const openEdit = (group: KnownGroup) => {
    setModal({ open: true, mode: 'group', group });
    populatePolicyForm(group.policy);
  };

  const openDefaultEdit = () => {
    if (!defaults) return;
    setModal({ open: true, mode: 'default' });
    populatePolicyForm(defaults);
  };

  const save = async (values: PolicyForm) => {
    setSaving(true);
    try {
      if (modal.mode === 'default') {
        await api.updateDefaultGroupPolicy(values);
        message.success('全局默认策略已热更新');
      } else {
        if (!modal.group) return;
        await api.updateGroupPolicy(modal.group.conversationId, values);
        message.success('群策略已热更新');
      }
      setModal({ open: false, mode: 'group' });
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const closeActivation = async (group: KnownGroup) => {
    try {
      const result = await api.closeGroupActivation(group.conversationId);
      message.success(
        result.closed
          ? '已结束该群当前激活窗口'
          : '该群当前没有激活中的窗口',
      );
      await load();
      return result.runtime;
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };

  const loadActivationDetail = async (group: KnownGroup) => {
    setActivationModal((prev) => ({
      ...prev,
      open: true,
      loading: true,
      group,
    }));
    try {
      const res = await api.groupActivation(group.conversationId, 20);
      setActivationModal({
        open: true,
        loading: false,
        group,
        runtime: res.runtime,
        recentDecisions: res.recentDecisions,
      });
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      setActivationModal((prev) => ({ ...prev, loading: false }));
    }
  };

  const openModelRoute = async (group: KnownGroup) => {
    try {
      const result = await api.groupModelRoute(group.conversationId);
      const route = result.route;
      modelForm.setFieldsValue({
        enabled: route?.enabled ?? true,
        provider: route?.provider ?? '',
        baseUrl: route?.baseUrl ?? '',
        apiKeyEnv: route?.apiKeyEnv ?? '',
        model: route?.model ?? '',
        temperature: route?.temperature ?? null,
        thinking: route?.thinking ?? '',
        maxTokens: route?.maxTokens ?? null,
      });
      setModelModal({
        open: true,
        group,
        exists: Boolean(route),
        apiKeyConfigured: result.apiKeyConfigured ?? false,
        ...(route ? { updatedAt: route.updatedAt } : {}),
      });
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const saveModelRoute = async (values: ModelRouteForm) => {
    if (!modelModal.group) return;
    setModelSaving(true);
    try {
      const result = await api.updateGroupModelRoute(
        modelModal.group.conversationId,
        {
          enabled: values.enabled,
          provider: values.provider ?? '',
          baseUrl: values.baseUrl ?? '',
          apiKeyEnv: values.apiKeyEnv ?? '',
          model: values.model ?? '',
          temperature:
            values.temperature === undefined ? null : values.temperature,
          thinking: values.thinking ?? '',
          maxTokens: values.maxTokens === undefined ? null : values.maxTokens,
        },
      );
      message.success(
        result.apiKeyConfigured || !result.route.apiKeyEnv
          ? '群模型路由已保存，下一条消息立即生效'
          : `路由已保存，但环境变量 ${result.route.apiKeyEnv} 未配置，调用会失败`,
      );
      setModelModal((prev) => ({
        ...prev,
        exists: true,
        apiKeyConfigured: result.apiKeyConfigured,
      }));
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setModelSaving(false);
    }
  };

  const removeModelRoute = async () => {
    if (!modelModal.group) return;
    setModelSaving(true);
    try {
      await api.deleteGroupModelRoute(modelModal.group.conversationId);
      message.success('已删除群模型路由，该群回落到默认模型');
      setModelModal({ open: false });
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setModelSaving(false);
    }
  };

  const muteAll = async () => {
    try {
      const result = await api.emergencyMute();
      message.success(
        `已紧急静音（含群激活）：默认策略${result.muted.length ? ` + ${result.muted.length} 个群` : ''}`,
      );
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        title="全局默认旁听策略"
        className="console-card"
        extra={
          <Space size={8}>
            <Button onClick={openDefaultEdit} disabled={!defaults}>
              配置默认策略
            </Button>
            <Popconfirm
              title="确认紧急静音全部群聊的旁听、主动回复和群激活？"
              description="将关闭全局默认及所有群策略中的旁听、主动回复、答疑与群激活，期间不再进行群激活判定或回复。"
              onConfirm={() => void muteAll()}
            >
              <Button danger>一键紧急静音（含群激活）</Button>
            </Popconfirm>
          </Space>
        }
      >
        {defaults ? (
          <Descriptions column={3} size="small">
            <Descriptions.Item label="旁听">
              {defaults.bystanderEnabled ? <Tag color="green">开启</Tag> : <Tag>关闭</Tag>}
            </Descriptions.Item>
            <Descriptions.Item label="非@主动回复">
              {defaults.proactiveReplyEnabled ? (
                <Tag color="green">开启</Tag>
              ) : (
                <Tag>关闭</Tag>
              )}
            </Descriptions.Item>
            <Descriptions.Item label="静默调查">
              {defaults.silentInvestigationEnabled ? (
                <Tag color="green">开启</Tag>
              ) : (
                <Tag>关闭</Tag>
              )}
            </Descriptions.Item>
            <Descriptions.Item label="群激活">
              {defaults.activationEnabled ? <Tag color="green">开启</Tag> : <Tag>关闭</Tag>}
            </Descriptions.Item>
            <Descriptions.Item label="群激活 TTL">
              {defaults.activationTtlSeconds ?? ACTIVATION_DEFAULTS.activationTtlSeconds} 秒
              {((defaults.activationTtlSeconds ?? ACTIVATION_DEFAULTS.activationTtlSeconds) %
                60 ===
              0
                ? `（${(defaults.activationTtlSeconds ?? ACTIVATION_DEFAULTS.activationTtlSeconds) / 60} 分钟）`
                : '')}
            </Descriptions.Item>
            <Descriptions.Item label="群激活判官阈值">
              {defaults.activationConfidence ?? ACTIVATION_DEFAULTS.activationConfidence}
            </Descriptions.Item>
            <Descriptions.Item label="群激活判官超时">
              {defaults.activationJudgeTimeoutMs ??
                ACTIVATION_DEFAULTS.activationJudgeTimeoutMs}{' '}
              毫秒
            </Descriptions.Item>
            <Descriptions.Item label="群激活判官模型">
              {(defaults.activationModelRole ?? ACTIVATION_DEFAULTS.activationModelRole) ===
              'default'
                ? '默认模型（default）'
                : '主动回复模型（proactive）'}
            </Descriptions.Item>
            <Descriptions.Item label="群激活影子模式">
              <Space size={4}>
                {defaults.activationShadowMode ? (
                  <Tag color="blue">开启</Tag>
                ) : (
                  <Tag>关闭</Tag>
                )}
                <Typography.Text type="secondary">只判定，不新增激活回复</Typography.Text>
              </Space>
            </Descriptions.Item>
            <Descriptions.Item label="冷却时间">
              {defaults.cooldownSeconds} 秒
            </Descriptions.Item>
            <Descriptions.Item label="滑动窗口">{defaults.slidingWindowSize}</Descriptions.Item>
            <Descriptions.Item label="置信度阈值">
              {defaults.confidenceThreshold}
            </Descriptions.Item>
            <Descriptions.Item label="触发话题">
              {defaults.triggerTopics.join('、') || '-'}
            </Descriptions.Item>
          </Descriptions>
        ) : (
          <Alert type="info" message="暂无默认策略数据" />
        )}
      </Card>

      <Card
        title="已接入钉钉群"
        className="console-card"
        extra={<Button onClick={() => void load()}>刷新</Button>}
      >
        <Table<KnownGroup>
          rowKey="conversationId"
          size="small"
          loading={loading}
          dataSource={groups}
          pagination={false}
          columns={[
            { title: '群 ID', dataIndex: 'conversationId' },
            {
              title: '群名称',
              dataIndex: 'title',
              render: (value: string | null) => value ?? '-',
            },
            {
              title: '群内机器人',
              key: 'bots',
              render: (_, row) =>
                row.bots && row.bots.length > 0 ? (
                  <Space size={[4, 4]} wrap>
                    {row.bots.map((bot) => (
                      <Tag key={`${bot.openBotId}:${bot.name}`}>{bot.name}</Tag>
                    ))}
                  </Space>
                ) : (
                  '-'
                ),
            },
            {
              title: '旁听',
              key: 'bystander',
              render: (_, row) => {
                const enabled =
                  row.policy?.bystanderEnabled ?? defaults?.bystanderEnabled ?? false;
                const listening = row.listening === true;
                if (enabled && listening) {
                  return (
                    <Tooltip title="已订阅长连接，群内非 @ 消息会进入旁听判定">
                      <Tag color="green">生效</Tag>
                    </Tooltip>
                  );
                }
                if (enabled && !listening) {
                  return (
                    <Tooltip title="策略已开启，当前运行态暂未纳入长连接（可能尚未完成目录同步或刚新增）；点击「同步组织群目录」或在本群 @ 一次即可立即纳入">
                      <Tag color="orange">未订阅</Tag>
                    </Tooltip>
                  );
                }
                if (!enabled && listening) {
                  return (
                    <Tooltip title="该群由 BYSTANDER_LISTEN_GROUPS 订阅，但群策略关闭了旁听，非 @ 消息会被判定丢弃">
                      <Tag color="blue">策略关闭</Tag>
                    </Tooltip>
                  );
                }
                return <Tag>关闭</Tag>;
              },
            },
            {
              title: '非@主动回复',
              key: 'proactive',
              render: (_, row) =>
                (row.policy?.proactiveReplyEnabled ?? defaults?.proactiveReplyEnabled) ? (
                  <Tag color="green">开启</Tag>
                ) : (
                  <Tag>关闭</Tag>
                ),
            },
            {
              title: '静默调查',
              key: 'investigation',
              render: (_, row) =>
                (row.policy?.silentInvestigationEnabled ??
                defaults?.silentInvestigationEnabled) ? (
                  <Tag color="green">开启</Tag>
                ) : (
                  <Tag>关闭</Tag>
                ),
            },
            {
              title: '答疑模式',
              key: 'qaMode',
              render: (_, row) => {
                if (row.policy?.qaModeEnabled !== true) return <Tag>关闭</Tag>;
                const expiresAt = row.policy?.qaModeExpiresAt ?? 0;
                if (expiresAt > 0 && expiresAt <= Date.now()) {
                  return (
                    <Tooltip title={`已于 ${formatShanghaiDateTime(expiresAt)} 到期，如需继续请在群里重新开启`}>
                      <Tag color="orange">已到期</Tag>
                    </Tooltip>
                  );
                }
                return (
                  <Tooltip
                    title={
                      expiresAt > 0
                        ? `限时答疑生效中，${formatShanghaiDateTime(expiresAt)} 到期；期间非 @ 提问也会自主判断回答`
                        : '长期答疑生效中；期间非 @ 提问也会自主判断回答'
                    }
                  >
                    <Tag color="green">答疑中</Tag>
                  </Tooltip>
                );
              },
            },
            {
              title: '群激活',
              key: 'activation',
              render: (_, row) => {
                const policy = row.policy ?? defaults;
                const runtime = row.activationRuntime;
                const runtimeBadge = runtime?.active ? (
                  <Tooltip
                    title={`当前窗口激活中：剩余 ${formatRemainingSeconds(runtime.remainingSeconds)}，已回复 ${runtime.replyCount} 次，触发方式 ${runtime.lastTrigger === 'at' ? '@触发' : runtime.lastTrigger === 'reply' ? '回复续期' : '-'}${runtime.lastAtSenderNick ? `（最近 @：${runtime.lastAtSenderNick}）` : ''}${runtime.lastTargetNick ? `，最近回复对象：${runtime.lastTargetNick}` : ''}`}
                  >
                    <Tag color="cyan">
                      {`激活中 剩 ${formatRemainingSeconds(runtime.remainingSeconds)} · 已回 ${runtime.replyCount}`}
                    </Tag>
                  </Tooltip>
                ) : null;

                const renderStatusTag = () => {
                  if (policy?.activationEnabled !== true) {
                    return (
                      <Tooltip title="群激活默认关闭，需要按群开启">
                        <Tag>关闭</Tag>
                      </Tooltip>
                    );
                  }
                  if (isQaModeActive(policy)) {
                    return (
                      <Tooltip title="答疑模式完全优先于群激活判官，生效期间按答疑策略处理非 @ 提问">
                        <Tag color="purple">答疑优先</Tag>
                      </Tooltip>
                    );
                  }
                  const bystanderOn =
                    row.policy?.bystanderEnabled ??
                    defaults?.bystanderEnabled ??
                    false;
                  const proactiveOn =
                    row.policy?.proactiveReplyEnabled ??
                    defaults?.proactiveReplyEnabled ??
                    false;
                  if (!bystanderOn || !proactiveOn) {
                    const missing = [
                      !bystanderOn ? '旁听' : '',
                      !proactiveOn ? '非@主动回复' : '',
                    ]
                      .filter(Boolean)
                      .join('、');
                    return (
                      <Tooltip
                        title={`群激活已开启，但${missing}总开关关闭，非 @ 消息无法进入激活判定或回复`}
                      >
                        <Tag color="orange">依赖关闭</Tag>
                      </Tooltip>
                    );
                  }
                  if (row.listening !== true) {
                    return (
                      <Tooltip title="群激活策略已开启，当前运行态暂未纳入长连接；同步组织群目录或在群内 @ 一次后会立即纳入">
                        <Tag color="orange">未订阅</Tag>
                      </Tooltip>
                    );
                  }
                  if (policy.activationShadowMode === true) {
                    return (
                      <Tooltip title="影子模式只运行判官判定并记录，不新增回复">
                        <Tag color="blue">影子</Tag>
                      </Tooltip>
                    );
                  }
                  return (
                    <Tooltip title="已订阅旁听长连接；每次 @ 或成功回复后续期群激活窗口">
                      <Tag color="green">生效</Tag>
                    </Tooltip>
                  );
                };
                const statusTag = renderStatusTag();
                return runtimeBadge ? (
                  <Space size={4} wrap>
                    {statusTag}
                    {runtimeBadge}
                  </Space>
                ) : (
                  statusTag
                );
              },
            },
            {
              title: '冷却时间',
              key: 'cooldown',
              render: (_, row) =>
                `${row.policy?.cooldownSeconds ?? defaults?.cooldownSeconds ?? '-'} 秒`,
            },
            {
              title: '最近活跃',
              dataIndex: 'lastActiveAt',
              render: (value: number | null) =>
                value ? formatShanghaiDateTime(value) : '-',
            },
            {
              title: '操作',
              key: 'actions',
              width: 320,
              render: (_, row) => (
                <Space size={4} wrap>
                  <Button size="small" onClick={() => openEdit(row)}>
                    配置策略
                  </Button>
                  <Button size="small" onClick={() => void openModelRoute(row)}>
                    模型路由
                  </Button>
                  <Button
                    size="small"
                    onClick={() => void loadActivationDetail(row)}
                  >
                    激活详情
                  </Button>
                  {row.activationRuntime?.active ? (
                    <Popconfirm
                      title="确认立即结束该群当前激活窗口？"
                      description="后续非 @ 消息将恢复默认旁听逻辑，直到下次 @ 或自动触发再续期。"
                      onConfirm={() => void closeActivation(row)}
                    >
                      <Button size="small" danger>
                        结束激活
                      </Button>
                    </Popconfirm>
                  ) : null}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card
        title="组织群与机器人目录（数据库）"
        className="console-card"
        extra={
          <Space>
            <Input.Search
              allowClear
              placeholder="按群名、群 ID 或机器人名筛选"
              value={directoryQuery}
              onChange={(e) => setDirectoryQuery(e.target.value)}
              onSearch={(val) => void loadDirectory(val, onlyWithBots)}
              style={{ width: 240 }}
            />
            <Space size={4}>
              <Switch
                size="small"
                checked={onlyWithBots}
                onChange={(checked) => {
                  setOnlyWithBots(checked);
                  void loadDirectory(directoryQuery, checked);
                }}
              />
              <Typography.Text type="secondary">仅含机器人</Typography.Text>
            </Space>
            <Button
              loading={syncingDirectory}
              onClick={() => void handleSyncDirectory()}
            >
              从 DWS 同步群与机器人
            </Button>
          </Space>
        }
      >
        <Table<GroupDirectoryEntry>
          rowKey="conversationId"
          size="small"
          loading={directoryLoading}
          dataSource={directoryItems}
          pagination={{ pageSize: 10, showSizeChanger: true }}
          columns={[
            { title: '群名称', dataIndex: 'name', width: 220 },
            { title: '群 ID', dataIndex: 'conversationId', ellipsis: true },
            {
              title: '已装机器人',
              key: 'bots',
              render: (_, row) =>
                row.bots.length > 0 ? (
                  <Space size={[4, 4]} wrap>
                    {row.bots.map((bot) => (
                      <Tag key={`${bot.openBotId}:${bot.name}`}>{bot.name}</Tag>
                    ))}
                  </Space>
                ) : (
                  '-'
                ),
            },
            {
              title: '同步时间',
              dataIndex: 'syncedAt',
              width: 170,
              render: (value: string) => formatShanghaiDateTime(value),
            },
            {
              title: '操作',
              key: 'actions',
              width: 120,
              render: (_, row) => (
                <Button
                  size="small"
                  onClick={() => {
                    const existing = groups.find(
                      (g) => g.conversationId === row.conversationId,
                    );
                    openEdit(
                      existing ?? {
                        conversationId: row.conversationId,
                        title: row.name || null,
                        conversationType: '2',
                        bystanderEnabled: null,
                        proactiveReplyEnabled: null,
                        lastActiveAt: null,
                        bots: row.bots,
                        botCount: row.botCount,
                      },
                    );
                  }}
                >
                  配置策略
                </Button>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title={
          modal.mode === 'default'
            ? '配置全局默认旁听策略'
            : `配置群策略：${modal.group?.title ?? modal.group?.conversationId ?? ''}`
        }
        open={modal.open}
        confirmLoading={saving}
        onCancel={() => setModal({ open: false, mode: 'group' })}
        onOk={() => void form.submit()}
        okText="保存并热更新"
        width={720}
      >
        {modal.mode === 'group' && modal.group && modal.group.listening !== true ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="该群当前暂未出现在实时监听名单中"
            description="全局默认旁听开启时，组织内已有及新加入的群都会自动纳入实时监听；保存本群开启策略、在群内 @ 一次或同步目录后可立即加入。"
          />
        ) : null}
        {modal.mode === 'default' ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="全局默认策略说明"
            description="组织内所有包含本机器人的现有及未来新群均默认继承此配置；默认开启时会自动纳入实时监听（支持 @ 激活、免 @ 连续对话与答疑模式），仅显式关闭旁听的群会被排除。"
          />
        ) : null}
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="群激活说明"
          description="默认开启，支持按群关闭；每次 @ 或成功回复后续期 5 分钟（TTL 可调）；答疑模式（支持 @ 或免 @ 开关）完全优先；影子模式只记录激活判定、不新增激活回复，仍回退原旁听判定；定时播报续期默认关闭；回复次数上限为 0 时不限次数。"
        />
        <Form form={form} layout="vertical" onFinish={save}>
          <Form.Item label="开启旁听" name="bystanderEnabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            label="非@主动回复"
            name="proactiveReplyEnabled"
            valuePropName="checked"
          >
            <Switch />
          </Form.Item>
          <Form.Item
            label="静默只读调查"
            name="silentInvestigationEnabled"
            valuePropName="checked"
            extra="对未触发主动回复的可疑消息做只读查证，证据达标才浮出；关闭可省下模型预算。"
          >
            <Switch />
          </Form.Item>
          <Form.Item label="回复冷却时间（秒）" name="cooldownSeconds">
            <InputNumber min={0} step={30} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="滑动窗口消息数" name="slidingWindowSize">
            <InputNumber min={1} max={200} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="置信度阈值（0-1）" name="confidenceThreshold">
            <InputNumber min={0} max={1} step={0.01} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="触发话题" name="triggerTopics">
            <Select mode="tags" placeholder="输入话题后回车" />
          </Form.Item>
          <Form.Item
            label="开启群激活"
            name="activationEnabled"
            valuePropName="checked"
            extra="默认随全局配置开启，也可按群关闭；关闭后本群仅保留普通旁听与手动答疑模式。"
          >
            <Switch />
          </Form.Item>
          <Form.Item
            label="群激活续期 TTL（秒）"
            name="activationTtlSeconds"
            rules={[
              { required: true, message: '请填写群激活续期 TTL' },
              {
                type: 'integer',
                min: 1,
                max: 86400,
                message: '请输入 1-86400 的整数',
              },
            ]}
            extra="默认 300 秒（5 分钟）；每次 @ 或成功回复后续期。"
          >
            <InputNumber
              min={1}
              max={86400}
              precision={0}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item
            label="群激活判官阈值（0-1）"
            name="activationConfidence"
            rules={[
              { required: true, message: '请填写群激活判官阈值' },
              { type: 'number', min: 0, max: 1, message: '请输入 0-1 之间的阈值' },
            ]}
          >
            <InputNumber min={0} max={1} step={0.01} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item
            label="群激活判官防抖（毫秒）"
            name="activationDebounceMs"
            rules={[
              { required: true, message: '请填写群激活判官防抖时间' },
              {
                type: 'integer',
                min: 0,
                max: 60000,
                message: '请输入 0-60000 的整数',
              },
            ]}
          >
            <InputNumber
              min={0}
              max={60000}
              precision={0}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item
            label="群激活判官超时（毫秒）"
            name="activationJudgeTimeoutMs"
            rules={[
              { required: true, message: '请填写群激活判官超时' },
              {
                type: 'integer',
                min: 1,
                max: 60000,
                message: '请输入 1-60000 的整数',
              },
            ]}
          >
            <InputNumber
              min={1}
              max={60000}
              precision={0}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item
            label="群激活判官模型角色"
            name="activationModelRole"
            rules={[{ required: true, message: '请选择群激活判官模型角色' }]}
          >
            <Select
              options={[
                { value: 'proactive', label: '主动回复模型（proactive）' },
                { value: 'default', label: '默认模型（default）' },
              ]}
            />
          </Form.Item>
          <Form.Item
            label="群激活回复次数上限"
            name="activationMaxReplies"
            rules={[
              { required: true, message: '请填写群激活回复次数上限' },
              {
                type: 'integer',
                min: 0,
                max: 10000,
                message: '请输入 0-10000 的整数',
              },
            ]}
            extra="0 表示回复次数不限。"
          >
            <InputNumber
              min={0}
              max={10000}
              precision={0}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item
            label="群激活回复窗口（秒）"
            name="activationReplyWindowSeconds"
            rules={[
              { required: true, message: '请填写群激活回复窗口' },
              {
                type: 'integer',
                min: 1,
                max: 86400,
                message: '请输入 1-86400 的整数',
              },
            ]}
            extra="默认 600 秒（10 分钟）。"
          >
            <InputNumber
              min={1}
              max={86400}
              precision={0}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item
            label="群激活回复锁定（秒）"
            name="activationReplyLockSeconds"
            rules={[
              { required: true, message: '请填写群激活回复锁定时长' },
              {
                type: 'integer',
                min: 1,
                max: 3600,
                message: '请输入 1-3600 的整数',
              },
            ]}
            extra="默认 180 秒（3 分钟）。"
          >
            <InputNumber
              min={1}
              max={3600}
              precision={0}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item
            label="定时回复后续期"
            name="activationRefreshOnScheduled"
            valuePropName="checked"
            extra="默认关闭；开启后定时任务成功回复也会续期群激活。"
          >
            <Switch />
          </Form.Item>
          <Form.Item
            label="群激活影子模式"
            name="activationShadowMode"
            valuePropName="checked"
            extra="开启后只运行激活判官并记录，不新增激活回复，仍回退原旁听判定；答疑模式完全优先。"
          >
            <Switch />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`群模型路由：${modelModal.group?.title ?? modelModal.group?.conversationId ?? ''}`}
        open={modelModal.open}
        confirmLoading={modelSaving}
        onCancel={() => setModelModal({ open: false })}
        onOk={() => void modelForm.submit()}
        okText="保存并生效"
        width={640}
        footer={(_, { OkBtn, CancelBtn }) => (
          <Space>
            {modelModal.exists ? (
              <Popconfirm
                title="删除该群模型路由？"
                description="删除后该群回落到默认模型。"
                onConfirm={() => void removeModelRoute()}
              >
                <Button danger loading={modelSaving}>
                  删除路由
                </Button>
              </Popconfirm>
            ) : null}
            <CancelBtn />
            <OkBtn />
          </Space>
        )}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="群模型路由只对群聊生效（含该群的主动回复），单聊仍走默认角色模型。留空字段沿用默认模型配置；API Key 只填环境变量名，密钥留在部署环境。"
        />
        {modelModal.group ? (
          <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
            会话：{modelModal.group.conversationId}
            {modelModal.updatedAt
              ? ` · 最后更新 ${formatShanghaiDateTime(modelModal.updatedAt)}`
              : ''}
            {modelModal.exists && modelModal.apiKeyConfigured === false
              ? ' · 当前环境变量未配置'
              : ''}
          </Typography.Paragraph>
        ) : null}
        <Form form={modelForm} layout="vertical" onFinish={saveModelRoute}>
          <Form.Item label="启用" name="enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            label="供应商"
            name="provider"
            extra="留空沿用默认供应商；anthropic 走 Anthropic 协议。"
          >
            <Select
              options={[
                { value: '', label: '沿用默认' },
                { value: 'openai-compatible', label: 'OpenAI 兼容' },
                { value: 'anthropic', label: 'Anthropic' },
              ]}
            />
          </Form.Item>
          <Form.Item
            label="模型名"
            name="model"
            rules={[{ required: true, message: '群路由必须显式指定模型' }]}
          >
            <Input placeholder="例如 gpt-4o-mini / qwen-max" />
          </Form.Item>
          <Form.Item
            label="Base URL"
            name="baseUrl"
            extra="留空沿用默认地址；填写后需带 http(s)://。"
          >
            <Input placeholder="https://api.example.com/v1" />
          </Form.Item>
          <Form.Item
            label="API Key 环境变量名"
            name="apiKeyEnv"
            extra="例如 GROUP_A_MODEL_KEY；留空沿用默认模型的密钥。"
          >
            <Input placeholder="GROUP_A_MODEL_KEY" />
          </Form.Item>
          <Form.Item label="温度（0-2，留空沿用默认）" name="temperature">
            <InputNumber min={0} max={2} step={0.1} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="思维链" name="thinking">
            <Select
              options={[
                { value: '', label: '沿用默认' },
                { value: 'off', label: 'off' },
                { value: 'auto', label: 'auto' },
                { value: 'low', label: 'low' },
                { value: 'high', label: 'high' },
                { value: 'max', label: 'max' },
              ]}
            />
          </Form.Item>
          <Form.Item label="最大输出 tokens（留空沿用默认）" name="maxTokens">
            <InputNumber min={1} max={200000} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`群激活运行态与判官日志：${activationModal.group?.title ?? activationModal.group?.conversationId ?? ''}`}
        open={activationModal.open}
        onCancel={() =>
          setActivationModal({ open: false, loading: false, recentDecisions: [] })
        }
        width={860}
        footer={
          <Space>
            {activationModal.group ? (
              <Button
                loading={activationModal.loading}
                onClick={() => void loadActivationDetail(activationModal.group!)}
              >
                刷新
              </Button>
            ) : null}
            {activationModal.group && activationModal.runtime?.active ? (
              <Popconfirm
                title="确认立即结束该群当前激活窗口？"
                onConfirm={() => {
                  const target = activationModal.group;
                  if (!target) return;
                  void closeActivation(target).then((nextRuntime) => {
                    if (nextRuntime) {
                      setActivationModal((prev) => ({
                        ...prev,
                        runtime: nextRuntime,
                      }));
                    }
                  });
                }}
              >
                <Button danger>结束激活</Button>
              </Popconfirm>
            ) : null}
            <Button
              type="primary"
              onClick={() =>
                setActivationModal({
                  open: false,
                  loading: false,
                  recentDecisions: [],
                })
              }
            >
              关闭
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Descriptions bordered size="small" column={3}>
            <Descriptions.Item label="当前状态">
              {activationModal.runtime?.active ? (
                <Tag color="cyan">
                  激活中 · 剩 {formatRemainingSeconds(activationModal.runtime.remainingSeconds)}
                </Tag>
              ) : (
                <Tag>未激活</Tag>
              )}
            </Descriptions.Item>
            <Descriptions.Item label="已回复次数">
              {activationModal.runtime?.replyCount ?? 0}
            </Descriptions.Item>
            <Descriptions.Item label="触发方式">
              {activationModal.runtime?.lastTrigger === 'at'
                ? '@触发'
                : activationModal.runtime?.lastTrigger === 'reply'
                  ? '回复续期'
                  : '-'}
            </Descriptions.Item>
            <Descriptions.Item label="最近 @ 发起人">
              {activationModal.runtime?.lastAtSenderNick ?? '-'}
            </Descriptions.Item>
            <Descriptions.Item label="最近回复对象">
              {activationModal.runtime?.lastTargetNick ?? '-'}
            </Descriptions.Item>
            <Descriptions.Item label="到期时间">
              {activationModal.runtime?.expiresAt
                ? formatShanghaiDateTime(activationModal.runtime.expiresAt)
                : '-'}
            </Descriptions.Item>
          </Descriptions>

          <Table<ActivationDecisionRecord>
            rowKey={(record) => `${record.at}:${record.messageId}`}
            size="small"
            loading={activationModal.loading}
            dataSource={activationModal.recentDecisions}
            pagination={false}
            locale={{
              emptyText:
                '暂无群激活判官记录（开启群激活或影子模式并在活跃窗口收到非 @ 消息后显示）',
            }}
            columns={[
              {
                title: '时间',
                dataIndex: 'at',
                width: 150,
                render: (value: number) => formatShanghaiDateTime(value),
              },
              {
                title: '发言人',
                dataIndex: 'senderNick',
                width: 90,
              },
              {
                title: '消息摘要',
                dataIndex: 'messageSnippet',
                ellipsis: true,
              },
              {
                title: '判定结果',
                key: 'outcome',
                width: 120,
                render: (_, row) => {
                  const meta = OUTCOME_TAG[row.outcome];
                  return (
                    <Space size={4}>
                      <Tag color={meta?.color}>{meta?.label ?? row.outcome}</Tag>
                      {row.shadow && row.outcome !== 'shadow_mode' ? (
                        <Tag color="blue">影子</Tag>
                      ) : null}
                    </Space>
                  );
                },
              },
              {
                title: '置信度 / 意图',
                key: 'verdict',
                width: 130,
                render: (_, row) =>
                  row.verdict
                    ? `${row.verdict.confidence.toFixed(2)} · ${row.verdict.intent}`
                    : '-',
              },
              {
                title: '依据',
                key: 'reason',
                ellipsis: true,
                render: (_, row) => row.verdict?.reason ?? '-',
              },
            ]}
          />
        </Space>
      </Modal>
    </Space>
  );
}
