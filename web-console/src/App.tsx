import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import {
  Button,
  Divider,
  Input,
  Layout,
  Menu,
  Modal,
  Space,
  Spin,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ApiOutlined,
  AppstoreOutlined,
  BookOutlined,
  BranchesOutlined,
  BulbOutlined,
  ClockCircleOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  FileTextOutlined,
  FlagOutlined,
  IdcardOutlined,
  MessageOutlined,
  ReadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  TeamOutlined,
  UserAddOutlined,
} from '@ant-design/icons';
import {
  api,
  getToken,
  setToken,
  ssoLoginUrl,
  type AdminRole,
  type AdminSessionStatus,
} from './api';
import { ConsoleErrorBoundary } from './components/ErrorBoundary';
import DashboardPage from './pages/DashboardPage';

const ChatPage = lazy(() => import('./pages/ChatPage'));
const SystemSettingsPage = lazy(() => import('./pages/SystemSettingsPage'));
const UserWhitelistPage = lazy(() => import('./pages/UserWhitelistPage'));
const LlmPersonaPage = lazy(() => import('./pages/LlmPersonaPage'));
const PersonaLayersPage = lazy(() => import('./pages/PersonaLayersPage'));
const McpConfigPage = lazy(() => import('./pages/McpConfigPage'));
const GroupsPage = lazy(() => import('./pages/GroupsPage'));
const GroupWorkspacePage = lazy(() => import('./pages/GroupWorkspacePage'));
const MemoryGovernancePage = lazy(() => import('./pages/MemoryGovernancePage'));
const TracesPage = lazy(() => import('./pages/TracesPage'));
const GlossaryPage = lazy(() => import('./pages/GlossaryPage'));
const SkillsPage = lazy(() => import('./pages/SkillsPage'));
const PluginsPage = lazy(() => import('./pages/PluginsPage'));
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'));
const TestcaseWorkspacesPage = lazy(() => import('./pages/TestcaseWorkspacesPage'));
const ScheduledTasksPage = lazy(() => import('./pages/ScheduledTasksPage'));
const DataGovernancePage = lazy(() => import('./pages/DataGovernancePage'));

const { Header, Sider, Content } = Layout;

const MENU = [
  { key: 'dashboard', icon: <DashboardOutlined />, label: '运行大盘' },
  { key: 'chat', icon: <MessageOutlined />, label: '在线对话' },
  { key: 'dingtalk', icon: <SettingOutlined />, label: '钉钉企业配置' },
  { key: 'whitelist', icon: <UserAddOutlined />, label: '用户使用白名单' },
  { key: 'llm', icon: <RobotOutlined />, label: '大模型与人设' },
  { key: 'personas', icon: <IdcardOutlined />, label: '人设与身份' },
  { key: 'mcp', icon: <ApiOutlined />, label: '企业 MCP' },
  { key: 'groups', icon: <TeamOutlined />, label: '群聊旁听策略' },
  { key: 'workspace', icon: <FlagOutlined />, label: '群工作区' },
  { key: 'memories', icon: <SafetyCertificateOutlined />, label: '记忆治理' },
  { key: 'traces', icon: <BranchesOutlined />, label: 'ReAct 审计轨迹' },
  { key: 'glossary', icon: <ReadOutlined />, label: '术语知识库' },
  { key: 'skills', icon: <BulbOutlined />, label: '技能 Skills' },
  { key: 'plugins', icon: <AppstoreOutlined />, label: '声明式插件' },
  { key: 'projects', icon: <BookOutlined />, label: '项目手册' },
  { key: 'testcases', icon: <FileTextOutlined />, label: '测试用例库' },
  { key: 'schedules', icon: <ClockCircleOutlined />, label: '定时任务' },
  { key: 'governance', icon: <DatabaseOutlined />, label: '数据治理' },
];

const PAGE_TITLES: Record<string, string> = {
  dashboard: '运行大盘',
  chat: '在线对话（SSE 流式）',
  dingtalk: '钉钉企业配置',
  whitelist: '用户使用白名单',
  llm: '大模型与人设配置',
  personas: '人设分层与身份归并',
  mcp: '企业内部 MCP 配置',
  groups: '群聊旁听与主动回复策略',
  workspace: '群工作区：群目标与群任务',
  memories: '语义记忆召回与治理',
  traces: 'ReAct 全链路审计',
  glossary: '企业术语知识库',
  skills: '技能管理与目录预览',
  plugins: '声明式插件管理',
  projects: '项目手册与代码理解',
  testcases: '测试用例工作区与合稿导出',
  schedules: '定时任务与系统周期循环',
  governance: '数据治理与脱敏',
};

