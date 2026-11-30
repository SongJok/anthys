# Anthys — 企业级钉钉 AI 智能体平台

> English Documentation: [README.en.md](./README.en.md)

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![pnpm workspace](https://img.shields.io/badge/pnpm-Monorepo-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

**Anthys** 是一款面向企业的开源钉钉 AI Agent 平台。基于 Node.js 24、TypeScript、PostgreSQL（`pgvector`）、Drizzle ORM、Hono 与 React（Ant Design 5）构建，通过钉钉 Stream 模式免公网域名接入单聊与群聊，将 ReAct 工具编排、MCP 扩展、钉钉办公协同、WebAssembly 隔离沙盒、多作用域长期记忆、ACL 隔离知识检索、全链路审计与 18 页 Web 管理控制台融为一体。

---

## 目录

- [核心特性](#核心特性)
- [系统架构与仓库结构](#系统架构与仓库结构)
- [快速开始](#快速开始)
- [钉钉开放平台与卡片准备](#钉钉开放平台与卡片准备)
- [环境变量参考](#环境变量参考)
- [核心功能与交互命令](#核心功能与交互命令)
- [管理控制台（18 个页面）与 ChatOps](#管理控制台18-个页面与-chatops)
- [管理 API 与可观测性端点](#管理-api-与可观测性端点)
- [安全模型与核心数据表](#安全模型与核心数据表)
- [运维排障与质量评测](#运维排障与质量评测)
- [已知边界与开源治理](#已知边界与开源治理)

---

## 核心特性

- **零公网钉钉接入与卡片降级**：基于钉钉 Stream 长连接接收事件，开箱即用；`DINGTALK_CARD_TEMPLATE_ID` 可选，未配置或卡片异常时自动降级纯文本/分段投递，并提供 Card 2.0 流式回复与审批确认模板（`deploy/card-templates/*.json`）。
- **多机器人托管与双工作区适配器**：
  - `MULTI_BOT_CONFIG` 支持在同一运行实例内托管多部门/职能机器人并按 `robotCode` / `conversationId` 路由，管理接口自动脱敏密钥；
  - `DINGTALK_WORKSPACE_ADAPTER=dws|openapi|auto` 同时支持按员工独立授权的 DWS CLI（含写操作分级确认与授权自动续跑）及免外部二进制的原生钉钉 OpenAPI v1.0 适配器。
- **多模型角色路由与自动熔断降级**：内置 `openai`、`deepseek`、`moonshot`、`zhipu`、`dashscope`、`volcengine`、`gemini`、`ollama` 8 种 OpenAI 兼容方言及 Anthropic Messages API；支持按角色（`default` / `admin` / `proactive`）与按群模型路由，并支持 `FallbackChatModel` 自动熔断与备选模型切换。
- **克制且连续的群聊交互**：支持 `@` 与只 `@` 回溯（`mentionOnly`）、限时高优答疑模式（`/group qa`）、`@` 后滑动窗口连续激活追问判官与影子模式，以及三级旁听漏斗 + 只读静默调查。
- **三层记忆、术语库与 ACL 企业 RAG**：
  - 工作记忆 + 情景摘要 + 语义画像三层记忆，按 `global` / `group` / `group_member` / `user` 四作用域隔离；
  - 内部术语库支持高频词自动晋升待审候选池；
  - `HybridRerankRetriever` 支持 `ParentChildChunker`、钉钉 Wiki / Confluence 连接器、词法+向量 RRF 混合检索、HTTP Rerank 及 `public` / `department` / `users` 文档级 ACL 隔离。
- **丰富的工具、技能与扩展生态**：
  - 内置 **35 个技能**（`skills/builtin` 22 个 + `skills/market` 13 个），支持在线目录预览、校验与热重载；
  - 声明式插件（仅声明 MCP 与技能，不执行任意脚本）；
  - 项目手册与代码索引（附脱敏示例 [acme-corp](./examples/projects/acme-corp)）、GitHub 只读工具、测试用例工作区（支持 `md`/`json`/`csv`/`xlsx`/`docx` 导出）、全模态入站解析与产物回传。
- **Wasm 隔离沙盒、后台队列与看门狗**：
  - 内置基于 `quickjs-emscripten` 的 WebAssembly JS 沙盒（`SANDBOX_JS_ENGINE=auto|quickjs|isolated-vm|worker`），无需 C++ 编译器即可开箱隔离执行代码；
  - 长任务通过 `/job` 或自动移交进入 `agent_jobs` 持久化队列，支持三类专职 Worker（`research`/`ops`/`report`）、任务线程与运行看门狗。
- **企业级安全、RBAC 与可观测性**：
  - 钉钉 OAuth2 扫码登录 + 4 角色 RBAC（`admin` / `group_admin` / `editor` / `viewer`）、CSRF Origin 校验、`ADMIN_TRUST_PROXY`、全设备会话吊销（`/api/v1/auth/logout-all`）、动态凭据 AES-256-GCM 落库加密（含主密钥轮换）与日志/轨迹 PII 脱敏；
  - Prometheus `/metrics`（含 `agent_turn_duration_seconds` / `agent_tool_duration_seconds` 直方图）、零外部依赖 OpenTelemetry OTLP/HTTP Span 导出与真实部门级 Token/成本账单（支持 CSV 导出）。

---

## 系统架构与仓库结构

```mermaid
flowchart LR
  A[钉钉用户 / 群聊] -->|Stream · DWS 群事件 · Multi-Bot| B(入站编排 src/bootstrap/ingress/*)
  B <-->|config:changed / bystander:refreshRequested| E[DomainEventBus]
  B --> C{命令 / @激活 / 答疑 / 三级旁听}
  C --> D[ReActRunner · Watchdog · FallbackChatModel]
  D --> F[ToolRegistry & Policy Gate<br/>MCP · DWS · OpenAPI · ACL RAG · QuickJS 沙盒 · Skills · Projects]
  D <--> G[(PostgreSQL + pgvector<br/>三层记忆 · 配置加密 · 队列 · 审计轨迹)]
  D -->|流式卡片 / Card 2.0 / 文本兜底| A
  H[18 页 Web 控制台 & Admin ChatOps] -->|OAuth2 SSO · 4 角色 RBAC · CSRF| I[Hono Admin API]
  I <--> E
  I <--> G
  D -.OTLP Spans / Metrics.-> J[Prometheus / OTel Collector]
```

**pnpm Monorepo 结构：**

```text
anthys/
├── packages/contracts/          # @anthys/contracts：跨端共享 Zod 契约与校验
├── web-console/                 # React 19 + Ant Design 5 管理控制台（URL 路由 + 懒加载分包）
├── src/
│   ├── admin-api/               # Hono 管理后台 API、RBAC/SSO、Prometheus 指标、SSE 对话流
│   ├── billing/                 # 型号定价、用量配额守卫与部门账单聚合（DepartmentBilling）
│   ├── bootstrap/               # 启动装配与入站拆分模块（bootstrap/ingress/*）
│   ├── bystander/               # 群聊旁听三级漏斗、激活判官、答疑与静默调查
│   ├── cluster/                 # PostgreSQL advisory lock 选主与共享状态同步
│   ├── commands/                # 斜杠命令与中文口令路由
│   ├── config/                  # .env 与数据库动态配置中心、AES-256-GCM 加解密
│   ├── core/                    # 进程内强类型 DomainEventBus
│   ├── db/                      # 连接池、Drizzle Schema、幂等 db:baseline 与种子脚本
│   ├── dingtalk/                # Stream 网关、Multi-Bot 管理、CardStreamer 与 Card 2.0 构建器
│   ├── governance/              # PII/密钥脱敏与表级数据保留清理
│   ├── harness/                 # 工具注册表、审批闸门、并发控制与执行策略门控
│   ├── knowledge/               # ACL 感知企业知识连接器（钉钉 Wiki / Confluence / HybridRerank）
│   ├── memory/                  # 三层记忆、情景摘要压缩、上下文组装
│   ├── observability/           # 零依赖 OpenTelemetry OTLP/HTTP Span 导出器
│   ├── persona/                 # 组织身份、默认位置与分层人设解析
│   ├── projects/ & plugins/     # 项目代码快照/手册生成、GitHub 客户端、声明式插件
│   ├── react/                   # ReAct 循环、8 方言适配、FallbackChatModel 熔断与规划器
│   ├── skills/ & testcase/      # 技能加载管理与测试用例增量工作区
│   ├── time/                    # 可配置 IANA 时区工具（DEFAULT_TIMEZONE）
│   ├── tools/                   # DWS（已拆分为 dwsToolHelpers + 5 个子模块）/ OpenAPI / RAG / QuickJS 沙盒等工具
│   ├── whitelist/ & identity/   # 员工白名单（Fail-Closed）与跨渠道身份归一
│   └── workers/ & jobs/         # 后台持久化队列与 research / ops / report Worker
├── skills/                      # 22 个内置技能 + 13 个市场技能
├── examples/projects/acme-corp/ # 开源脱敏项目手册示例
├── deploy/                      # Docker/ECS 脚本、Nginx/systemd、Card 2.0 模板与 Helm Chart
└── drizzle/                     # SQL 版本化迁移文件与快照（0000 ~ 0010）
```

---

## 快速开始

### 前置要求

- **Node.js >= 24**、**pnpm 10**（单仓库 Monorepo，统一在根目录执行 `pnpm install`）
- **PostgreSQL 16+**，启用 `pgvector`（可选配合 `pg_trgm`）扩展
- **钉钉企业内部应用**：开启机器人并采用 **Stream 模式**
- **大模型接口**：OpenAI 兼容接口（DeepSeek / Kimi / GLM / 通义千问 / 火山引擎 / Gemini / Ollama 等）或 Anthropic Messages API

### 方式一：Docker Compose 一键启动（推荐）

```bash
cp .env.example .env
# 编辑 .env，至少填写 DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET / DINGTALK_ROBOT_CODE 与 LLM_* 配置

docker compose up -d --build
```

默认同时拉起带 `pgvector` 的 PostgreSQL 16 与 Anthys 服务（监听 `8787` 端口，提供控制台、`/health`、`/readyz` 与 `/metrics`）。

### 方式二：本地源码运行

```bash
pnpm install
cp .env.example .env
# 编辑 .env 中的 DATABASE_URL、钉钉凭据与模型配置

psql "$DATABASE_URL" -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;"
pnpm run db:migrate     # 生产/新库推荐：应用 drizzle/ 版本化迁移
# 若是从旧版 db:push 迁移而来，首次先执行一次基线标记：
# pnpm run db:baseline && pnpm run db:migrate
pnpm run db:seed        # 可选：写入初始默认人设与模型配置

pnpm run build          # 编译 @anthys/contracts、web-console 静态资源与服务端 dist/
pnpm start              # 生产启动（开发期可用 pnpm run start:dev）
```

> 首次启动可访问 `http://127.0.0.1:8787/health` 与 `/readyz` 验证连通性；日志输出 `dingtalk agent is ready` 即表示 Stream 与控制台就绪。

### 方式三：Kubernetes（Helm）与 Linux ECS 部署

- **Kubernetes Helm Chart**：见 [`deploy/helm/anthys/`](./deploy/helm/anthys/Chart.yaml)，内置 `db:migrate` Pre-Upgrade Hook Job：

  ```bash
  helm upgrade --install anthys deploy/helm/anthys \
    --set env.DATABASE_URL="postgres://..." \
    --set secrets.DINGTALK_CLIENT_ID="..." \
    --set secrets.DINGTALK_CLIENT_SECRET="..." \
    --set secrets.LLM_API_KEY="..."
  ```

- **Linux / 阿里云 ECS（systemd + Nginx）**：仓库提供 [`deploy/install-system-deps.sh`](./deploy/install-system-deps.sh)、[`deploy/init-database.sh`](./deploy/init-database.sh)、[`deploy/dingtalk-agent.service`](./deploy/dingtalk-agent.service)、[`deploy/nginx.conf`](./deploy/nginx.conf) 与幂等发布脚本 [`deploy/deploy.sh`](./deploy/deploy.sh)（自动完成 `git pull` → `pnpm install --frozen-lockfile` → `pnpm build` → `db:baseline` → `db:migrate` → 服务重启与 `/health` 校验）。

---

## 钉钉开放平台与卡片准备

1. 在钉钉开放平台创建企业内部应用并开启机器人，消息接收模式选择 **Stream 模式**，获取 `AppKey`（即 `DINGTALK_CLIENT_ID`）、`AppSecret` 与 `RobotCode`。
2. **AI 卡片（可选）**：如需流式卡片交互，在钉钉卡片平台创建场景为 **「AI 卡片」** 的模板，保留流式 Markdown 变量（默认 `content`，可通过 `DINGTALK_CARD_CONTENT_KEY` 修改），开通 `Card.Instance.Write`、`Card.Streaming.Write` 与 `qyapi_robot_sendmsg` 权限并填入 `DINGTALK_CARD_TEMPLATE_ID`。**若留空，系统会自动以纯文本/分段方式回复，不影响正常使用。**
3. 仓库在 [`deploy/card-templates/`](./deploy/card-templates/) 提供了参考 Card 2.0 模板（`ai-streaming-card.json` 与 `approval-action-card.json`）及对应构造/回调解析器 [`InteractiveCardBuilder`](./src/dingtalk/InteractiveCardBuilder.ts)。
4. **工作区能力接入方式（`DINGTALK_WORKSPACE_ADAPTER`）**：
   - `dws`（默认）：调用 `dws` CLI，按员工独立设备码授权，支持日程/待办/通讯录/审批/文档/日志/AI 表格/AI 听记；
   - `openapi`：直接调用钉钉 OpenAPI v1.0（通讯录、日程、待办、审批），不依赖 `dws` 二进制；
   - `auto`：同时挂载原生 OpenAPI 工具与 DWS CLI 工具。

---

## 环境变量参考

完整模板见 [`.env.example`](./.env.example) 与 [`deploy/.env.production.example`](./deploy/.env.production.example)。`.env*` 密钥文件已被 `.gitignore` 忽略，禁止提交真实密钥。

### 运行时、时区与数据库连接池

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | `development` | 运行环境标识（`production` 下未设管理 Token 默认拒绝启动控制台） |
| `LOG_LEVEL` | `info` | Pino 日志级别 |
| `DEFAULT_TIMEZONE` | `Asia/Shanghai` | 全局 IANA 时区，影响系统时间上下文与用量账期切分 |
| `AGENT_STATE_DIR` / `AGENT_WORKSPACE_DIR` | `.state` / `.workspace` | 运行状态根目录与工作区/产物共享目录 |
| `DATABASE_URL` | `postgres://localhost:5432/dingtalk_agent` | PostgreSQL 连接串 |
| `DB_POOL_MAX` / `DB_POOL_IDLE_TIMEOUT_MS` | `20` / `30000` | `pg.Pool` 最大连接数与空闲回收超时 |
| `DB_POOL_CONNECTION_TIMEOUT_MS` / `DB_STATEMENT_TIMEOUT_MS` | `10000` / `30000` | 建连超时与单条 SQL 语句超时 |
| `DB_SSL` | `false` | 是否启用数据库 TLS（支持 `true` / `require`） |

### 钉钉接入与组织身份

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` / `DINGTALK_ROBOT_CODE` | 必填 | 企业内部应用 AppKey、AppSecret 与机器人编码 |
| `DINGTALK_CARD_TEMPLATE_ID` | 空（可选） | AI 卡片模板 ID；留空时自动降级纯文本回复 |
| `DINGTALK_CARD_LAYOUT` / `DINGTALK_CARD_CONTENT_KEY` | `ai` / `content` | 卡片布局与流式内容变量名 |
| `DINGTALK_CARD_SHOW_THINKING` | `false` | 是否在卡片正文展示思维链详情 |
| `DINGTALK_ADMIN` / `ADMIN_STAFF_IDS` | 空 | 管理员 `staffId` 列表（逗号分隔） |
| `DINGTALK_WORKSPACE_ADAPTER` | `dws` | 工作区工具模式：`dws` / `openapi` / `auto` |
| `MULTI_BOT_CONFIG` | 空 | 多机器人配置 JSON 数组或文件路径（经 `MultiBotProfileSchema` 校验） |
| `ORG_NAME` / `BOT_ADMIN_NAME` / `ENTERPRISE_KB_NAME` | `本企业组织` / `系统管理员` / 空 | 注入系统提示的组织名、管理员称呼与企业知识库名称 |
| `DEFAULT_LOCATION_*` | 空 | `ADDRESS` / `CITY` / `LONGITUDE` / `LATITUDE`；未配置时不注入默认坐标 |

### 大模型路由与熔断降级

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_MODEL_SOURCE` | `env` | `env` 强制按 `.env` 角色配置；`database` 允许控制台覆盖保存的模型 |
| `LLM_PROVIDER` / `LLM_DIALECT` | `openai-compatible` / 自动推断 | 支持 `anthropic` 及 8 种 OpenAI 兼容方言 |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | 必填 | 默认角色接口地址、密钥（支持 `${VAR}` 引用）与模型名 |
| `LLM_TEMPERATURE` / `LLM_THINKING` / `LLM_MAX_TOKENS` | `0.3` / `auto` / 供应商默认 | 采样温度、思维链强度（`off` / `auto` / `low` / `high` / `max`）与单次最大 Token |
| `LLM_ADMIN_*` / `LLM_PROACTIVE_*` | 回退默认角色 | 管理员单聊/子代理与旁听/规划器专用模型配置 |
| `LLM_FALLBACK_*` | 空（关闭） | 主模型在首分片前发生可恢复错误时的自动降级备选模型（`BASE_URL`/`API_KEY`/`MODEL`/`PROVIDER`/`DIALECT`） |

### 安全、SSO、沙盒、知识库与可观测性

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_API_TOKEN` / `ADMIN_VIEWER_TOKEN` | 空 | 管理员（全权限）与只读访客凭证；Cookie 写操作附带 Origin CSRF 校验 |
| `ADMIN_TRUST_PROXY` / `ADMIN_ALLOWED_ORIGINS` | `false` / 空 | 是否信任 `X-Forwarded-For`（防 IP 伪造）与额外跨源 Origin 白名单 |
| `ENCRYPTION_MASTER_KEY` / `ENCRYPTION_PREVIOUS_KEY` | 空（可选） | `sys_configs` 动态凭据 AES-256-GCM 落库加密主密钥与轮换旧密钥 |
| `DINGTALK_SSO_ENABLED` / `DINGTALK_SSO_*` | `false` | 钉钉 OAuth2 扫码登录及 `ADMIN` / `GROUP_ADMIN` / `EDITOR` 员工映射 |
| `SANDBOX_JS_ENGINE` | `auto` | JS 沙盒引擎：`auto` / `quickjs`（WebAssembly）/ `isolated-vm` / `worker` |
| `KNOWLEDGE_CONNECTORS_CONFIG` / `CONFLUENCE_AUTH_HEADER` | 空 | ACL 企业知识连接器（钉钉 Wiki / Confluence）配置 JSON 或路径 |
| `KNOWLEDGE_RERANK_ENDPOINT` / `KNOWLEDGE_RERANK_API_KEY` | 空 | 可选 HTTP Rerank 精排端点；不可用时自动降级 RRF 评分 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME` / `OTEL_EXPORTER_OTLP_HEADERS` | 空 | OpenTelemetry OTLP/HTTP `/v1/traces` 上报（留空无运行时开销） |
| `CLUSTER_ENABLED` / `CLUSTER_LOCK_KEY` | `false` / `dingtalk-agent` | PostgreSQL advisory lock 多实例主备选主与共享状态同步 |
| `DATA_REDACTION_ENABLED` / `RETENTION_*` | `true` / 分表默认 | 日志/轨迹脱敏与消息/轨迹/附件/审计/用量自动保留清理 |

---

## 核心功能与交互命令

### 对话内命令与中文口令

支持单聊与群聊 `@` 触发（支持全角 `／`），不消耗模型推理；同时提供等价中文口令：

| 命令 | 中文口令（直接发送即可） | 作用 |
| --- | --- | --- |
| `/help` · `/status` · `/trace` | — | 查看帮助、当前会话运行状态、最近一次推理与工具轨迹 |
| `/stop` · `/steer <指令>` · `/retry` · `/reset` | `停止` / `暂停` | 中止并清空排队（群内同步结束激活窗口）、运行中动态纠偏、重跑、清空历史 |
| `/confirm` · `/cancel` | `确认` · `取消` | 确认或取消本会话待确认的写/高危操作 |
| `/dws-status` · `/dws-consent` · `/dws-login` · `/dws-logout` | `授权状态` · `同意授权` · `允许写操作` · `授权` · `退出授权` | 单聊查看或管理本人 DWS 授权与只读/读写权限切换 |
| `/dws-system` · `/dws-system-login` | `系统授权状态` · `系统重新授权` | 管理员查看或刷新系统级 DWS 授权（仅用于群旁听设施） |
| `/mute` · `/unmute` | — | 管理员在群聊内紧急静音或恢复主动回复 |
| `/group [show\|purpose\|goal\|task\|memory\|my-memory\|digest\|report\|qa]` | — | 维护群定位/目标/任务、全群与成员个人专属记忆、定时播报及限时答疑开关 |
| `/pref` · `/privacy` · `/memory` | — | 单聊维护个人表达偏好、跨群记忆授权档位及个人长期语义记忆 |
| `/remind` · `/report` | — | 单聊创建个人提醒（含工作日/周/月周期）与定时工作简报 |
| `/job` · `/worker <research\|ops\|report>` · `/task` · `/jobs` · `/job-status` · `/job-cancel` · `/job-resume` | — | 提交后台持久化任务、委派专职 Worker、管理任务线程与恢复看门狗暂停任务 |
| `/feedback <内容>` | — | 提交回答反馈至 `user_feedback` |

### 关键运行时机制

- **入站增强与产物交付**：自动串联引用消息、`mentionOnly` 上下文、图片视觉识别、PDF/Office（含 `.doc`/`.xls`/`.ppt` 借助 LibreOffice 转换）提取、语音 ASR 与短视频关键帧；支持生成并回传 `md` / `txt` / `json` / `html` / `csv` / `xlsx` / `docx` 文件，长回答超阈值自动转 `.md` 附件回传。
- **群体协作、旁听与连续激活**：消息按「群答疑模式 → `@` 激活滑动窗口判官（支持影子模式与多机器人点名识别）→ 三级旁听漏斗与只读静默调查」优先级流转，非 `@` 消息默认不打扰群聊。
- **白名单与身份归一**：外部人员（`$:`）与未授权员工按 Fail-Closed 拒绝；支持将 `staffId` 与 DWS 群事件 `openDingTalkId` 绑定归并到统一 `personKey`。
- **看门狗与预算门控**：按轮次监控无进展重复、工具连续报错与 Token 预算比例，超硬阈值自动收敛或暂停后台任务等待 `/job-resume`。

---

## 管理控制台（18 个页面）与 ChatOps

控制台与机器人同进程托管（默认 `http://<host>:8787/`），前端采用 URL Path 路由、`React.lazy` 页面级分包（`vendor-react` / `vendor-antd`）、`ConsoleErrorBoundary` 异常兜底，并支持钉钉 OAuth2 SSO 扫码登录、HttpOnly Cookie 会话与「全部登出」。

| 模块 | 包含页面（共 18 页） | 核心职责 |
| --- | --- | --- |
| 运行与交互 | **运行大盘**、**在线对话** | Stream 状态、当日用量/费用归因、SSE 在线沙盒对话（一次性票据） |
| 组织与安全 | **钉钉企业配置**、**用户使用白名单** | 凭据热更新与卡片测试、通讯录同步与员工白名单审批 |
| 模型与人设 | **大模型与人设**、**人设与身份** | 按角色模型状态与沙盒测试、分层人设、员工偏好/隐私与身份绑定 |
| 群与记忆 | **群聊旁听策略**、**群工作区**、**记忆治理** | 全局/单群旁听与 `@` 激活策略、按群路由、紧急静音、群目标任务、三层记忆检索治理 |
| 扩展与知识 | **企业 MCP**、**术语知识库**、**技能 Skills**、**声明式插件**、**项目手册**、**测试用例库** | MCP 测试与权限策略、黑话候选审批、35 个技能在线编辑与启停、插件包管理、项目同步与手册发布、多格式测试用例导出 |
| 调度与治理 | **ReAct 审计轨迹**、**定时任务**、**数据治理** | 全链路轨迹分页回溯、定时播报与系统周期循环状态、表级保留期设置与 dry-run 清理 |

**权限模型（4 角色 RBAC）**：`admin`（全部写权限）、`group_admin`（受控群策略维护）、`editor`（日常内容/知识编排）、`viewer`（只读查看）；通过 `ADMIN_API_TOKEN` / `ADMIN_VIEWER_TOKEN` 或 `DINGTALK_SSO_*` 映射分配。

**管理员单聊（ChatOps）**：仅在管理员白名单成员与机器人**单聊**时物理挂载 7 个管控工具（`admin_inspect_system_status`、`admin_manage_mcp_server`、`admin_update_llm_or_persona`、`admin_list_groups`、`admin_configure_group_bystander`、`admin_send_group_message`、`admin_query_traces`），普通员工单聊及任何群聊均不可见。

---

## 管理 API 与可观测性端点

除健康检查、登录与 Webhook 外，其余管理接口均位于 `/api/v1/admin` 前缀下，需通过 `Authorization: Bearer <token>` 或 `/api/v1/auth/session` Cookie 鉴权（禁止通过 `?token=` Query 传参）。

| 分类 | 主要端点 |
| --- | --- |
| **探针与可观测性** | `GET /health` · `GET /healthz` · `GET /readyz` · `GET /metrics`（Prometheus Counter / Gauge / Histogram） |
| **认证与 SSO** | `GET/POST/DELETE /api/v1/auth/session` · `POST /api/v1/auth/logout-all` · `GET /api/v1/auth/dingtalk/{config,login,callback}` |
| **对话与 Webhook** | `POST /api/v1/admin/chat/tickets` · `GET /api/v1/chat/stream` · `POST /api/v1/webhooks/github` |
| **大盘、用量与多机器人** | `GET /dashboard` · `GET /usage?days=1` · `GET /usage/departments?days=1[&format=csv]` · `GET /bots` · `GET /flow-eval?days=7&limit=500` · `GET /traces` · `GET /audit-logs` · `GET /feedback` |
| **系统配置与白名单** | `GET/PUT /config/dingtalk` · `POST /config/dingtalk/test-card` · `GET/PUT /config/llm` · `POST /config/llm/test` · `GET /whitelist` · `/whitelist/stats` · `POST /whitelist/sync` · `PUT /whitelist/:staffId` · `POST /whitelist/batch` |
| **群治理与路由** | `GET /groups` · `/groups/directory` · `POST /groups/sync-directory` · `PUT /groups/default-policy` · `GET/PUT /groups/:id/policy` · `GET /groups/:id/activation` · `POST /groups/:id/activation/close` · `POST /groups/emergency-mute` · `GET/PUT /groups/:id/workspace` · `/groups/:id/goals` · `/groups/:id/tasks` · `GET/PUT/DELETE /groups/:id/model-route` |
| **MCP、技能与插件** | `GET/POST/PUT/DELETE /mcp-servers` · `POST /mcp-servers/:id/test` · `GET/PUT /mcp-access-policies` · `GET/POST/PUT/DELETE /skills` · `/skills/modules` · `/skills/usage` · `/skills/:id/{enable,disable,resource}` · `GET /plugins` · `POST /plugins/{validate,install}` · `/plugins/:id/{upgrade,enable,disable,rollback}` |
| **知识、项目、人设与治理** | `GET/POST/PUT/DELETE /glossary` · `/glossary-candidates/{approve,reject}` · `GET/POST/PUT/DELETE /projects` · `/projects/:id/{sync,status,handbook}` · `GET/POST /github/{status,test}` · `GET/PATCH/DELETE /memories` · `GET/PUT/DELETE /personas/:scope/:key` · `GET /identities` · `POST /identities/bind` · `GET/PUT /person-settings/{preferences,consents}` · `GET/PATCH/POST /testcases/workspaces*` · `GET/POST/PUT/DELETE /scheduled-tasks` · `GET /scheduled-tasks/system-loops` · `GET/PUT /governance*` |

---

## 安全模型与核心数据表

| 安全域 | 防护机制 |
| --- | --- |
| **身份与接入** | 4 角色 RBAC + 钉钉 OAuth2 SSO；HMAC-SHA256 签名 HttpOnly Cookie、`ADMIN_TRUST_PROXY`、Origin CSRF 校验、登录失败 IP 限流与全局会话吊销 |
| **密钥与传输** | `ENCRYPTION_MASTER_KEY` 启用动态凭据 AES-256-GCM 落库加密及密钥轮换；接口、审计快照与日志对手机号/邮箱/身份证/API Key 自动脱敏 |
| **沙盒与网络** | `quickjs-emscripten` WebAssembly 无网络只读 JS 沙盒；`web_fetch` 固定 DNS + 拒绝内网/保留 IP 与跳转复核；GitHub 仅限 HTTPS 与白名单主机 |
| **工具与审批** | `TOOL_EXECUTION_ALLOWLIST` / `DENYLIST` 外层过滤；DWS 子命令白名单 + 高危写操作强制 `/confirm` 与系统唯一真实性确认校验 |
| **企业白名单与隔离** | Fail-Closed 员工白名单校验；三层记忆与 ACL RAG 按群/部门/成员严格隔离，支持按会话或员工级联删除 |

核心 PostgreSQL 数据表覆盖会话与记忆（`conversations`、`messages`、`conversation_summaries`、`semantic_memories`、`glossary_terms`、`glossary_candidates`）、配置与身份审计（`sys_configs`、`agent_configs`、`admin_audit_logs`、`react_traces`、`user_whitelist`、`person_identities`、`person_identity_aliases`、`persona_profiles`、`person_preferences`、`person_memory_consents`、`dws_identities`、`dws_write_tasks`）、群治理与调度（`bystander_policies`、`group_workspaces`、`group_goals`、`group_tasks`、`group_model_routes`、`dingtalk_group_directory`、`silent_investigations`、`agent_jobs`、`agent_job_events`、`agent_tasks*`、`scheduled_tasks`、`task_results`、`usage_ledger`、`cluster_shared_state`、`governance_settings`）以及知识/扩展（`skills`、`skill_usage`、`plugins`、`plugin_versions`、`projects*`、`testcase_workspaces`、`pending_actions`、`tool_execution_ledger`、`user_feedback`）。

---

## 运维排障与质量评测

### 日常检查与测试

```bash
pnpm run lint             # 全量 TypeScript 类型检查 + 控制台检查 + 隐私词/密钥静态扫描
pnpm run lint:biome       # Biome 代码规范扫描
pnpm run typecheck        # @anthys/contracts + 服务端类型检查
pnpm test                 # 后端与契约单元测试（Vitest）
pnpm -C web-console test  # Web 控制台组件与路由单元测试
pnpm run build            # 构建契约包、控制台生产资源与服务端 dist/
```

### 检索基准与真实轨迹回放评测

```bash
# 30 题项目检索 Golden Set 评测（需连通 DATABASE_URL）
pnpm eval:golden -- --project=anthys --json=tmp/golden-report.json

# 基于 react_traces 真实数据的回归评测（不触发大模型调用）
pnpm eval:flow -- --days=7 --limit=500 --json=tmp/flow-report.json
```

### 常见排障方向

| 现象 | 排查方式 |
| --- | --- |
| 启动退出提示缺少变量 | 按错误输出补齐 `.env` 必填项；生产环境若未设置 `ADMIN_API_TOKEN` 默认拒绝启动 |
| 访问 `/` 返回 404 | 未执行 `pnpm run build`，`web-console/dist` 静态产物尚未生成 |
| 卡片未刷新或仅收到文本兜底 | 查看 `DINGTALK_CARD_TEMPLATE_ID` 是否配置或是否为「AI 卡片」场景且含 `content`（或 `DINGTALK_CARD_CONTENT_KEY`）字段 |
| 群内非 `@` 无回复 | 检查 `bystander_policies` 是否启用 `bystander_enabled` / `proactive_reply_enabled` / `activation_enabled`，以及 DWS `dws group listener ready` 日志与白名单状态 |
| DWS 写操作或查询报权限/过期 | 员工可在单聊发送「授权」重新设备码登录；应用缺权限点时管理员会收到开通指引单聊通知 |

---

## 已知边界与开源治理

- **集群多实例**：开启 `CLUSTER_ENABLED=true` 时由 PostgreSQL advisory lock 选主统一消费 Stream 与调度后台任务；进程内 Prometheus 计数器、`ActivationDecisionLog` 与全员通知冷却按单实例统计。
- **指令匹配边界**：斜杠命令与中文口令（如「确认」「取消」「允许写操作」）采用精确匹配；静默调查沿用默认调查模型配置，不读取按群模型路由。
- **扩展约束**：插件体系为纯声明式技能与 MCP 节点分发，不执行安装脚本；GitHub 与项目索引均为只读视图。
- **开源治理与反馈**：
  - 开源协议：[Apache License 2.0](./LICENSE)
  - 安全漏洞披露规范：[SECURITY.md](./SECURITY.md)
  - 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
  - 问题与建议欢迎提交 [GitHub Issues](https://github.com/SongJok/anthys/issues)。