const VALID_ROUTE_KEYS = new Set(Object.keys(PAGE_TITLES));

export function resolveRouteKey(pathname: string): string {
  const normalized = pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!normalized) return 'dashboard';
  const segment = normalized.split('/')[0] ?? '';
  return VALID_ROUTE_KEYS.has(segment) ? segment : 'dashboard';
}

export function routePathForKey(key: string): string {
  if (!VALID_ROUTE_KEYS.has(key) || key === 'dashboard') return '/';
  return `/${key}`;
}

function roleTagMeta(role: AdminRole | null): { color: string; label: string } {
  switch (role) {
    case 'admin':
      return { color: 'green', label: '管理员会话' };
    case 'group_admin':
      return { color: 'cyan', label: '群管理员会话' };
    case 'editor':
      return { color: 'geekblue', label: '编辑员会话' };
    case 'viewer':
      return { color: 'blue', label: '只读会话' };
    default:
      return { color: 'green', label: '管理员会话' };
  }
}

export default function App() {
  const [active, setActive] = useState<string>(() =>
    typeof window !== 'undefined'
      ? resolveRouteKey(window.location.pathname)
      : 'dashboard',
  );
  const [session, setSession] = useState<AdminSessionStatus | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [tokenModalOpen, setTokenModalOpen] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  const navigate = useCallback((nextKey: string) => {
    const resolved = VALID_ROUTE_KEYS.has(nextKey) ? nextKey : 'dashboard';
    setActive(resolved);
    if (typeof window !== 'undefined') {
      const targetPath = routePathForKey(resolved);
      if (window.location.pathname !== targetPath) {
        window.history.pushState(null, '', targetPath);
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPopState = () => {
      setActive(resolveRouteKey(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  useEffect(() => {
    let activeFlag = true;
    const bootstrapSession = async () => {
      try {
        const legacy = getToken().trim();
        if (legacy) {
          try {
            const migrated = await api.loginSession(legacy);
            if (!activeFlag) return;
            setSession(migrated);
            setTokenModalOpen(migrated.authRequired && !migrated.authenticated);
            setSessionEpoch((n) => n + 1);
            return;
          } catch {
            setToken('');
          }
        }
        const status = await api.session();
        if (!activeFlag) return;
        setSession(status);
        setTokenModalOpen(status.authRequired && !status.authenticated);
      } catch {
        // 请求失败时不阻断页面骨架渲染
      }
    };
    void bootstrapSession();
    return () => {
      activeFlag = false;
    };
  }, []);

  const submitLogin = async () => {
    const candidate = tokenDraft.trim();
    if (!candidate) {
      message.warning('请输入管理 API Token 或只读 Viewer Token');
      return;
    }
    setLoggingIn(true);
    try {
      const next = await api.loginSession(candidate);
      setSession(next);
      setTokenDraft('');
      setTokenModalOpen(false);
      setSessionEpoch((n) => n + 1);
      const roleMeta = roleTagMeta(next.role);
      message.success(`已通过 HttpOnly 会话登录（${roleMeta.label}）`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logoutSession();
      setSession((prev) =>
        prev
          ? {
              ...prev,
              authenticated: false,
              role: null,
              staffId: undefined,
              nick: undefined,
            }
          : null,
      );
      setTokenModalOpen(true);
      setSessionEpoch((n) => n + 1);
      message.success('已退出管理会话');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLogoutAll = async () => {
    try {
      await api.logoutAllSessions();
      setSession((prev) =>
        prev
          ? {
              ...prev,
              authenticated: false,
              role: null,
              staffId: undefined,
              nick: undefined,
            }
          : null,
      );
      setTokenModalOpen(true);
      setSessionEpoch((n) => n + 1);
      message.success('已吊销全部设备上的登录会话');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const statusTag = !session
    ? { color: 'default', text: '检查会话中' }
    : !session.authRequired
      ? { color: 'gold', text: '开发开放模式' }
      : !session.authenticated
        ? { color: 'red', text: '未登录' }
        : {
            color: roleTagMeta(session.role).color,
            text: roleTagMeta(session.role).label,
          };

  const ssoHref = session?.ssoLoginUrl ?? ssoLoginUrl();
  const actorLabel = session?.nick || session?.staffId;

  const renderLazyPage = () => {
    switch (active) {
      case 'chat':
        return <ChatPage />;
      case 'dingtalk':
        return <SystemSettingsPage />;
      case 'whitelist':
        return <UserWhitelistPage />;
      case 'llm':
        return <LlmPersonaPage />;
      case 'personas':
        return <PersonaLayersPage />;
      case 'mcp':
        return <McpConfigPage />;
      case 'groups':
        return <GroupsPage />;
      case 'workspace':
        return <GroupWorkspacePage />;
      case 'memories':
        return <MemoryGovernancePage />;
      case 'traces':
        return <TracesPage />;
      case 'glossary':
        return <GlossaryPage />;
      case 'skills':
        return <SkillsPage />;
      case 'plugins':
        return <PluginsPage />;
      case 'projects':
        return <ProjectsPage />;
      case 'testcases':
        return <TestcaseWorkspacesPage />;
      case 'schedules':
        return <ScheduledTasksPage />;
      case 'governance':
        return <DataGovernancePage />;
      default:
        return <DashboardPage />;
    }
  };

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider width={216} className="console-sider">
        <div style={{ padding: '20px 20px 12px' }} className="console-logo">
          钉钉智能体控制台
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[active]}
          items={MENU}
          onClick={(info) => navigate(info.key)}
          style={{ background: 'transparent' }}
        />
      </Sider>
      <Layout>
        <Header
          style={{
            background: '#fff',
            padding: '0 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #eef1f5',
          }}
        >
          <Typography.Title level={5} style={{ margin: 0 }}>
            {PAGE_TITLES[active]}
          </Typography.Title>
          <Space>
            {actorLabel && <Tag color="default">{actorLabel}</Tag>}
            <Tag color={statusTag.color}>{statusTag.text}</Tag>
            {session?.ssoEnabled && !session.authenticated && (
              <Button size="small" type="primary" href={ssoHref}>
                钉钉扫码登录
              </Button>
            )}
            <Button size="small" onClick={() => setTokenModalOpen(true)}>
              {session?.authenticated ? '切换凭证' : '登录凭证'}
            </Button>
            {session?.authRequired && session.authenticated && (
              <>
                <Button size="small" onClick={() => void handleLogout()}>
                  退出
                </Button>
                <Button
                  size="small"
                  danger
                  onClick={() => void handleLogoutAll()}
                >
                  全部登出
                </Button>
              </>
            )}
          </Space>
        </Header>
        <Content key={sessionEpoch} style={{ padding: 24 }}>
          <ConsoleErrorBoundary onReset={() => navigate('dashboard')}>
            {active === 'dashboard' ? (
              <DashboardPage />
            ) : (
              <Suspense
                fallback={
                  <div style={{ padding: 48, textAlign: 'center' }}>
                    <Spin size="large" />
                  </div>
                }
              >
                {renderLazyPage()}
              </Suspense>
            )}
          </ConsoleErrorBoundary>
        </Content>
      </Layout>

      <Modal
        title="控制台身份验证"
        open={tokenModalOpen}
        confirmLoading={loggingIn}
        onCancel={() => {
          if (!session?.authRequired || session.authenticated) {
            setTokenModalOpen(false);
          }
        }}
        onOk={() => void submitLogin()}
        okText="登录会话"
        cancelText="取消"
      >
        <Typography.Paragraph type="secondary">
          请输入服务端 ADMIN_API_TOKEN（完全权限）或 ADMIN_VIEWER_TOKEN（只读权限）。校验成功后将签发 HttpOnly Cookie 会话，不再将密钥明文写入 localStorage。
        </Typography.Paragraph>
        <Input.Password
          placeholder="请输入管理员或只读访问 Token"
          value={tokenDraft}
          onChange={(event) => setTokenDraft(event.target.value)}
          onPressEnter={() => void submitLogin()}
        />
        {session?.ssoEnabled && (
          <>
            <Divider plain>或使用企业账号登录</Divider>
            <Button block href={ssoHref}>
              使用钉钉扫码登录（SSO）
            </Button>
          </>
        )}
      </Modal>
    </Layout>
  );
}
