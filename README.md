# 钉钉智能体

> English Documentation: [README.en.md](./README.en.md)

一个面向企业内部的知识与运维助手：以钉钉机器人的形态出现在单聊和群聊里，使用企业的 MCP 服务、钉钉 DWS 能力与隔离沙盒回答跨系统问题；在群里不打扰地旁听，只在真正需要时主动介入；回答过程与管控操作都留痕、可审计，运行期的模型、人设、预算、MCP、群策略与钉钉凭据都能在线热更新而无需重启。

- **开箱即用的钉钉接入**：基于 Stream 模式，不需要公网域名、Webhook 或内网穿透；支持只 `@` 无正文（`mentionOnly`）回溯引用/最近群消息与引用追问上下文串联。
- **过程可见的回答**：AI 卡片实时展示状态角标与流式正文（超长回答默认自动转为 `.md` 文档附件或分片文本兜底），支持 `/steer` 实时引导与并发排队背压，工具调用与推理过程完整落库可审计。
- **克制的主动回复与连续对话**：群内全量旁听与三级漏斗判定高优介入；按群开启 `@` 激活连续对话与影子模式（含多机器人点名识别、判定日志排查、`/stop`/`/reset` 自然退场），以及高优先级群答疑模式。
- **越用越懂团队**：工作记忆 + 情景摘要 + 语义画像三层记忆，按 `global` / `group` / `group_member` / `user` 四种作用域隔离；企业术语库支持高频词自动晋升候选池与待审审批闭环。
- **可扩展的知识层**：技能按目录渐进披露，声明式插件只声明技能与 MCP、不执行代码，项目手册把仓库事实沉淀成可发布的 12 章说明，并可接 GitHub 只读工具与测试用例工作区。
- **办公与工程技能包**：内置 22 个技能（办公协作、研发工程、数据洞察、元能力、通用兜底 5 组），覆盖日常聊天、黑话整理、链接阅读、数据分析、日周月报、项目文档、钉钉办公、调研简报与内部同事视角；另从能力市场导入 13 个技能覆盖研发、测试、数据分析与高德 LBS，支持多域工具套件按需门控。
- **全模态入站与产物回传**：支持图片（视觉转录）、PDF / Office 文档（Word / Excel / PPT / CSV / Markdown）、语音 ASR（优先复用钉钉转写）与短视频关键帧解析；支持生成并回传 `md` / `txt` / `json` / `html` / `csv` / `xlsx` / `docx` 产物，以及测试用例多格式导出。
- **会自己到点干活**：个人提醒与定时 AI 任务（每天 / 工作日 / 每周 / 每月）、确定性工作简报、群目标播报、群定时任务及后台持久化任务/Worker/任务线程，投递严格按个人与群隔离。
- **不用记命令**：授权与写操作确认支持「同意授权」「允许写操作」「确认」「取消」「停止」等中文口令，与斜杠命令等价。
- **双通道动态管控**：管理员既可以在钉钉单聊里用自然语言（ChatOps）管控与排障，也可以在 18 个页面的 Web 控制台（支持 Admin / Viewer 双角色 RBAC 与 HttpOnly Cookie 会话）逐项配置、保存即生效。
- **企业级边界**：管理员白名单、员工使用白名单、DWS 按人隔离鉴权与写操作分级确认、工具允许/禁止清单、沙盒隔离、凭据掩码与全量操作审计。

---

## 目录

- [适用场景](#适用场景)
- [工作方式](#工作方式)
- [快速部署](#快速部署)
- [功能说明](#功能说明)
- [管理控制台](#管理控制台)
- [管理员单聊（ChatOps）](#管理员单聊chatops)
- [管理 API](#管理-api)
- [安全与数据](#安全与数据)
- [运维与排障](#运维与排障)
- [已知边界](#已知边界)

---

## 适用场景

| 场景 | 员工看到的效果 |
| --- | --- |
| 故障排查 | 在群里讨论报错时，机器人主动拉取生产日志、检索代码与接口文档，给出可执行的结论 |
| 数据速查 | 单聊询问「上周订单超时的集中原因」，机器人调用数据服务并用沙盒做聚合统计 |
| 流程查询 | @ 机器人问「本周日程」「我的待办」「这份文档怎么规定的」，机器人调用 DWS 查询；确认后也可建日程、建待办、发审批 |
| 代码理解 | 问「这个项目从哪开始读」「这个符号在哪定义」，机器人基于项目快照给出文件、行号与提交；也可同步 GitHub 仓库、查看 Issue 与 PR |
| 知识沉淀 | 团队术语、同事职责、历史结论被逐步记住，后续回答不再从零解释；自己在某个群里的分工只在那个群生效 |
| 定时干活 | 单聊说「每天下午 4 点检索一份 AI 新闻简报发我」，到点机器人自己联网检索并把简报私发给你；群里说「每周一 9 点播报群进度」则只发到该群 |
| 公司口径 | 问「我们公司这条业务线怎么样」，机器人以内部同事视角讲业务基本盘、跨岗位协同与待攻坚点，而不是外部尽调口吻 |
| 运营管控 | 管理员调整人设、预算、MCP 与群策略，或一键紧急静音；模型与密钥在 `LLM_MODEL_SOURCE=env` 时由 `.env` 统一管理 |
| 需求把关 | 超过 15 分钟 / 12 万 Token 或明文写着重活的需求，机器人直接说明不认可并停止执行，避免长时间空转 |

---

## 工作方式

```mermaid
flowchart LR
  A[员工 / 群成员] -->|单聊、@ 机器人、群消息| B(钉钉 Stream + DWS 群事件)
  B --> C{入站与路由}
  C -->|单聊 / @ / 只@回溯 / 命令| D[ReAct 智能体 & 并发背压]
  C -->|群内未 @| E{答疑 / @激活 / 三级旁听}
  E -->|激活判官 / 旁听判定 / 静默调查| D
  D --> F[按需工具套件<br/>MCP · DWS · 项目 · GitHub · 搜索 · 沙盒 · 测试用例 · 产物]
  D --> G[三层记忆 & 术语库]
  D --> H[AI 卡片流式 / 超长转文档]
  I[Web 控制台 / Admin ChatOps] --> J[动态配置中心]
  J -.热更新.-> B
  J -.热更新.-> D
  J -.热更新.-> F
```

1. 钉钉 Stream 接收单聊与 `@` 消息，DWS 个人事件长连接按群策略订阅并补齐群内非 `@` 消息；双方共用跨来源消息领取与投递租约，避免同条消息双响应。
2. 单聊与 `@` 消息先经白名单与命令拦截，支持只 `@` 无正文（`mentionOnly`）回溯引用或最近群消息；长任务或并发超槽位可按策略转入持久化后台队列与专职 Worker。
3. 群内非 `@` 消息按优先级流转：**答疑模式优先** → **群激活滑动窗口判官**（结合最近群聊、引用消息与当前机器人名称判定，跳过或回退） → **三级旁听漏斗与只读静默调查**。
4. 多模态入站自动完成引用补全、图片视觉转录、PDF/Office 文档解析、语音 ASR 与短视频关键帧提取，再由按角色路由与多域工具套件按需门控组装上下文。
5. 状态角标与正文实时写入 AI 卡片（>2400 字默认自动转 `.md` 文档附件回传，失败则分片文本兜底），思维链、看门狗干预、工具轨迹与激活判定日志同步留痕。
6. 回答完成后异步压缩情景摘要、抽取多作用域语义记忆并推动高频术语进入待审候选池；动态配置变更通过配置中心跨分区广播热生效。

---

## 快速部署

### 前置条件

| 项目 | 要求 |
| --- | --- |
| 运行环境 | Node.js 24 及以上、pnpm |
| 数据库 | PostgreSQL，并启用 `pgvector` 扩展（语义记忆的向量列） |
| 钉钉 | 企业内部应用 + 机器人，消息接收方式选择 **Stream 模式** |
| 大模型 | 任一 OpenAI 兼容接口（DeepSeek、GLM、Qwen 等）或 Anthropic Messages API |
| 浏览器 | 管理控制台支持现代 Chrome / Edge / Safari |

推荐部署形态：一个常驻进程同时承担机器人与管理控制台，置于内网或受控网络，由 Nginx 之类反向代理对外暴露控制台端口即可。

### 钉钉侧准备

1. 在钉钉开放平台创建企业内部应用，启用机器人，记录 **AppKey**、**AppSecret** 与 **RobotCode**（通常与 AppKey 相同）。
2. 在钉钉卡片平台创建 **AI 卡片模板**（卡片模板场景必须选 **「AI 卡片」**），模板内需要一个用于流式输出的 **Markdown 变量**，默认名 `content`：

   | 变量 | 用途 |
   | --- | --- |
   | `content` | 卡片正文：状态角标、答案与参考来源按顺序实时写入 |

   > 钉钉的流式更新接口（`PUT /v1.0/card/streaming`）只对 AI 卡片模板的 `content` 字段生效；写入 `thinking_section` / `answer_section` / `status_bar` 等自定义变量会返回 `500 未知错误`，卡片会停在「处理中」。如模板的内容字段另有命名，通过 `DINGTALK_CARD_CONTENT_KEY` 指定。
   > 应用需在权限管理中开通 `Card.Instance.Write`、`Card.Streaming.Write` 与 `qyapi_robot_sendmsg`，并把模板关联到该应用。

3. 记录模板 ID，稍后填入 `DINGTALK_CARD_TEMPLATE_ID`。
4. 将机器人加入目标群。群内 @ 机器人会正常应答；非 @ 消息由 DWS 长连接旁听（见下文「群聊旁听与主动回复」），命中条件才主动回复。

### 安装依赖与初始化数据库

> 建议先按下一节创建 `.env`（至少确认 `DATABASE_URL`），再执行初始化。

```bash
# 安装依赖（pnpm monorepo 统一管理根工程、packages/contracts 与 web-console）
pnpm install

psql "postgres://localhost:5432/dingtalk_agent" -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;"
pnpm run db:migrate   # 生产推荐：执行 drizzle/ 版本化增量迁移
# 若为已启用 db:push 的存量库，先执行一次基线标记再迁移：
# pnpm run db:baseline && pnpm run db:migrate
pnpm run db:seed      # 可选：预写入默认人设与模型配置，已有记录不覆盖
```

> 也可直接使用容器编排一键拉起 PostgreSQL (pgvector) + Anthys：`docker compose up -d --build`，或使用 `deploy/helm/anthys/` 部署至 Kubernetes。

> 数据库连接串默认为 `postgres://localhost:5432/dingtalk_agent`，可通过 `DATABASE_URL` 覆盖；`psql` 命令请替换为实际连接串。
> `db:push` 已关闭逐步确认（`strict: false`）：新增表/列会自动应用，真遇到数据丢失语句仍会中断，避免非交互部署误删数据。
> 人设与模型配置在服务启动时也会自动补齐，`db:seed` 主要用于提前初始化或 CI 场景。

### 环境变量

将 `.env.example` 复制为 `.env`，按下列分组填写。缺少必需项时进程会立即退出并列出缺失的变量名。

> `.env` 以及 `.env.local`、`.env.production` 等变体已被 `.gitignore` 忽略，禁止提交到 GitHub；只提交不含真实密钥的 `.env.example` 与 `deploy/.env.production.example`。`pnpm test` 会检查示例文件没有真实密钥、Git 也没有跟踪任何 `.env` 密钥文件。

**运行时与数据库**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | `development` | 运行环境标识 |
| `LOG_LEVEL` | `info` | 日志级别 |
| `AGENT_STATE_DIR` | `.state` | 运行期状态根目录（插件安装、项目快照与索引等） |
| `AGENT_WORKSPACE_DIR` | `.workspace` | 工具工作区根目录（`deliver_artifact` 与沙箱共享） |
| `DATABASE_URL` | `postgres://localhost:5432/dingtalk_agent` | PostgreSQL 连接串 |

**钉钉接入**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DINGTALK_CLIENT_ID` | 必填 | 企业内部应用 AppKey |
| `DINGTALK_CLIENT_SECRET` | 必填 | 应用 AppSecret |
| `DINGTALK_ROBOT_CODE` | 必填 | 机器人编码，通常等于 AppKey |
| `DINGTALK_CARD_TEMPLATE_ID` | 可选 | AI 卡片模板 ID（配置后启用流式 AI 卡片，留空降级文本直发；模板场景须为「AI 卡片」） |
| `DINGTALK_CARD_LAYOUT` | `ai` | 卡片布局：`ai` 单 `content` 流式字段；`v1`/`v2` 多变量模板 |
| `DINGTALK_CARD_CONTENT_KEY` | `content` | `ai` 布局下的流式字段名，需与模板变量一致 |
| `DINGTALK_CARD_SHOW_THINKING` | `false` | 是否在卡片中展示具体思维链与工具细节；状态角标始终展示 |
| `DINGTALK_BOT_EMOTION_ENABLED` | `true` | 处理问题期间在用户消息上贴表情，回答交付后撤回 |
| `DINGTALK_BOT_EMOTION_NAME` | `Like` | 贴的表情名（钉钉表情列表英文文案，`Like` 即「赞」） |

**大模型与角色路由**

模型与密钥默认由 `.env` 管理（`LLM_MODEL_SOURCE=env`），同一进程按角色使用不同供应商。控制台仍可修改人设，但模型、密钥与温度字段需改 `.env` 后重启。三个角色各自支持 `PROVIDER`、`BASE_URL`、`API_KEY`、`MODEL`、`TEMPERATURE`、`THINKING`、`MAX_TOKENS` 与 `DIALECT`。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_MODEL_SOURCE` | `env` | `env`：按角色读取 `.env`；`database`：兼容旧版，允许控制台保存的模型覆盖 |
| `DEEPSEEK_API_KEY` | 空 | DeepSeek 密钥，默认角色通过 `${DEEPSEEK_API_KEY}` 引用 |
| `KIMI_API_KEY` | 空 | Kimi / Moonshot 密钥（暂不使用，保留以便切回管理员角色） |
| `GLM_API_KEY` | 空 | 智谱密钥，主动回复角色、视觉与联网搜索共用 |
| `LLM_PROVIDER` | `openai-compatible` | 默认角色协议 |
| `LLM_BASE_URL` | `https://api.deepseek.com/v1` | 默认角色接口地址 |
| `LLM_API_KEY` | `${DEEPSEEK_API_KEY}` | 默认角色密钥，接口与审计中只显示掩码 |
| `LLM_MODEL` | `deepseek-flash` | 默认角色：员工单聊、群聊 @ 与全量 ReAct（DeepSeek V4.1 Flash） |
| `LLM_TEMPERATURE` | `0.3` | 默认角色采样温度 |
| `LLM_THINKING` | `high` | 思维链强度：`off` / `auto` / `low` / `high` / `max` |
| `LLM_MAX_TOKENS` | `8192` | 默认角色单次输出上限；留空用供应商默认 |
| `LLM_DIALECT` | 空 | `openai` / `deepseek` / `moonshot` / `zhipu` / `dashscope` / `volcengine` / `gemini` / `ollama`；留空按 Base URL 推断 |
| `LLM_ADMIN_*` | 见 `.env.example` | 管理员单聊与子代理：默认 DeepSeek `deepseek-flash`（暂不使用 Kimi，复用 `${DEEPSEEK_API_KEY}`，`THINKING=max`） |
| `LLM_PROACTIVE_*` | 见 `.env.example` | 旁听分类、主动回复、规划器与记忆摘要：默认 GLM `glm-5.3-flash`，`LLM_PROACTIVE_THINKING=low` 降低延迟 |
| `LLM_ENABLE_NATIVE_REASONING` | `true` | 旧变量；仅在未设置 `LLM_THINKING` 时生效 |
| `PERSONA_NAME` | `小钉` | 机器人名称 |
| `PERSONA_ROLE_PROMPT` | 见示例 | 人设 Prompt |
| `PERSONA_SPEAKING_STYLE` | 见示例 | 语气与表达风格 |
| `ORG_NAME` | `本企业组织` | 机器人所属组织名，在 `.env` 中配置并注入系统提示的组织身份段 |
| `BOT_ADMIN_NAME` | `系统管理员` | 开发者 / 管理员称呼，员工遇到问题时被引导联系此人 |
| `DEFAULT_LOCATION_ADDRESS` | 空 | 机器人部署地，注入系统提示的默认位置段；留空时不注入 |
| `DEFAULT_LOCATION_CITY` | 空 | 默认位置所属城市 |
| `DEFAULT_LOCATION_LONGITUDE` / `DEFAULT_LOCATION_LATITUDE` | 空 | 默认位置坐标（GCJ-02），用户问「附近/周边」且未指明地点时作为中心点 |

`LLM_ADMIN_*` 与 `LLM_PROACTIVE_*` 使用与 `LLM_*` 相同的后缀。任一角色的 `BASE_URL` / `API_KEY` / `MODEL` 缺失时回退默认角色，默认角色不可用时回退 `LLM_PROACTIVE_*`，启动日志会写出回退原因。供应商方言影响请求格式：DeepSeek 发送 `thinking` 与 `reasoning_effort`，Kimi 省略 `temperature` 并使用 `max_completion_tokens`，GLM-5.3 系列强制思考、只能通过 `reasoning_effort` 调节强度（`off` 会降级为 `low`），工具循环会把 `reasoning_content` 原样回传。

**公网搜索**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WEB_SEARCH_ENABLED` | `true` | 是否向模型暴露 `web_search`；控制台「钉钉企业配置」可运行期开关并持久化 |
| `WEB_SEARCH_BASE_URL` | 沿用智谱地址 | 智谱 Web Search API 地址；大模型不是智谱时默认 `https://open.bigmodel.cn/api/paas/v4` |
| `WEB_SEARCH_API_KEY` | 见下方回退链 | 默认按 `GLM_API_KEY` → `LLM_PROACTIVE_API_KEY` 回退；仅当 Base URL 指向智谱时才复用 `LLM_API_KEY`，避免把别家 Key 发到智谱 |
| `WEB_SEARCH_ENGINE` | `search_pro` | `search_std` / `search_pro` / `search_pro_sogou` / `search_pro_quark` |
| `WEB_SEARCH_COUNT` | `5` | 单次返回条数 1–50；搜狗引擎仅支持 10/20/30/40/50，会自动向上取整 |
| `WEB_SEARCH_CONTENT_SIZE` | `medium` | 摘要长度，`medium` 或 `high` |
| `WEB_SEARCH_TIMEOUT_MS` | `12000` | 单次搜索超时 |
| `WEB_SEARCH_REDACT` | `true` | 出站前脱敏手机号、邮箱、证件号与密钥；内部术语不拦截 |
| `WEB_SEARCH_CACHE_TTL_SECONDS` | `300` | 相同查询的结果缓存秒数；`0` 关闭缓存 |
| `WEB_SEARCH_MAX_CALLS_PER_HOUR` | `30` | 单会话每小时真实调用上限；`0` 不限制 |
| `WEB_SEARCH_DAILY_LIMIT` | `500` | 本进程每天真实调用上限；`0` 不限制 |

单聊与群聊都会挂载该工具。查询只发往公网搜索引擎，企业内部数据仍应走企业 MCP 或 DWS；上游鉴权失败、限流或超时会以可读错误回传模型，不阻断其余工具。

生产护栏：相同查询在 TTL 内直接复用结果，并发相同查询只发起一次请求；单会话小时配额与进程日配额用完后，工具返回「基于已有信息回答」的引导而不是继续计费。缓存与配额都是进程内状态，多实例部署时各实例独立计数。运行指标见 `/metrics`：`web_search_requests_total{result=success|empty|cache_hit|inflight_join|rate_limited|daily_limited|error}`、`web_search_results_total` 与 `web_search_duration_ms_total`。

**公网链接读取**

群聊或单聊里发来的公开链接，可由 `web_fetch` 直接打开并提取标题、描述与正文；只读、不执行网页脚本，内容会标注为外部不可信数据。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WEB_FETCH_ENABLED` | `true` | 是否向模型暴露 `web_fetch` |
| `WEB_FETCH_TIMEOUT_MS` | `12000` | 单页请求超时 |
| `WEB_FETCH_MAX_MB` | `2` | 单页响应体上限（MB） |
| `WEB_FETCH_MAX_CHARS` | `2500` | 单次返回正文默认字符数，工具参数可调至 3200 |
| `WEB_FETCH_DNS_SERVERS` | 空（系统 DNS） | 可选的独立 DNS 服务器 IP，逗号分隔，例如 `223.5.5.5,119.29.29.29`；用于绕开本地代理返回的 fake-IP，解析结果仍会做私网与保留地址校验 |
| `WEB_FETCH_CACHE_TTL_SECONDS` | `600` | 相同链接结果缓存秒数；`0` 关闭缓存 |
| `WEB_FETCH_MAX_CALLS_PER_HOUR` | `20` | 单会话每小时调用上限；`0` 不限制 |
| `WEB_FETCH_DAILY_LIMIT` | `300` | 本进程每天调用上限；`0` 不限制 |

安全边界：只允许 `http` / `https` 标准端口，拒绝带账号密码的链接；解析后固定 DNS 结果再连接，本机、内网、链路本地、组播与保留地址一律拒绝，每次重定向都重新校验；最多跟随 3 次跳转。只读取 HTML、纯文本、JSON、XML 等文本内容，二进制、登录页、404 与限流会返回可读错误。响应体与耗时都有上限，压缩格式会被解开后再截断。

**推理预算**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LOOP_MAX_WALL_TIME_MS` | `900000` | 单轮回答的最大墙钟时间（15 分钟），超出即拒接并停止 |
| `LOOP_MAX_TOTAL_TOKENS` | `120000` | 单轮回答的 Token 上限，超出即拒接并停止 |
| `LOOP_MAX_CONSECUTIVE_SAME_TOOL` | `2` | 同一工具同参数连续调用上限 |
| `LOOP_MAX_ITERATIONS` | `40` | 单次运行最多模型轮数（含工具轮），超出即拒接并停止 |
| `LOOP_MAX_PARALLEL_TOOLS` | `4` | 同一轮内工具调用的最大并发数 |
| `LOOP_CONVERGENCE_CHECK` | `true` | 是否启用信息收敛自检 |
| `TOOL_TIMEOUT_SECONDS` | `300` | 单次工具调用（含 MCP）的最长等待；实际还受 `config/mcp-servers.json` 的 `timeoutMs` 约束 |
| `ASYNC_REACT_ENABLED` | `false` | 高耗时同步对话超出阈值后是否自动转入后台异步 Job 执行 |
| `ASYNC_REACT_THRESHOLD_SECONDS` | `25` | `ASYNC_REACT_ENABLED=true` 时触发异步接管的耗时阈值（秒） |
| `TESTCASE_EXTENDED_BUDGET_ENABLED` | `true` | 命中测试用例编写意图或绑定工作区时是否放宽预算，超限交付已有草稿 |
| `TESTCASE_MAX_TOTAL_TOKENS` | `2000000` | 测试用例长任务硬上限（Token，代码上限钳制 200 万） |
| `TESTCASE_MAX_ITERATIONS` | `200` | 测试用例长任务推理轮次上限（代码上限钳制 200） |
| `TESTCASE_MAX_WALL_SECONDS` | `3600` | 测试用例长任务墙钟上限（秒，代码上限钳制 7200） |
| `MAX_ACTIVE_RUNS` | `10` | 进程级同时执行的回答槽位上限；`0` 不限流 |
| `BACKPRESSURE_TO_BACKGROUND` | `true` | 全局槽位满时将无附件新提问转入持久化后台队列 |
| `LLM_MAX_CONCURRENT_REQUESTS` | `12` | 同供应商端点下共享的 LLM 在途请求并发上限；`0` 不限流 |
| `TOOL_SUITES_LIST` | 全部默认套件 | 多域按需工具套件门控（支持 `project_code,dws_office_write,browser_automation,lbs_and_travel,finance_market,testcase_workspace`；设 `none` 关闭） |
| `TASK_CONTINUATION_COOLDOWN_SECONDS` | `60` | 外部事件（如 GitHub Webhook）唤醒关联后台任务增量跟进的冷却秒数 |

**记忆**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MEMORY_WINDOW_MESSAGES` | `20` | 群聊上下文保留的最近消息数 |
| `MEMORY_SINGLE_WINDOW_MESSAGES` | `10` | 单聊上下文保留的最近消息数 |
| `MEMORY_COMPRESSION_THRESHOLD_TOKENS` | `12000` | 触发情景摘要的 Token 阈值 |
| `MEMORY_COMPRESSION_RATIO` | `0.6` | 每次压缩最早的对话比例 |
| `MEMORY_SEMANTIC_LIMIT` | `6` | 每次组装上下文时召回的语义记忆条数 |
| `MEMORY_TERMINOLOGY_PROMOTION_THRESHOLD` | `3` | 同术语语义记忆重复强化达到该次数后自动进入术语待审候选池 |

**向量语义记忆**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EMBEDDING_ENABLED` | `false` | 是否启用 pgvector 向量召回；关闭时回退关键词匹配 |
| `EMBEDDING_BASE_URL` | 沿用 `LLM_BASE_URL` | OpenAI 兼容的 embeddings 接口地址 |
| `EMBEDDING_API_KEY` | 沿用 `LLM_API_KEY` | embeddings 接口密钥 |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | 向量模型名称 |
| `EMBEDDING_DIMENSIONS` | `1536` | 向量维度；必须与数据库 `vector(1536)` 一致，否则启动时记录错误并禁用 embedding |

启用后，语义记忆写入时生成向量，召回时按余弦距离排序；术语库在关键词未命中时回退向量召回，项目同步会为所有分块写入向量并参与混合检索。`EMBEDDING_DIMENSIONS` 不是 1536 时 embedding 会被禁用，避免写入失败；embedding 服务异常会自动降级为关键词检索，不影响回答。

**企业术语知识库**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `GLOSSARY_PROMPT_ENABLED` | `true` | 是否把高频术语注入系统提示词 |
| `GLOSSARY_PROMPT_LIMIT` | `80` | 系统提示注入条数上限，最大 100 |
| `GLOSSARY_PROMPT_CHAR_BUDGET` | `4000` | 注入系统提示的术语段落字符预算，超出时优先保留高频与当前提问高相关术语 |
| `GLOSSARY_RETRIEVAL_LIMIT` | `4` | 每次提问检索的术语卡条数上限，最大 10 |

术语内容全部在控制台「术语知识库」页面维护；启用 `EMBEDDING_ENABLED` 后，术语检索会在关键词未命中时回退 pgvector 相似度召回，历史术语的向量会在启动后台补齐。

**技能、插件与项目**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EXTENSIONS_SKILLS_ENABLED` | `true` | 是否挂载技能目录与 `skill_*` 工具 |
| `EXTENSIONS_PLUGINS_ENABLED` | `true` | 是否启用声明式插件的安装与运行时合并 |
| `EXTENSIONS_PROJECTS_ENABLED` | `true` | 是否挂载项目工具、项目同步与项目手册 |
| `EXTENSIONS_DEFAULT_PROJECT_ID` | 空 | 问题未点名项目时使用的默认项目；空则由模型选择或主动询问 |
| `SKILL_CATALOG_LIMIT` | `30` | 注入系统提示的技能明细条数上限，范围 1–50；模块摘要行不受它裁剪 |
| `SKILL_CATALOG_MAX_CHARS` | `1600` | 「## 可用技能」段的字符总预算，范围 300–6000；明细最多占 60%，剩余全部给模块摘要 |
| `PROJECT_BRIEF_MAX_CHARS` | `2000` | 注入系统提示的项目简报长度上限，范围 200–8000 |
| `SKILLS_BUILTIN_DIR` | `skills/builtin` | 随仓库发布的内置技能目录，支持 `<模块>/<技能>` 两级结构 |
| `SKILLS_MARKET_DIR` | `skills/market` | 从能力市场导入并 vendor 进仓库的技能目录，同样支持两级结构 |
| `SKILLS_LOCAL_DIR` | `skills/local` | 团队自建技能目录，支持在线编辑与热重载，保持扁平不分模块 |
| `PLUGIN_ALLOWED_COMMANDS` | 空（使用 `npx,uvx,node,python3,docker`） | 插件 stdio MCP 允许的裸命令，逗号分隔 |
| `PLUGIN_ALLOW_MISSING_SECRETS` | `false` | 缺少必需密钥时是否允许先安装；允许时插件保持禁用 |
| `PROJECT_ALLOWED_ROOTS` | 空（仅仓库根目录） | `local` 来源项目允许读取的根目录，逗号分隔 |
| `PROJECT_SEED_DIR` | `projects` | 启动时导入 `<id>/project.json` 与 `manual/*.md` 的种子目录 |
| `PROJECT_SYNC_INTERVAL_SECONDS` | `900` | 未配置 `autoSyncMinutes` 时的项目自动同步间隔 |

**GitHub 只读工具**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `GITHUB_ENABLED` | `false` | 是否向模型暴露 `github_*` 只读工具；修改后需重启进程，控制台「项目手册」页会显示真实运行状态 |
| `GITHUB_TOKEN` | 空 | GitHub Token，只从环境变量读取；代码检索必需，公开仓库读取可选 |
| `GITHUB_API_BASE` | `https://api.github.com` | 必须是 HTTPS，且主机在默认白名单或 `GITHUB_ALLOWED_HOSTS` 内 |
| `GITHUB_ALLOWED_HOSTS` | 空 | 额外允许的 GitHub Enterprise API 主机名，逗号分隔 |
| `GITHUB_CACHE_TTL_SECONDS` | `300` | ETag / 304 缓存秒数，`0` 关闭，最大 300 |
| `GITHUB_WEBHOOK_SECRET` | 空 | `/api/v1/webhooks/github` 的 HMAC-SHA256 验签密钥，未配置则关闭接口 |

技能、插件与项目的完整命令、清单字段和失败模式见 [开发文档](docs/skills-plugins-project-handbook-design.md)。

**多模态入站与产物投递**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VISION_ENABLED` | `false` | 是否调用视觉模型把用户图片转成文字描述 |
| `VISION_BASE_URL` | 存在 `GLM_API_KEY` 时为智谱地址，否则沿用 `LLM_BASE_URL` | 视觉模型接口地址 |
| `VISION_API_KEY` | 沿用 `GLM_API_KEY`，再回退 `LLM_API_KEY` | 视觉模型接口密钥 |
| `VISION_MODEL` | 存在 `GLM_API_KEY` 时为 `glm-5.3-flash`，否则沿用 `LLM_MODEL` | 支持图片输入的模型名 |
| `VISION_MAX_TOKENS` | `4096` | 视觉识别单次输出上限（推理 token 也计入；过低会截断文档转录） |
| `VISION_TIMEOUT_MS` | `90000` | 视觉识别单次超时；文档逐字转录较慢 |
| `VISION_REASONING_EFFORT` | 空（供应商默认） | 视觉推理档位 `low`/`medium`/`high`；智谱 GLM-5.3 建议 `low` |
| `ATTACHMENT_MAX_MB` | `20` | 入站附件大小上限 |
| `AUDIO_ASR_ENABLED` | `false` | 是否启用语音/音频 ASR 转写（钉钉已自带语音转文字时优先零成本复用） |
| `AUDIO_ASR_BASE_URL` / `API_KEY` / `MODEL` | 空 / 空 / `whisper-1` | 兼容 OpenAI `/v1/audio/transcriptions` 的 ASR 接口配置（含语言、超时与 MB 上限） |
| `VIDEO_ANALYSIS_ENABLED` | `true` | 是否对短视频/录屏提取关键帧并交视觉模型摘要（依赖宿主机 `ffmpeg`，缺失时静默降级） |
| `VIDEO_MAX_FRAMES` / `FFMPEG_BINARY` | `4` / `ffmpeg` | 视频最多提取帧数与 `ffmpeg` 可执行路径 |
| `ARTIFACT_DELIVERY_ENABLED` | `true` | 是否向模型暴露 `deliver_artifact` 与 `artifact_generate` |
| `CARD_OVERFLOW_TO_DOCUMENT` | `true` | 超长卡片正文（>2400 字）自动导出为完整 `.md` 文档附件回传，避免纯文本分片刷屏 |
| `SOFFICE_PATH` | 自动探测 | LibreOffice `soffice` 可选路径，用于转换旧版 `.doc/.xls/.ppt` 文档 |
| `ARTIFACT_MAX_MB` | `20` | 回传文件大小上限 |
| `ARTIFACT_ROOTS` | 空 | 额外允许回传的目录（逗号分隔，相对项目根目录） |

入站图片与文件会先按 `downloadCode` 换取下载地址，落盘到 `.workspace/attachments/<messageId>/`；启用视觉模型后，图片会附带一段文字描述再交给主模型。未启用时仅保留本地路径，可提示用户改用文字描述。

**写操作确认**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TOOL_CONFIRMATION_ENABLED` | `true` | 是否要求非 DWS 写操作与 DWS 高危操作先经「确认」确认；DWS 普通写操作在本人授权后直接执行 |
| `TOOL_CONFIRMATION_TTL_SECONDS` | `300` | 待确认动作的有效期（秒） |
| `TOOL_EXECUTION_ALLOWLIST` | 空 | 只允许执行的工具名单（逗号分隔，支持结尾 `*`）；留空不限制 |
| `TOOL_EXECUTION_DENYLIST` | 空 | 禁止执行的工具名单，优先级高于 allow；确认路径同样拦截 |

**群聊全员通知**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `GROUP_NOTIFY_ALL_ENABLED` | `false` | 是否开启原生 @所有人 通知；开启后仅管理员可见 `group_notify_all` 工具，默认关闭灰度 |
| `GROUP_NOTIFY_ALL_COOLDOWN_SECONDS` | `60` | 同群两次全员通知的最小间隔（秒） |
| `GROUP_NOTIFY_ALL_DAILY_QUOTA` | `10` | 单群每个上海自然日的全员通知上限 |

**群聊旁听**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BYSTANDER_ENABLED` | `true` | 是否开启群聊旁听 |
| `BYSTANDER_PROACTIVE_REPLY` | `true` | 是否允许非 @ 主动回复 |
| `BYSTANDER_SILENT_INVESTIGATION_ENABLED` | `true` | 群级默认：是否允许对 SILENT 消息做只读后台调查 |
| `BYSTANDER_SLIDING_WINDOW_SIZE` | `20` | 每群保留的旁听条数 |
| `BYSTANDER_COOLDOWN_SECONDS` | `180` | 同群两次主动回复的最小间隔 |
| `BYSTANDER_CONFIDENCE_THRESHOLD` | `0.82` | 触发主动回复的最低置信度 |
| `BYSTANDER_TRIGGER_TOPICS` | `线上故障,SQL查询,接口报错,发布排期` | 重点关注主题（逗号分隔） |
| `BYSTANDER_DEBOUNCE_MS` | `8000` | 疑似提问后的防抢答等待窗口 |
| `BYSTANDER_LISTEN_ENABLED` | `true` | 是否用 DWS 长连接补齐非 @ 群消息 |
| `BYSTANDER_LISTEN_GROUPS` | 空 | 额外需要旁听的群 `openConversationId`（逗号分隔） |
| `BYSTANDER_LISTEN_IGNORE_SENDERS` | 空 | 忽略的发送人展示名或 ID，通常填机器人自己的名字 |
| `BYSTANDER_LISTEN_SETTLE_SECONDS` | `3` | 等 Stream 先处理 @ 消息的静默窗口（秒） |
| `BYSTANDER_LISTEN_REFRESH_SECONDS` | `60` | 群白名单从 `bystander_policies` 重新加载的间隔（秒） |

**群聊 @ 激活对话（默认关闭，按群开启）**

每次有人 `@` 机器人后开启群级滑动激活窗口，默认 5 分钟；每次成功回复或新的 `@` 都会续期（群内执行 `/stop`、`停止` 或 `/reset` 会立即关闭当前窗口）。激活期内，非 `@` 消息先由快模型结合最近群聊、引用消息（按 `quotedMessage.messageId` 从群缓冲回填）与当前机器人名称判断是否在向当前机器人说话；支持跨源消息（Stream + DWS）与引用语义串联。答疑模式生效时完全走原答疑链路；非定向、低置信、超时或异常回退原旁听链路，判官明确判断无需回复时则结束激活判定，避免重复进入旁听。影子模式只记录激活判定、不新增激活回复，并继续走原旁听判定；定时播报默认不续期。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `GROUP_ACTIVATION_ENABLED` | `false` | 群激活默认开关，建议在控制台按群开启 |
| `GROUP_ACTIVATION_TTL_SECONDS` | `300` | `@` 或成功回复后的滑动续期时间（秒） |
| `GROUP_ACTIVATION_CONFIDENCE` | `0.7` | 消息指向判官的最低置信度 |
| `GROUP_ACTIVATION_DEBOUNCE_MS` | `1500` | 判官前的防抢答等待（毫秒） |
| `GROUP_ACTIVATION_JUDGE_TIMEOUT_MS` | `4000` | 判官超时（毫秒） |
| `GROUP_ACTIVATION_MODEL_ROLE` | `proactive` | `proactive` 快模型 / `default` 主模型 |
| `GROUP_ACTIVATION_MAX_REPLIES` | `0` | 预算窗口最大回复数，`0` 不限 |
| `GROUP_ACTIVATION_REPLY_WINDOW_SECONDS` | `600` | 回复预算计数窗口（秒） |
| `GROUP_ACTIVATION_REPLY_LOCK_SECONDS` | `180` | 单群回复互斥锁时长（秒） |
| `GROUP_ACTIVATION_REFRESH_ON_SCHEDULED` | `false` | 定时播报是否续期激活窗口 |
| `GROUP_ACTIVATION_SHADOW_MODE` | `false` | 只判定和记录，不实际回复 |

控制台「已接入钉钉群」可查看真实监听状态与激活实时徽标（剩余秒数、已回次数），点击「激活详情」可查看最近 20 条判官/影子判定记录并手动「结束激活」，也可编辑全局默认策略。开启激活但显示「未订阅」的群收不到非 `@` 消息，保存开启旁听即可加入监听。工程约束包括跨来源去重、处理状态机、单群回复互斥、提交前复核、回复预算、判官熔断和集群共享状态；一键紧急静音会同时关闭旁听、主动回复和群激活。

**用量配额与模型路由**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `USAGE_QUOTA_ENABLED` | `false` | 是否启用每日 Token 配额；用量流水始终记录 |
| `USAGE_DAILY_TOKENS_PER_USER` | `0` | 单员工每自然日 Token 上限，`0` 表示不限 |
| `USAGE_DAILY_TOKENS_PER_CONVERSATION` | `0` | 单群每自然日 Token 上限，`0` 表示不限 |
| `USAGE_DAILY_COST_MICROS` | `0` | 全部署每自然日人民币成本预算（micros，1 元 = 1e6），`0` 表示不限；只统计已定价轮次 |
| `MODEL_PRICING_JSON` | 空 | 模型单价（人民币/百万 Token），用于估算 `usage_ledger` 成本；格式见下方 |

配额按 Asia/Shanghai 自然日切分。超出配额时，@ 消息直接收到配额提示且不再调用模型，主动回复则静默跳过。

`MODEL_PRICING_JSON` 支持 `default` 兜底价与按模型覆盖，`input`/`output` 必填，`cachedInput` 可省略（缺省按输入价计）：

```json
{"default":{"input":2,"output":8,"cachedInput":0.5},"models":{"glm-5.3-flash":{"input":0.5,"output":1}}}
```

成本按输入、缓存输入、输出三段 Token 计算，落库为人民币 micros（`cost_micros`，1 元 = 1e6）。未配置价格或模型未命中时，流水标记 `priced=false`，汇总会单独显示「已定价轮次」，不会把未定价当成 0 元。价格由部署方维护，项目不内置供应商报价。

模型按角色取自 `LLM_*`、`LLM_ADMIN_*`、`LLM_PROACTIVE_*`，详见「大模型与角色路由」。旧版 `LLM_ROUTE_*` 已移除且不再读取。

**规划器与子代理**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PLANNER_ENABLED` | `false` | 是否在长问题/工具较多时先产出 3–7 步计划再进入 ReAct 循环 |
| `PLANNER_MIN_CHARS` | `80` | 触发规划的用户问题最小字符数 |
| `PLANNER_MIN_TOOLS` | `8` | 触发规划的最小可用工具数（与字符数条件取或） |
| `SUBAGENT_ENABLED` | `false` | 是否向模型暴露 `delegate_research`，派发只读子代理做专题检索 |
| `SUBAGENT_TIMEOUT_SECONDS` | `90` | 单个子代理的墙钟上限（秒） |
| `SUBAGENT_MAX_TOKENS` | `20000` | 单个子代理的 Token 预算 |
| `WORKER_ROUTER_TOOL_ENABLED` | `true` | 是否向主代理暴露多 Worker 路由工具 `dispatch_worker` |
| `SCHEDULED_TASK_MAX_CONCURRENCY` | `3` | 定时任务调度器的最大并发执行数 |

规划器只产出步骤文本并注入系统提示，不额外占用工具调用；计划进度会在卡片轨迹中实时更新。子代理只能使用只读工具，拥有独立预算与超时，且不会触发写操作确认流程。

**多实例部署（可选）**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CLUSTER_ENABLED` | `false` | 通过 PostgreSQL advisory lock 选主；仅 leader 消费 Stream，standby 只提供健康检查与管理端 |
| `CLUSTER_LOCK_KEY` | `dingtalk-agent` | 选主锁名，同时用于共享状态表的命名空间 |
| `CLUSTER_RETRY_SECONDS` | `5` | standby 重新抢主的间隔（秒） |
| `CLUSTER_HEARTBEAT_SECONDS` | `10` | leader 续约心跳间隔（秒） |
| `CLUSTER_CONFIG_POLL_SECONDS` | `30` | 从共享配置表拉取其他实例变更的间隔（秒） |

启用集群后，去重、旁听冷却与群聊转录状态写入 `cluster_shared_state` 表，任一实例重启都不会丢失去重窗口和冷却时间。配置变更会落库，其他实例在下一轮轮询时按分区（`llm`/`loopPolicy`/`dingtalk`/`mcp`/`routes`）触发对应的热更新事件。数据库不可达时自动回退到进程内状态，单实例部署无需开启。

**数据治理与脱敏**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATA_REDACTION_ENABLED` | `true` | 日志与 ReAct 轨迹落库前脱敏手机号、邮箱、身份证号与常见密钥格式 |
| `RETENTION_MESSAGES_DAYS` | `180` | 会话消息与情景摘要保留天数 |
| `RETENTION_TRACES_DAYS` | `90` | ReAct 轨迹保留天数 |
| `RETENTION_ATTACHMENTS_HOURS` | `24` | 入站附件目录保留小时数 |
| `RETENTION_AUDIT_DAYS` | `365` | 管理审计日志保留天数 |
| `RETENTION_USAGE_DAYS` | `365` | 用量流水保留天数 |
| `DATA_CLEANUP_INTERVAL_SECONDS` | `86400` | 定时清理间隔；集群模式下仅 leader 执行 |
| `DATA_CLEANUP_DRY_RUN` | `false` | 定时清理只统计不删除，适合上线前观察 |

保留期可在控制台「数据治理」页调整，调整后写入 `governance_settings`，重启后仍生效。手动清理默认 dry-run，确认后再执行删除；按会话或员工级联删除会同步清理消息、摘要、轨迹、用量、任务结果、反馈、旁听策略、定时任务与对应附件目录，并要求显式 `confirm`，操作会写入管理审计。日志脱敏覆盖普通文本参数与结构化对象字段；如需排障保留原文，可临时设置 `DATA_REDACTION_ENABLED=false`。

**管理控制台与企业 MCP**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_API_TOKEN` | 空 | 管理 API 完全权限 Token；支持 Bearer 头与 `/api/v1/auth/session` HMAC HttpOnly Cookie 会话（禁止 `?token=` 查询参数） |
| `ADMIN_VIEWER_TOKEN` | 空 | 只读访客 Token；仅允许 GET/HEAD/OPTIONS 与 `/metrics`，写操作返回 `403`（同样禁止 `?token=`） |
| `ADMIN_ALLOW_INSECURE` | `false` | `NODE_ENV=production` 且未设 Token 时默认拒绝启动；仅受控内网可显式放行 |
| `ADMIN_TRUST_ACTOR_HEADER` | `false` | 是否采信请求头 `X-Admin-Staff-Id` 作为审计操作人，仅受信反代场景开启 |
| `ADMIN_PORT` | `8787` | 管理 API 与控制台端口 |
| `ADMIN_STAFF_IDS` | 空 | 允许使用管理指令的钉钉 StaffId（逗号分隔），与 `DINGTALK_ADMIN` 合并去重 |
| `DINGTALK_ADMIN` | 空 | 机器人管理员的 StaffId，与 `ADMIN_STAFF_IDS` 等价；也可在控制台「系统设置」的管理员白名单中调整 |
| `DWS_CLI_ENABLED` | `true`（`.env.example` 中为 `false`） | 是否启用 DWS 命令行工具源 |
| `DWS_BINARY` | `dws` | `dws` 可执行文件路径；需要指定 Node 版本时可指向包装脚本 |
| `DWS_PROFILE_ROOT` | `.state/dws-profiles` | 每员工独立 DWS home 根目录（0700，按 profile 隔离配置），已在 `.gitignore` 中忽略 |
| `DWS_CORP_ID` | 空 | 设备码授权的目标企业 corpId；配置后登录显式指向该组织，并拒绝绑定其他组织账号 |
| `SANDBOX_ENABLED` | `true` | 是否启用隔离沙盒工具 |
| `MARKET_DATA_ENABLED` | `true` | 是否启用受控行情取数工具 `market_data_fetch` |
| `MCP_SERVERS_CONFIG` | `config/mcp-servers.json` | 首次启动时的 MCP 节点定义 |
| `ENTERPRISE_MCP_ENDPOINT` | 空 | 示例企业 MCP 的地址，供配置文件中 `${...}` 引用 |
| `ENTERPRISE_MCP_TOKEN` | 空 | 示例企业 MCP 的访问令牌，供配置文件中 `${...}` 引用 |
| `AMAP_WEB_KEY` | 空 | 高德开放平台 **Web 服务** 类型 Key，供 `amap` 节点引用；填入后重启并在控制台启用节点 |

### 构建与启动

```bash
pnpm build               # 构建控制台静态资源，并编译服务端到 dist/index.js
pnpm start               # 直接使用 Node 运行编译产物 dist/index.js（生产推荐）
pnpm start:dev           # 开发期通过 tsx 直接运行 src/index.ts
pnpm typecheck           # TypeScript 类型检查
pnpm lint                # 前后端类型检查 + 静态安全规范检查
pnpm test                # 运行后端单元测试
pnpm -C web-console test # 运行管理控制台单元测试
```

> 生产运行 `pnpm start` 不再依赖 `tsx` 热编译启动；首次拉取或升级后请执行 `pnpm build` 生成 `dist/index.js` 与 `web-console/dist`。

启动后：

- 机器人通过 Stream 连接钉钉，日志会出现 `dingtalk agent is ready`。
- 管理控制台监听 `http://<host>:8787/`，同时提供 `/api/v1/admin/*` 与健康检查 `/health`。
- 未执行 `pnpm build` 时服务仍可运行，但访问 `/` 不会返回控制台页面。

### 上线自检

1. 打开 `http://<host>:8787/health`，返回 `{"ok":true}`。
2. 打开控制台 → **钉钉企业配置**，确认「Stream 连接状态」为已连接。
3. 在钉钉单聊或群里 @ 机器人问一个简单问题，确认卡片先显示「正在思考…」、随后流式渲染正文并切到「已完成」；也可先在「大模型与人设」页发起沙盒对话，快速验证模型连通性。
4. 在群里发一条非 @ 的技术求助，确认机器人按策略主动回复；再发一条闲聊，确认保持安静。

### 阿里云 ECS 部署（单机 + 自建 PostgreSQL）

`deploy/` 目录提供可直接执行的脚本，适用于 Ubuntu 24.04 / Alibaba Cloud Linux 3：

| 文件 | 作用 |
| --- | --- |
| `deploy/install-system-deps.sh` | 安装 Node 24、pnpm、构建工具链、PostgreSQL 16 + pgvector、Docker |
| `deploy/init-database.sh` | 创建数据库角色与库，启用 `vector` 扩展 |
| `deploy/.env.production.example` | 生产环境变量模板 |
| `deploy/dingtalk-agent.service` | systemd 常驻单元 |
| `deploy/nginx.conf` | 控制台反向代理（含来源 IP 限制与 SSE 配置） |
| `deploy/deploy.sh` | 幂等部署：拉代码 → 装依赖 → 构建 → 建表 → 重启 → 健康检查 |

首次部署顺序：

```bash
sudo bash deploy/install-system-deps.sh
sudo bash deploy/init-database.sh                 # 打印生成的 DATABASE_URL
sudo useradd -m -s /bin/bash anthys 2>/dev/null || true
sudo -u anthys git clone git@github.com:SongJok/anthys.git /opt/anthys/app
sudo cp deploy/.env.production.example /opt/anthys/app/.env
sudo chown anthys:anthys /opt/anthys/app/.env && sudo chmod 600 /opt/anthys/app/.env
sudo -u anthys pnpm -C /opt/anthys/app install --frozen-lockfile
# 填好 .env 后执行版本化数据库迁移
sudo -u anthys pnpm -C /opt/anthys/app run db:migrate
sudo -u anthys pnpm -C /opt/anthys/app build
sudo cp deploy/dingtalk-agent.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now dingtalk-agent
sudo cp deploy/nginx.conf /etc/nginx/conf.d/ && sudo nginx -t && sudo systemctl reload nginx
```

后续升级只需 `sudo bash deploy/deploy.sh`：脚本会拉代码、装依赖、构建、执行 `db:push` 与 `db:extend`、重启并做健康检查。只想跳过表结构同步时设置 `SKIP_DB_PUSH=1`。

> 钉钉 Stream 模式是出站长连接，服务器无需为机器人开放公网入站端口；只有管理控制台需要对外暴露，请用安全组与 Nginx 双重限制来源 IP。
> 依赖安装**不要加 `--prod`**：启动脚本使用的 `tsx` 在 devDependencies 中。`isolated-vm` 需要现场编译，故依赖脚本会安装 `build-essential` 与 `python3`。

---

## 功能说明

### 会话与卡片

- 单聊与群聊 @ 机器人走同一套回答链路，回答过程实时写入一张 AI 卡片。
- 收到消息后先投递占位卡片（`正在思考…`）再开始解析附件与推理，附件较多时用户也能立刻看到反馈；同时机器人在原消息上贴一个表情，回答交付后自动撤回。
- 支持**只 `@` 无正文**（`mentionOnly`）与**引用回复**（`quotedMessage`）：只 `@` 机器人且无提问文本时，自动回溯所引用消息或群内最近一条有效发言并补齐上下文；成员引用消息继续追问时（包含激活窗口内非 `@` 追问），会按 `quotedMessage.messageId` 从群缓冲回填原发言人/正文并注入 `【引用消息（…）】`。
- 群聊被 @ 提问或激活窗口内定向回复时，回复正文第一行先点名提问人（`@昵称`）再给答案；卡片投递本身带 `atUserIds`，文本兜底则用 `@userId` + `at.atUserIds` 组成真实提及。群内普通旁听主动插话、定时播报不点名。
- 卡片使用 AI 卡片模板的 `content` 单字段流式输出：状态角标、答案与参考来源按顺序合成一份 Markdown 写入，收尾时带 `isFinalize` 让卡片从「处理中」切到「完成」，答案就在第一张卡片里，不会再发一条重复消息。
- 默认**不在卡片里展示具体思维链与工具入参**，只保留状态角标（正在思考 / 正在调用工具 / 已完成）；思维链仍写入审计轨迹。需要把过程也展示给员工时置 `DINGTALK_CARD_SHOW_THINKING=true`。
- 单条卡片正文控制在约 2400 字符内：超出部分在 `CARD_OVERFLOW_TO_DOCUMENT=true`（默认）时自动生成完整 `.md` 文档附件并校验投递租约后回传，避免超长文本分片刷屏；文档回传关闭或失败时再按 1500 字分片 text fallback 兜底。
- 流式刷新按「最新值合并 + 单飞」提交，QPS 由令牌桶兜底，并带超时与指数退避重试，长回答不会刷屏或把钉钉接口打满；隐藏思维链时纯思考增量不触发刷新。
- 并发槽位与背压控制：进程级并发上限由 `MAX_ACTIVE_RUNS` 控制（同会话始终串行）；槽位占满且无附件时，按 `BACKPRESSURE_TO_BACKGROUND=true` 自动转入后台队列完成后单聊通知。

### 附件与产物

- **全模态入站解析**：支持单聊或群里发送**图片、文档、音频与短视频/录屏**并 `@` 机器人提问；附件按下载码落盘到 `.workspace/attachments/<messageId>/`：
  - **图片**：开启 `VISION_ENABLED` 后先由视觉模型逐字转录或描述（文档/试卷/表格/代码与数学公式用 LaTeX），输出截断时自动扩容重试一次。
  - **文档**：内置解析 `.pdf`、`Word (.docx)`、`Excel (.xlsx/.csv)`、`PPT (.pptx)` 与文本/Markdown；可选配置 LibreOffice `SOFFICE_PATH` 转换旧版 `.doc/.xls/.ppt`。
  - **语音/音频**：优先零成本复用钉钉自带语音识别结果；未带转写且 `AUDIO_ASR_ENABLED=true` 时调用兼容 Whisper 的 ASR 接口。
  - **视频**：`VIDEO_ANALYSIS_ENABLED=true` 且宿主机有 `ffmpeg` 时抽取关键帧交视觉模型摘要（缺失时静默降级为文件提示）。
- **结构化产物生成与回传**：模型可通过 `artifact_generate` 在工作区受控目录生成 `.md` / `.txt` / `.json` / `.html` / `.csv` / `.xlsx` / `.docx` 报告与表格文件，再通过 `deliver_artifact` 上传媒体并发送钉钉文件消息；只允许白名单目录（`.workspace` 与 `ARTIFACT_ROOTS`），超限或越界会直接拒绝。
- 入站附件下载失败不会丢弃整条消息：失败项会写进提示词，用户仍可收到基于现有信息的回答；指标 `agent_attachments_total` / `agent_attachment_failures_total` 可观察下载情况。

### 写操作确认与引用来源

- 非 DWS 写操作工具（MCP 中声明为 `write` / `destructive`，或按工具名推断）不会直接执行：机器人先登记一次待确认动作，把参数与风险等级展示出来，并结束本轮回答。
- DWS 是例外：本人授权有效时，创建/修改日程、待办、审批、文档（追加）、通讯录与提交日志等普通写操作直接执行；取消日程、覆盖文档等高危操作仍进入确认闸门。
- 用户回复「确认」（或 `/confirm`）才真正执行，回复「取消」（或 `/cancel`）丢弃；确认请求 5 分钟（`TOOL_CONFIRMATION_TTL_SECONDS`）内有效，同一会话新请求会覆盖旧请求。
- 待确认动作只允许发起人或管理员确认；确认时执行的是登记时缓存的参数，不会让模型重新生成一遍调用。
- 待确认动作持久化在 `pending_actions` 表，进程重启后未过期的请求仍可继续确认。
- 设置 `TOOL_CONFIRMATION_ENABLED=false` 可关闭闸门，所有工具直接执行（DWS 高危操作也不再询问，请谨慎）。
- 执行层另有一道全局白名单：`TOOL_EXECUTION_ALLOWLIST` / `TOOL_EXECUTION_DENYLIST` 在工具提供方外层统一过滤，主代理、静默调查、Worker 与子代理都看不到被禁工具；确认执行前会再次校验，避免策略变更后旧待确认动作绕过限制。
- **确认提示只能由系统生成**：确认文案由 `ToolApprovalGate` 在真实登记待确认动作后输出。模型若不调用任何工具就自己编造「操作需要确认…」文本，会被 Harness 真实性拦截拦下（见「动态推理预算」），历史里的此类文本在回放时也会被替换为系统记录，避免模型照着模仿。
- 工具输出中的 URL 会自动提取为「参考来源」：去重、保留前若干个，并随 `citation` 事件推送到卡片引用区与轨迹。

### 对话内命令

在单聊或群里 @ 机器人发送以下命令（支持全角 `／`），不会触发模型推理。**授权与写操作确认另有中文口令**，员工不必记斜杠命令，见下方「中文口令」。

| 命令 | 作用 |
| --- | --- |
| `/help` | 查看可用命令 |
| `/status` | 当前会话是否正在生成、最近一次运行摘要 |
| `/stop` | 停止本会话正在进行的回答、清空排队问题，若在群内执行同时结束当前群激活窗口（也支持自然语言「停止 / 暂停 / 关闭」） |
| `/steer <补充指令>` | 在当前回答进行中实时注入补充要求或纠正方向（不中断排队） |
| `/retry` | 重跑上一条问题 |
| `/reset` | 清空本会话的历史消息；在群内执行时同步关闭当前群激活窗口 |
| `/trace` | 查看最近一次回答的推理与工具轨迹 |
| `/dws-status` | 查看本人 DWS 授权状态、账号、授权范围与令牌到期时间 |
| `/dws-consent [agree\|write\|read\|revoke]` | 单聊内查看、同意或调整本人 DWS 授权范围 |
| `/dws-login` | 单聊内发起本人 DWS 设备码授权 |
| `/dws-logout` | 单聊内清除本人本机 DWS 登录态（保留同意记录） |
| `/dws-system` | 查看系统级 DWS 授权状态（仅管理员，仅用于旁听等基础设施） |
| `/dws-system-login` | 发起系统级 DWS 设备授权（仅管理员） |
| `/mute`、`/unmute` | 群内静音 / 恢复主动回复（仅管理员、仅群聊） |
| `/group [show\|purpose\|responsibility\|goal\|task\|note\|memory\|my-memory\|digest\|report] ...` | 群内维护本群定位、职责、目标、任务、群记忆与本人在本群的专属记忆，查看进度摘要或设置定期播报（仅群聊；播报创建需管理员） |
| `/pref [show\|length\|lang\|address\|extra\|on\|off\|reset]` | 单聊内查看 / 设置回答长度、语言、称呼与补充要求 |
| `/privacy [show\|groups\|allow\|deny\|clear]` | 单聊内设置个人记忆在群聊中的使用档位与生效群白名单 |
| `/memory [list\|search\|add\|share\|private\|forget] ...` | 单聊内查看、检索、添加或删除个人记忆，并控制单条记忆能否在群聊召回 |
| `/feedback <内容>` | 对最近一次回答提交反馈，写入 `user_feedback` |
| `/confirm` | 执行本会话待确认的写操作（仅发起人或管理员） |
| `/cancel` | 取消本会话待确认的写操作 |
| `/remind <时间> <内容>` | 单聊内创建提醒或定时 AI 任务，支持一次性与每天 / 工作日 / 每周 / 每月周期；`/remind list`、`/remind cancel <ID>` |
| `/report <周期> <时间>` | 单聊内订阅日 / 周 / 月工作简报；`/report list`、`/report preview [weekly\|monthly]`、`/report cancel <ID>`（`/reports` 是等价别名） |
| `/job <需求>` | 提交后台任务，完成后机器人单聊通知结果；任务持久化到 `agent_jobs`，进程重启不丢 |
| `/worker <research\|ops\|report> <需求>` | 交给指定 Worker 执行：独立工具白名单、预算与结构化回执 |
| `/task new <需求>` | 创建任务线程并提交后台任务，自动关联来源消息、会话与作业 |
| `/task list`、`/task show <ID>` | 查看本会话任务线程与详情（ID 支持前缀） |
| `/task link <ID> <类型> <引用> [说明]` | 关联 URL、文档、议题、卡片或已有后台任务 |
| `/task subscribe <ID>`、`/task unsubscribe <ID>` | 订阅 / 取消订阅线程更新 |
| `/task close <ID>` | 关闭任务线程（不会自动取消后台任务） |
| `/jobs` | 查看本会话最近的后台任务 |
| `/job-status <ID>` | 查看后台任务状态、耗时与结果摘要（ID 支持前缀） |
| `/job-cancel <ID>` | 取消排队或执行中的后台任务（仅发起人或管理员） |
| `/job-resume <ID> [补充要求]` | 恢复被看门狗暂停的任务，可追加一句约束后重新排队（仅发起人或管理员） |

**中文口令**：授权与确认这类高频操作可以直接发中文，与对应斜杠命令完全等价（首尾的引号、句号、感叹号会被忽略）。机器人所有面向员工的提示文案也统一使用中文口令。

| 中文口令 | 等价命令 |
| --- | --- |
| 确认 / 确认执行 / 同意执行 | `/confirm` |
| 取消 / 取消执行 / 取消操作 / 放弃 | `/cancel` |
| 授权 / 开始授权 / 重新授权 / 钉钉授权 / 登录授权 | `/dws-login` |
| 授权状态 / 查看授权 | `/dws-status` |
| 授权范围 / 授权说明 | `/dws-consent` |
| 同意授权 | `/dws-consent agree` |
| 允许写操作 / 开启写权限 / 允许写入 | `/dws-consent write` |
| 改回只读 / 仅只读 / 关闭写权限 | `/dws-consent read` |
| 撤销授权 | `/dws-consent revoke` |
| 退出授权 / 清除授权 | `/dws-logout` |
| 系统授权状态 | `/dws-system`（管理员） |
| 系统重新授权 | `/dws-system-login`（管理员） |

同一会话（单聊或群聊）严格按到达顺序串行处理：群里多人先后 @ 机器人时，先 @ 的问题先回答完整，后来的问题进入队列等待，不会为了回答下一条而中断未完成的任务。只有 `/stop`（或进程退出）会中止当前回答，并同时清空该会话排队中的问题；排队中的卡片会显示前面还有几条问题。后台任务不占用该会话队列，由独立 JobRunner 按配额领取执行。

### 后台任务队列

`/job` 把耗时需求交给持久化队列，适合需要多轮检索、跨系统查询或结果整理的任务：

- 任务写入 PostgreSQL `agent_jobs`，状态包含 `queued` / `running` / `paused` / `succeeded` / `failed` / `cancelled`；进程崩溃后，租约过期的 `running` 任务会被其他实例重新领取。
- JobRunner 用 `FOR UPDATE SKIP LOCKED` 原子领取任务，默认每 5 秒轮询、单实例并发 2 个；执行过程写入 `agent_job_events`，可通过 `/job-status` 查看。
- 任务复用对话会话、记忆与工具链，但不会打断当前对话；结果同时写入会话历史，并通过机器人单聊通知发起人。
- 失败任务按 `maxAttempts` 自动退避重试；连续失败进入 `failed` 并通知发起人。
- 命中运行看门狗的硬预算时任务进入 `paused` 并通知发起人；`paused` 任务不会被自动领取，需要 `/job-resume <ID>` 显式恢复。
- 集群模式下只有持有主锁的实例运行 JobRunner 与定时调度器，避免重复执行。
- 任务成功后结果写入 `task_results`（每个会话保留最近 300 条），模型可用 `task_result_search` 检索本会话历史任务结果；检索严格按会话隔离，定时播报不重复沉淀。设置 `TASK_MEMORY_ENABLED=false` 可关闭写入与工具挂载。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JOB_RUNNER_INTERVAL_SECONDS` | `5` | 后台任务轮询间隔（秒） |
| `JOB_LEASE_SECONDS` | `1800` | 任务执行租约，需大于单任务最长执行时间；租约过期可被重新领取 |
| `JOB_MAX_CONCURRENCY` | `2` | 单实例同时执行的后台任务数 |
| `TASK_MEMORY_ENABLED` | `true` | 是否沉淀任务结果并挂载 `task_result_search` |

**Worker 化执行**：`/worker <research|ops|report> <需求>` 把任务交给带独立画像的执行单元。三类 Worker 共用持久化队列、租约与用量归因，但各自拥有工具白名单、独立预算和结构化回执：

| Worker | 工具范围 | 默认预算（墙钟 / Token / 轮数） |
| --- | --- | --- |
| `research` | 只读工具；排除管理工具、破坏性工具与递归委派 | 600s / 100k / 20 |
| `ops` | 业务工具（破坏性工具除外），非 DWS 写操作与 DWS 高危操作仍需回复「确认」 | 900s / 160k / 30 |
| `report` | 默认只读，只汇总数据源并生成报告 | 900s / 120k / 25 |

- 工具过滤在执行层完成：`ScopedToolProvider` 只向 Worker 暴露白名单内工具，模型即使被提示词诱导也看不到写工具或管理工具；`research` 始终只读，无法通过配置放开。
- Worker 最终输出 JSON 回执（`status` / `summary` / `findings` / `actions` / `sources` / `openQuestions`）。机器人以 `summary` 作为任务结果，并在 `/job-status` 与完成通知中展示状态、关键发现与来源；解析失败时回退为原始回答，不会让任务失败。
- 用量流水会记录 `worker=research|ops|report`，便于按执行单元核算成本；任务详情会标注 Worker 与结构化状态。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WORKER_<NAME>_MAX_WALL_SECONDS` | 见上表 | 单个 Worker 任务的墙钟上限 |
| `WORKER_<NAME>_MAX_TOKENS` | 见上表 | 单个 Worker 任务的 Token 预算 |
| `WORKER_<NAME>_MAX_ITERATIONS` | 见上表 | 单个 Worker 任务的最大模型轮数 |
| `WORKER_OPS_READ_ONLY` / `WORKER_REPORT_READ_ONLY` | `false` / `true` | 是否强制只读；`research` 恒为只读 |
| `WORKER_<NAME>_TOOL_ALLOWLIST` / `WORKER_<NAME>_TOOL_DENYLIST` | 空 | 逗号分隔的工具名单，结尾 `*` 为前缀匹配 |

### 任务线程与订阅

`/task new` 把一次后台需求升级为可追踪的线程，写入 `agent_tasks`，并自动建立三类关联：来源消息（`message`）、所属会话（`conversation`）与派生后台任务（`job`）。发起人自动订阅，群内其他成员可用 `/task subscribe` 跟进。

- 后台任务完成或失败时，线程状态与摘要同步更新；订阅者收到机器人单聊通知，发起人沿用原任务通知，不会重复发送。任务被取消时线程标记为失败并记录“后台任务已取消”。
- `/task link` 可把 `url`、`doc`、`issue`、`card`、`message`、`job`、`conversation`、`other` 绑定到线程，同一线程内相同 `kind + ref` 幂等；`/task show` 展示全部链接与订阅者。
- `/task close` 只关闭线程，不会隐式取消仍在执行的后台任务；任务详情与通知会显示线程 ID，便于回到 `/task show`。
- 新增 `agent_tasks`、`agent_task_links`、`agent_task_subscriptions` 三张表；升级部署后需执行 `pnpm db:push`。

### 运行看门狗

ReAct 循环内置看门狗（`src/watchdog/RunWatchdog.ts`），只观察不执行工具，专门处理“工具一直在跑、但信息不再增加”的空转，以及预算即将耗尽的风险：

- **检测**：连续多步工具输出没有新内容、相同工具与参数被反复调用、连续多步工具全部失败、Token / 墙钟预算达到告警比例。
- **分级干预**：先向模型注入收敛约束（要求停止探索或更换查询条件）；多次提醒仍无改善则**降级**——停用工具，要求基于已有信息直接作答；预算达到硬阈值则**升级**——后台任务进入 `paused` 等待人工确认，交互运行直接停止，避免继续消耗。
- **降级不删工具 schema**：停用工具只把 `tool_choice` 置为 `none`，工具定义仍原样随请求发送。移除 schema 会让供应商 KV 缓存前缀失效，且历史消息里仍引用这些工具名，删掉反而造成上下文不一致。
- **可恢复**：后台任务暂停后不会自动重跑，发起人可 `/job-resume <ID> 补充要求` 追加约束并重新排队；`/job-cancel <ID>` 直接终止。恢复会从头执行任务，而不是从暂停的那一步继续。
- **可审计**：干预会发出 `watchdog` 流式事件、写入 `agent_job_events`（类型 `watchdog` / `paused`），并记录指标 `agent_watchdog_total{action,code}`；`/job-status` 会展示暂停原因或降级说明。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WATCHDOG_ENABLED` | `true` | 是否启用运行看门狗 |
| `WATCHDOG_NO_PROGRESS_STEPS` | `3` | 连续多少步没有新信息后开始干预 |
| `WATCHDOG_MAX_INJECTIONS` | `2` | 降级前最多注入几轮约束 |
| `WATCHDOG_TOOL_ERROR_STEPS` | `3` | 连续多少步工具全部失败后干预 |
| `WATCHDOG_WARN_RATIO` | `0.8` | 预算使用比例达到该值时注入收敛约束 |
| `WATCHDOG_HARD_RATIO` | `0.95` | 预算使用比例达到该值时暂停后台任务 / 停止交互运行 |

### 模型瞬态重试

模型供应端的限流与抖动（429 / 5xx / 连接中断）由 harness 统一兜底，实现在 `src/react/modelRetry.ts`，对主循环、管理员路由、群路由、调查引擎与 Worker 一致生效：

- **只重试模型流**：重试发生在 `streamTurn` 内，工具执行在流结束之后才开始，因此重试不会重复产生副作用；写操作永不自动重试。
- **精确分类**：按 HTTP 状态码（408/429/500/502/503/504/529）、socket 错误码与传输层消息判定；Anthropic 适配器的纯文本错误按 `Anthropic API <status>` 前缀解析。401/403/400/422 等鉴权与参数错误、以及用户主动取消，一律不重试。
- **退避带抖动**：指数增长 + 50%–100% 抖动，避免多个会话同时重试打爆同一端点；等待可被取消打断，且不会越过本次运行的截止时间。
- **不污染卡片正文**：重试前若已流出半句正文，先发 `answer_reset` 清空，避免答案重复拼接；`turn_start` 每轮只发一次，重试沿用同一 `turnId`。
- **可观测**：每次重试记录指标 `agent_model_retry_total{attempt}` 并输出 warn 日志（含 step / attempt / delayMs / 原因）。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_RETRY_MAX_ATTEMPTS` | `3` | 总尝试次数（含首次），`1` 表示关闭重试 |
| `LLM_RETRY_BASE_DELAY_MS` | `600` | 首次退避基数（毫秒） |
| `LLM_RETRY_MAX_DELAY_MS` | `5000` | 单次退避上限（毫秒） |

### 上下文布局与 KV 缓存

`ContextAssembler` 按「稳定前缀 → 历史 → 易变尾部 → 当前问题」组装消息，让供应商 KV 缓存能跨轮命中：

- `messages[0]` 只放人设、安全边界、组织与位置、工具规范、术语库等跨轮稳定内容。
- 三层记忆（发言人画像 / 群聊旁听 / 历史摘要）与当前时钟放在历史之后、当前问题之前的一条独立 system 消息里。毫秒级时钟每轮都变，若留在 `messages[0]` 会让整个前缀每轮失效——线上量测显示单步运行缓存命中率仅 14%，而多步运行可达 79%，差异正是由前缀抖动造成。
- 历史保持追加式，不做块级裁剪；工具在降级时只 mask 不删除（见运行看门狗）。

### 个人提醒与工作报告

这两个能力只在**单聊**中开放，避免把个人事务和工作数据发到群里；群里发送会直接提示改用单聊。

**个人提醒与定时 AI 任务**（`/remind`）

- 时间支持相对量与绝对量：`半小时后`、`25分钟后`、`2小时后`、`3天后`、`1周后`、`今天18:30`、`明天9点`、`后天下午3点`、`2026-11-01 09:00`、`11月1日 9点`；只写时刻且已过则顺延到明天，只写月日且已过则顺延到明年。
- 也支持周期时间：`每天16:05`、`工作日上午9:30`（等价 `周一至周五`）、`每周一 09:00`、`每月1日 09:00`（日期限制 1–28）；周期任务落库为 cron，按 Asia/Shanghai 解释。
- 两种模式：`reminder` 到点发送固定提醒文本；`prompt` 到点由机器人自动执行一条 AI 指令（可联网搜索、调用工具），把生成结果直接发给用户，无需用户再回复触发。内容里出现「检索 / 汇总 / 整理…新闻 / 资讯 / 简报 / 天气 / 行情」这类意图时自动判定为 `prompt`；模型工具可显式指定 `mode`。
- 一次性任务至少要在 30 秒之后、一年之内；到点推送后任务自动停用，不会重复触发。
- 每人同时最多保留 12 个个人定时任务；`/remind list` 只列出自己的任务，ID 支持前缀匹配取消。
- 改期与去重：`/remind` 本身没有 update 子命令，但相同周期 + 相同标题再次创建会**直接更新原任务**而不是堆积重复项；模型工具 `personal_reminder_manage` 支持 `action=update` 并传 `id`（8 位前缀即可）精确改期改内容。工具回执同时返回 UTC 时间与 `nextRunLocal` 本地时间，避免模型把时区读错。
- 群里的定时需求走另一套：`group_schedule_manage` 创建**群**定时提醒 / 群定时 AI 任务，到点发到本群而不是私发个人，每群最多 8 个，只有创建人或管理员可取消。

**定时工作简报**（`/report`）

- 支持三种周期：`/report daily 09:00`、`/report weekly 周一 09:00`、`/report monthly 1 09:00`（每月日期限制在 1–28，避免短月缺失；时间按 Asia/Shanghai 解释）。
- 报告由钉钉日程、待办、审批数据**确定性生成**，不消耗模型 token：日报告含今日 / 明日日程、未完成与逾期待办、待我审批；周报 / 月报额外统计会议场次、累计时长与高频参与人。
- `/report preview` 立即生成一份当日简报用于校验，`/report preview weekly|monthly` 预览周 / 月报告。
- 每人最多订阅 4 份周期报告；任意 DWS 查询失败不会中断报告，失败原因会列在报告末尾的「数据提示」中，并提示可在单聊直接问授权状态。
- 报告与提醒按创建者的 DWS 身份查询和推送；创建者首次在单聊提问时机器人会自动发起授权，不会借用管理员账号。

单聊里也可以直接用自然语言让模型设置，例如「25 分钟后提醒我开会」「每天下午 4 点检索一份 AI 新闻简报发我」「每周一 9 点给我发工作周报」；群聊中个人工具不会挂载，改用 `group_schedule_manage` 创建群任务。创建只影响本人的提醒与订阅，因此不经过写操作确认闸门。

### 定时任务与主动播报

管理端可以创建定时任务，在指定单聊或群聊中按固定间隔或 cron 主动发起一轮回答，例如每天 9 点汇总昨日错误日志、每小时巡检一次线上状态。

- 调度支持 `intervalSeconds`（最小 30 秒）或 5 段 cron（按 Asia/Shanghai 解释，支持 `*`、`*/n`、区间、列表，周日可写 `0` 或 `7`），二者只能选其一。
- `scheduled_tasks.kind` 共六类：`prompt`（主动播报 / 定时 AI 任务）、`reminder`（一次性提醒，触发后自动停用）、`daily_report` / `weekly_report` / `monthly_report`（个人定时报告）、`group_report`（群目标进度播报）。个人任务由单聊 `/remind`、`/report` 或模型工具创建，群任务由群内工具创建，管理端只创建 `prompt`。
- **投递隔离**：个人任务（`conversationType=1`）只投递给创建者本人，创建人 staffId 无效（外部加密 ID、`cid` 开头的群 ID、`scheduler` / `admin-api` 等）时直接报错而不是误发到群；群任务（`conversationType=2`）只投递到该群，反向越界同样报错。
- **两条投递通道**：`reminder` 与个人报告是确定性文本，走机器人单聊文本通道（按 1200 字分片），不经过模型；`group_report` 与群提醒把同一份确定性文本写入群内 AI 卡片；`prompt` 类型走完整 ReAct 链路。
- `prompt` 类型到点后以「定时任务」身份走完整的 ReAct 链路：卡片流式输出、工具调用、记忆与用量记账与正常问答一致。
- **审计可归属**：定时任务、群播报、后台任务、卡片回调与管理端测试卡片产生的轨迹，员工列显示为 `定时任务（张三）` 这样的「触发类型（关联员工）」格式；员工名依次从任务 `creatorNick`、身份表、白名单与 DWS 记录解析，解析不到就只显示触发类型，不会写进身份表污染真实员工昵称。
- 单次失败不会阻塞其他任务，也不会在原定时间反复重试；失败原因写入日志，下一次仍按计划触发。
- 支持「立即执行」用于验证配置，执行后同样推进下一次触发时间。

### 群聊全员通知（原生 @所有人）

管理员在群里 @ 机器人说「通知所有人：明天 9 点开会」，模型调用 `group_notify_all` 工具，机器人复述内容并要求回复「确认」；确认后向本群投放一张带原生 @所有人 的 AI 卡片，真正触发全员提醒，而不是只在正文里写「@所有人」文字。

- **受控入口**：功能默认关闭（`GROUP_NOTIFY_ALL_ENABLED`）；开启后工具仅对管理员白名单成员暴露，执行前仍需发起人或管理员回复「确认」，执行时二次验权。
- **真实投递**：卡片群投递参数 `atUserIds={"@ALL":"@ALL"}` 在投放时触发全员提醒；卡片不可用时回退原始消息的 sessionWebhook 文本通道（`at.isAtAll=true`，仅首个分片携带，避免重复广播）。两条通道都失败时如实返回失败，不声称已通知。
- **防滥用**：同群冷却间隔、每日配额、并发防重（同一群同时只投递一条）；每次尝试与结果写入管理员审计（`GROUP_NOTIFY_ALL`）与指标 `group_notify_all_total`。
- **防虚假成功**：系统提示与工具描述明确「正文写 @所有人 不触发提醒」；未调用工具却声称「已通知所有人」会被真实性拦截清空并要求真实调用。
- 冷却与配额为进程内状态，多实例部署时各实例独立计数；定时/主动路径暂不支持全员通知。

### 群聊旁听与主动回复

机器人在群内的每一句话都会进入旁听缓冲，但绝大多数消息会在零 Token 的规则层被过滤，不会唤醒模型。是否主动回复由三级漏斗决定：

1. **规则预筛**：过滤表情、寒暄、确认短语；检查群是否处于冷却期、是否正忙于其他回答；用主题词做技术信号预筛。
2. **防抢答窗口**：疑似提问后等待一段时间，若期间已有同事回复，则保持沉默。
3. **模型判定**：对最近若干条消息做一次低温度、无工具、无思维链的结构化判定，只有 `PROACTIVE_REPLY` 且置信度达到阈值才唤醒智能体。

**入站来源**：钉钉机器人回调只推送 @ 机器人的群消息，非 @ 消息不会到达 Stream，因此旁听额外接一路 DWS 个人事件长连接：

- 启动时以 `dws event consume user_im_message_receive_group_all --flatten --ephemeral --format ndjson` 拉取当前账号收到的群消息，进程异常退出后按退避重连。
- 需要使用**系统级** DWS 登录态（管理员发送「系统重新授权」，默认读取本机 `~/.dws`），且该登录账号必须本身就在目标群里；这是平台限制下唯一能拿到非 @ 消息的途径。员工个人身份不参与旁听。
- 只旁听**显式开启**的群：`BYSTANDER_LISTEN_GROUPS` 指定的 `openConversationId`，加上控制台里 `bystander_policies` 中 `bystanderEnabled=true` 的群，白名单每分钟重新加载一次。
- 收到消息后先等待 `BYSTANDER_LISTEN_SETTLE_SECONDS`，让 Stream 先处理 @ 消息；同一条 `messageId` 已被 Stream 处理则跳过，避免双重回复。
- 富文本/卡片 JSON 与图片等非文本消息直接丢弃；机器人自己的发言通过 `BYSTANDER_LISTEN_IGNORE_SENDERS`（默认补充人设名）过滤，防止自问自答。

每个群都可以单独覆盖默认策略：

| 策略项 | 含义 |
| --- | --- |
| 旁听开关 | 是否对该群启用旁听判定与主动回复 |
| 非 @ 自主回复 | 是否允许主动发言 |
| 静默调查 | 是否对未触发主动回复的可疑消息做只读后台查证 |
| 冷却时间 | 同群两次主动回复的最小间隔 |
| 滑动窗口 | 判定时参考的最近消息条数 |
| 置信度阈值 | 主动回复的最低把握 |
| 触发话题 | 重点关注的主题 |
| 答疑模式 | 开启后在有效期内完全优先于群激活与普通旁听，对群内非 `@` 提问按答疑策略直接路由应答 |
| 群 `@` 激活开关 | 默认关闭、按群开启；`@` 或成功回复后开启滑动激活窗口（含 TTL、判官阈值/模型角色/超时、回复预算上限、并发互斥锁、影子模式与定时续期） |

管理员还可以一键**紧急静音**：关闭全部群的旁听、主动回复与群激活，机器人退回仅响应 `@` 的状态；也可随时通过控制台或 ChatOps 对单个活跃群执行手动「结束激活」。

**群 `@` 激活连续对话与答疑模式**：

- **答疑模式优先级最高**：群内可通过工具 `group_qa_mode` / `group_qa_mode_status`（或群策略）开启限时答疑模式（既支持 `@` 机器人开启，也支持在群激活窗口内直接不 `@` 发起开启并播报公告卡片）；有效期内群激活分支让路，群内非 `@` 提问直接按正常问答链路/默认模型处理。
- **消息指向判官（ActivationJudge）**：开启 `activationEnabled` 的群在 `@` 后进入滑动窗口（默认 5 分钟，可在 `/stop`、`停止`、`/reset` 或策略关闭时自动关闭）。窗口内收到非 `@` 消息时，先结合最近群聊、当前机器人名称（避免点名其他同事或同群其他机器人误响应）与 `quotedMessage` 引用原文判断「是否在向当前机器人说话」。
- **并发与投递仲裁**：DWS 与 Stream 共用 `MessageDeliveryArbiter` 与 `ActivationGuard` 原子领取和投递租约，包含回复互斥锁、提交前答疑/策略复核、`context_moved` 上下文变化抑制、超长文档导出前租约二次校验与判官连续失败熔断；多实例模式下写入 `cluster_shared_state`。
- **影子模式与排障日志**：`activationShadowMode=true` 时只跑判官并记录命中结果，不发送激活回复而继续回退原旁听判定；`ActivationDecisionLog` 按群保留最新 20 条判定详情，可在控制台「激活详情」弹窗与 ChatOps `admin_list_groups(conversationId)` 中直接排查。

**静默调查（只读）**：如果模型判定某条消息「可疑但不该主动插话」，机器人可以把它转入后台调查，而不是直接放弃：

- 调查使用独立的低温度引擎，执行层通过 `toolFilter` 只暴露 `risk=read` 的工具；即使模型被群消息诱导，也看不到写操作或审批入口。
- 调查不写会话历史、不向群里流式输出过程，只在用量流水中归因为 `jobKind=investigation`、`worker=research`。
- 输出必须是结构化 JSON：`confidence`、`findings`、`sources`、`answer`。系统按确定性规则评分：模型自评占 35%，可核实 findings 与 sources 占其余部分，并对「无法确认/不确定」等对冲表述降权。
- 证据分达到 `SILENT_INVESTIGATION_EVIDENCE_THRESHOLD` 才浮出发言；否则静默丢弃，连「我查过」都不会说。
- 每次真实调查都写入 `silent_investigations` 审计表（状态、证据分、Token、耗时、丢弃原因），便于复盘误报与成本。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SILENT_INVESTIGATION_ENABLED` | `true` | 静默调查总开关 |
| `SILENT_INVESTIGATION_MIN_CONFIDENCE` | `0.65` | 旁听判定置信度低于该值不启动调查 |
| `SILENT_INVESTIGATION_EVIDENCE_THRESHOLD` | `0.65` | 证据分达到该值才浮出 |
| `SILENT_INVESTIGATION_MAX_TOKENS` | `8000` | 单次调查 Token 预算，超出即丢弃 |
| `SILENT_INVESTIGATION_MAX_WALL_TIME_SECONDS` | `45` | 单次调查墙钟上限 |
| `SILENT_INVESTIGATION_COOLDOWN_SECONDS` | `600` | 同群两次调查的最小间隔 |
| `SILENT_INVESTIGATION_MIN_QUERY_CHARS` | `10` | 待核实问题的最短字符数 |
| `SILENT_INVESTIGATION_MAX_CONCURRENCY` | `1` | 进程内同时执行的调查数量上限 |

### 用户使用白名单

默认只有管理员和被授权的内部员工能触发机器人，所有入口共用同一套准入判定：

- **三个入口统一拦截**：Stream 单聊 / 群 @ 消息、互动卡片回调、DWS 群旁听；判定发生在写入旁听缓冲、会话历史与语义记忆之前，被拒绝的消息不会调用任何工具，也不会产生任何回复。
- **外部人员一律拒绝**：`$:LWCP_v1:$…` 等无法解析为组织 `staffId` 的发送者直接丢弃；DWS 群事件只带 `openDingTalkId`，先用 DWS 通讯录精确解析并缓存绑定，解析失败按外部人员拒绝。
- **内部员工待授权**：同步通讯录或首次交互时，员工以「待授权」进入白名单；管理员在控制台「用户使用白名单」页通过 / 拒绝，支持按姓名、staffId、部门搜索与批量操作。待授权与已拒绝状态都不会获得回复。
- **管理员始终放行**：`DINGTALK_ADMIN` 与控制台管理员白名单中的账号不受白名单状态限制。
- **通讯录同步**：优先调用钉钉通讯录 API；若某个来源扫到的人数不足历史规模的一半（典型是开发者后台「通讯录权限范围」只覆盖部分部门），自动改用覆盖更完整的来源，仍不完整时只更新在职名单、不做离职判定。同步幂等，不覆盖已有授权状态，重复执行只更新姓名、部门与最近同步时间。
- **离职即停用**：同步时通讯录里已不存在的员工会被标记为「已离职」，不再获得任何回复；该员工重新出现在通讯录中会自动回到「待授权」，需要重新审批。手动录入的条目不受离职判定影响。
- **失败即拒绝**：白名单判定出现数据库或通讯录异常时按拒绝处理（fail-closed），不会因故障放开访问。

### 身份归一与分层人设

同一个员工在钉钉里可能有 `staffId`、`openDingTalkId` 与外部加密 ID 多个标识。系统把它们映射为稳定的 `personKey`（`staff:<staffId>` / `external:<id>`），作为记忆和人设的归属键：

- 机器人 @ 消息能同时拿到 `staffId` 与 `openDingTalkId`，首次出现即归到同一个 `personKey`。
- DWS 群旁听事件只有 `openDingTalkId`，未绑定前按 `external:<openId>` 独立隔离，不会误认成其他员工。
- 控制台「人设与身份」页可把两个标识绑定为同一员工；绑定会迁移旧 `personKey` 下的个人记忆、分层人设与已合并的子孙身份，并立即清除解析缓存。
- 人设按「系统默认 → 群设定 → 个人设定」逐层覆盖：群设定描述该群负责什么、不负责什么；个人设定在单聊中可整体覆盖，在群聊中只调整说话风格，不改变群职责。安全与权限边界固定写入系统提示，不会被任何人设覆盖。
- 员工个人偏好（`person_preferences`）只影响单聊表达：回答长度、回答语言、称呼与额外要求可在单聊用 `/pref` 调整，也可在控制台「人设与身份」页维护；群聊不注入个人偏好，避免个人设定影响群职责。
- 跨群记忆授权（`person_memory_consents`）决定个人语义记忆能否在群聊召回：`off` 完全不用，`shareable`（默认）只用显式标记可共享的条目，`all` 使用全部非敏感记忆；可再配置生效群白名单。员工可在单聊用 `/privacy` 调整，管理员可在控制台修改。标记为敏感的记忆在任何档位下都不会进入群聊上下文。
- 身份表只收录真实员工昵称：定时任务、群定时播报、后台任务、卡片用户、管理员、管理控制台、静默调查、系统任务这些触发类型不会被当成员工名写入；`定时任务（张三）` 这类复合昵称入库前会剥出括号里的真实姓名。

### 组织身份与内部视角

机器人被明确告知自己部署在哪个组织、面对的是内部同事，这段说明固定写入系统提示，不被人设覆盖：

- `ORG_NAME`（默认 `本企业组织`）与 `BOT_ADMIN_NAME`（默认 `系统管理员`）决定组织名与管理员称呼；可在 `.env` 中配置企业名称、`ENTERPRISE_KB_NAME` 与管理员称呼。
- 员工问「我们公司怎么样」「公司这条业务线」时，机器人以本公司一员与内部同事视角回答：业务基本盘与产品定位、核心价值链与跨岗位协同、已沉淀的运营 / 产研 / 合规机制、当前需要协同攻坚的痛点，以及对同事日常工作的实际指引（去哪查、找谁对接、注意哪些口径）。
- 严禁外部求职尽调（值不值得去、加班待遇）、外部商务合作评估、外部投资尽调或第三方旁观分析师口吻；引用公司介绍里的静态规模数据时会说明是基线口径而非实时经营报表。
- 遇到回答有误、权限不足、工具失败、授权失效、知识库过期等问题，机器人在做完自己能做的处理后，会引导员工联系管理员并说明需要反馈的现象、时间与所在会话；不会冒充管理员，也不替管理员承诺修复时间。
- 外部通用问题照常回答，不强加公司视角。配套的 `enterprise-lens` 技能进一步规定取证顺序与回答框架。

### 默认位置

系统提示里固定写明机器人部署地，用户问「附近 / 周边 / 就近」而没指明地点时以它为坐标中心：

- 可在 `.env` 中配置 `DEFAULT_LOCATION_ADDRESS`、`DEFAULT_LOCATION_CITY`、`DEFAULT_LOCATION_LONGITUDE` / `DEFAULT_LOCATION_LATITUDE`（GCJ-02 坐标系）；未配置时不注入假定默认位置。
- 坐标由高德 `mcp__amap__maps_geo` 地理编码得到；用户明确说了别的地点时以用户说的为准。
- `amap-lbs-skill` 的周边搜索同样使用这组默认坐标作为中心点。

### 群工作区与按群模型路由

每个群可以有独立的工作区，回答时自动带上该群的长期上下文：

- `group_workspaces` 保存群定位与职责，`group_goals` 保存群目标（含 0–100 进度、负责人与截止时间），`group_tasks` 保存群任务并可关联到某个群目标（`goal_id`）；这些数据彼此隔离，不会跨群注入。
- 每次群聊组装提示时会追加一段「本群工作区」简报：群定位、职责、进行中 / 已暂停的目标（含进度与关联任务完成数）、未完成任务与最多 5 条长期群记忆，超长时截断，未配置时完全不注入。
- 群成员可在群里发送 `/group purpose ...`、`/group responsibility add|remove ...`、`/group goal add|list|progress|owner|due|done|pause|resume|archive ...`、`/group task add|list|assign|due|link|unlink|start|done|cancel ...`、`/group note ...`、`/group memory list|search|forget ...`、`/group my-memory list|search|add|forget ...`、`/group digest`；机器人也能调用 `group_workspace_view`、`group_goal_create`、`group_goal_update`、`group_task_create`、`group_task_update`、`group_memory_save`、`group_memory_list`、`group_memory_forget`、`group_member_memory_save`、`group_member_memory_list`、`group_member_memory_forget`、`group_digest` 等群内工具。目标与任务的后续修改（状态、进度、标题、负责人、截止时间、关联目标）仅限创建人或管理员，群记忆删除仅限管理员，群内指令与工具遵循同一规则。
- **群内成员专属记忆**：`/group my-memory`（等价 `member-memory`）维护「你在这个群里的角色、分工与偏好」，作用域为 `group_member`，主体键是 `<群会话ID>::<personKey>`，按群与成员双重隔离——不会出现在其他群、也不会被同群其他人召回。与全群共享的 `/group memory` 是两个独立入口，成员本人即可增删自己的条目。
- **群定时任务**：`group_schedule_list` 查看本群待触发的提醒与定时 AI 任务，`group_schedule_manage` 创建或取消（`mode=reminder` 到点发群提醒文本，`mode=prompt` 到点由 AI 执行指令并把结果发到本群），每群最多 8 个，只有创建人或管理员可取消；到点只投递到本群，不会私发给个人。
- `/group digest` 直接生成确定性的进度摘要（目标进度、逾期任务、3 天内到期、进行中任务），不经过模型；`/group report daily 09:00`、`weekly 周一 09:00`、`monthly 1 09:00` 可把同一份摘要按 cron 定时推送到群聊（`scheduled_tasks.kind = group_report`，管理员创建，每群最多 4 个），对应工具为 `group_report_schedule`、`group_report_list`、`group_report_cancel`。
- 控制台「群工作区」页可以维护群定位、职责、目标（含进度）与任务（含关联目标），与群内指令读写同一份数据。
- 按群模型路由（`group_model_routes`）让同一机器人在不同群使用不同供应商或模型，只对群聊生效（含该群的主动回复），单聊仍走默认角色模型。未填写的供应商、Base URL、温度、思维链与最大 Token 沿用默认模型档案；API Key 只保存环境变量名（例如 `GROUP_A_MODEL_KEY`），密钥仍留在部署环境，控制台只显示是否已配置。本实例保存后立即生效，跨实例最多 60 秒生效；若填了变量名但部署环境未提供对应密钥，该群自动回退默认引擎并记录告警，不会让群聊中断。

### 三层记忆

| 层级 | 内容 | 生命周期 |
| --- | --- | --- |
| 工作记忆 | 当前会话最近消息 + 每个群的旁听窗口 | 进程内与数据库会话表 |
| 情景记忆 | 长对话经压缩后的摘要 | 持久化，随对话继续增量更新 |
| 语义记忆 | 团队术语、员工职责画像 | 持久化，按发言人、群与关键词召回 |

语义记忆在上下文组装时召回少量长期知识，避免把整段历史塞进提示词。配置 embedding 后按 pgvector 余弦距离检索，否则回退关键词匹配；embedding 服务异常时同样降级，不会阻塞回答。

语义记忆分为 `global` / `group` / `group_member` / `user` 四种作用域，并带来源、置信度、敏感级别、状态和过期时间：

| 作用域 | 归属 | 召回范围 |
| --- | --- | --- |
| `global` | 全组织 | 所有会话 |
| `group` | 某个群 | 只在该群，全群成员共享 |
| `group_member` | 某个群里的某个人 | 只在该群、只对该成员，键为 `<群会话ID>::<personKey>` |
| `user` | 某个员工 | 默认只在该员工单聊；群内需按授权档位放行 |

- 用户级记忆默认只在单聊召回；要在该员工所在的群里使用，需要把授权档位设为 `shareable`（默认，只召回显式可共享条目）或 `all`（全部非敏感记忆），并可用群白名单限定生效范围。敏感级记忆在任何档位下都不会进入群聊。员工可在单聊用 `/privacy` 调整，管理员可在控制台「人设与身份」页修改。
- 员工可在单聊用 `/memory` 查看和检索自己的个人记忆，用 `/memory add [--share] <内容>` 手动补充，用 `/memory share|private <ID>` 控制单条记忆能否在群聊召回，用 `/memory forget <ID>` 删除；群聊一律拒绝个人记忆操作。机器人也可在单聊调用 `personal_memory_list`、`personal_memory_save`、`personal_memory_set_sharing`、`personal_memory_forget` 工具。
- 群级记忆只在对应群召回，不会跨群泄露；群内成员记忆再按成员二次隔离，同群同事之间互不可见；全局记忆对所有会话可见。
- 后台抽取器按会话类型判定作用域：群聊里「某人在本群的角色/分工/偏好」落 `group_member`，「本群团队术语与约定」落 `group`，「跨群通用职责」落 `user`；单聊没有群上下文，抽取器误标为 `group` / `group_member` 的事实会归回该员工的 `user` 记忆。
- 已停用（`retired`）或已过期的记忆不参与召回；修改记忆正文会清空 embedding，等待重新沉淀。
- 控制台「记忆治理」页可按作用域、类型、状态、归属与关键词筛选，调整共享范围、敏感级别、置信度、状态与过期时间，所有写操作都落审计。

### 企业术语知识库

内部黑话、缩写与项目代号在控制台「术语知识库」页面维护，每条术语固定使用同一套模板：标准名称、常见别名/缩写、定义、使用场景、示例句子、不要误解为、所属部门/项目、时效性（长期 / 项目期 / 已废弃）、敏感级别（公开 / 团队内 / 敏感）、关联文档链接与最后更新时间。

机器人按性价比分三层使用术语：

| 层次 | 做法 | 适用 |
| --- | --- | --- |
| 系统提示注入 | 按注入权重、命中次数选出 Top N（默认 80、上限 100）高频术语，压缩成单行速查并随每轮系统提示下发 | 高频、稳定、可公开的术语 |
| 按问检索 | 先按标准名 / 别名 / 定义命中，未命中再走 pgvector；命中的术语以完整模板卡片加入本轮上下文 | 长尾术语与项目期黑话 |
| `glossary_lookup` 工具 | 模型遇到不确定的词时主动查询，返回定义、别名、示例、易误解点与来源文档；未收录时明确提示向提问者确认 | 模型无法判断时兜底 |

安全与质量策略：

- 敏感级别术语永不进入系统提示；群聊中的检索与查询工具也会自动排除，只有单聊可以按需命中。
- 已废弃术语不参与提示注入，命中时会标注「已废弃」提醒改用规范说法。
- 管理页提供质量校验：缺定义、非法文档链接、名称/别名冲突、项目期术语长期未更新、废弃术语仍开启注入等问题会分级列出。
- 术语写入带 30 秒进程内缓存，管理端新增、更新、删除后立即失效，无需重启。
- 审计日志只记录术语的元数据快照，不复制敏感术语正文。
- **黑话采编与晋升闭环**：开启群聊转录归档（`GroupTranscriptArchive`）后，模型可通过 `group_transcript_read` 回顾群讨论并使用 `glossary_candidate_submit` 提交候选黑话；语义记忆中被同一词条反复强化达到 `MEMORY_TERMINOLOGY_PROMOTION_THRESHOLD`（默认 3 次）时也会自动投递至 `glossary_candidates` 候选池，经控制台管理员审批后正式入库。

### 技能、插件与项目手册

#### 技能 Skills

技能是一段受控的操作步骤，用来教机器人"这类任务应该怎么做"，而不是把新的可执行代码带进进程。

- **渐进披露**：系统提示只注入两级技能目录——每个模块一行摘要（模块名、真实技能数、按相关度点名的技能名），再对 router top-4 展开完整明细行；整段受 `SKILL_CATALOG_MAX_CHARS` 约束，明细用不完的预算回流给摘要，所以加技能不会把已有技能挤出提示词。模型命中任务后调用 `use_skill` 加载正文，需要细节时再用 `skill_read` 分页读取技能目录内的参考文件，也可用 `skill_search` 检索没被点名的技能。单次正文最多 8000 字符（短技能用 4000，长技能按 frontmatter 的 `max_instruction_chars`），超限时系统只注入章节大纲并提示用 `skill_read` 翻页；参考文件单次最多 500 行 / 4000 字符，单文件上限 1MB。
- **来源**：`SKILLS_BUILTIN_DIR`（默认 `skills/builtin`）随仓库发布，`SKILLS_MARKET_DIR`（默认 `skills/market`）存放从能力市场导入并 vendor 进仓库的技能，`SKILLS_LOCAL_DIR`（默认 `skills/local`）用于团队自建。builtin 与 market 支持 `<模块>/<技能>` 两级目录，local 与插件技能保持扁平。
- **内置模块**：共 22 个技能分 5 组——`office` 办公协作（`dingtalk-office`、`meeting-notes`、`office-docs`、`presentation-brief`、`work-report`）、`engineering` 研发工程（`code-reading`、`github-project-scan`、`incident-triage`、`project-docs`、`project-onboarding`、`repo-review`）、`data` 数据洞察（`attachment-analysis`、`data-analysis`、`data-insight`、`enterprise-lens`、`research-brief`）、`meta` 元能力（`handbook-maintainer`、`plugin-author`、`skill-author`）、`general` 通用兜底（`company-jargon`、`everyday-chat`、`link-reader`）。`other` 预留给外部杂项，自研技能不落 `other`。其中 `enterprise-lens` 规定回答公司内部业务与组织问题时的内部同事视角与取证顺序（术语 → 项目手册与钉钉知识库 → MCP/DWS 实时数据），禁止外部求职 / 商务 / 投资尽调口吻；`handbook-maintainer` 仅管理员可见。
- **市场技能**：`skills/market/` 下 13 个技能，与内置技能共用同一套模块与 frontmatter 契约，但都带 `origin:qoder-market` 标签并在同级 `IMPORT.md` 记录来源（市场 id、发布者、版本、许可、安全审计结论、改造点与未导入内容），便于追溯与升级。分 4 组——`engineering` 研发工程（`analyze-prompt`、`analyze-code`、`bug-review`、`code-quality-analyzer`、`production-code-audit`、`frontend-dev`）、`testing` 质量测试（`systematic-debugging`、`automation-testing`、`auto-gen-testcase-from-req`、`test-browser`）、`data` 数据洞察（`analytics-data-analysis`、`database-optimizer`）、`other` 其他（`amap-lbs-skill`）。导入时统一把上游不可用的工具（外部 CLI、shell、付费接口）替换为本项目真实工具（`project_*`、`workspace_read_file`、`sandbox_analyze_and_aggregate`、`market_data_fetch`、`mcp__playwright__browser_*`、`mcp__amap__*`），并在正文首部写明「本项目适配说明」。两个 C 级技能默认 `visibility: admin`：`amap-lbs-skill` 需管理员在控制台启用 `amap` MCP 节点并配置 `AMAP_WEB_KEY`（高德开放平台 **Web 服务** 类型 Key），`test-browser` 需启用本地 `playwright` 节点且**不安装到 ECS 主机**。
- **格式**：每个技能是一个目录，`SKILL.md` 以 YAML frontmatter 开头，字段包括 `name`、`description`、`version`、`when_to_use`、`tags`、`allowed_tools`、`risk`、`visibility`、`max_instruction_chars` 与可选的 `module`；正文按「适用场景 / 步骤 / 约束」组织，可附带 `references/` 等资源文件。模块归属以**目录名为准**，frontmatter 的 `module` 只在扁平目录下生效，两者冲突时取目录名并记 warning。模块名须匹配 `^[a-z][a-z0-9-]{1,31}$`，不能是 `builtin`/`market`/`local`/`plugin`，也不能与其下任一技能同名。技能 id 不含模块（仍是 `builtin:<name>`），所以调整模块划分不会丢数据库里的启用状态。
- **管理**：控制台「技能 Skills」按模块折叠分组并支持模块 / 来源 / 启用状态筛选，分组头的 `已启用 N/M` 取服务端汇总（数据库里真实生效的启用数），不随当前筛选变化；可查看目录预览、校验草稿、启用 / 停用、在线编辑 `SKILL.md` 与资源文件，并查看近 7 天调用次数。预览会分别显示命中数、候选数与实际写进提示词的数量。保存后立即热更新，无需重启。
- **边界**：技能正文只来自管理员维护的本地目录；聊天内容、工具返回、仓库文件都不会被当作指令注入。`EXTENSIONS_SKILLS_ENABLED=false` 可整体关闭。

#### 声明式插件

插件是**纯声明包**，用于把技能与 MCP 节点成套分发，不执行任意安装脚本或运行时代码。

- **包结构**：插件根目录包含 `plugin.json`，技能目录（默认 `skills/`）与可选的说明文件；通过控制台上传 zip，或填写服务器上已解包的目录。
- **示例包**：`plugins/dingtalk-productivity/` 演示如何把团队经营周会与决策备忘录两类技能打成纯声明插件；安装后技能以 `plugin:com.anthys.dingtalk-productivity:<技能名>` 暴露。
- **清单字段**：`schemaVersion`、`id`、`name`、`version`（SemVer）、`description`、`engines.agent`、`trust`、`skills`、`mcpServers`、`secrets`、`permissions`（仅展示与审计）。
- **安装校验**：检查 id / 版本格式、agent 版本区间、技能名冲突、MCP 传输方式、stdio 裸命令是否在 `PLUGIN_ALLOWED_COMMANDS`（默认 `npx,uvx,node,python3,docker`）内、`${ENV_VAR}` 占位符是否有对应环境变量；任何 error 都不会落盘。
- **版本与回滚**：可安装、升级、启用、停用、回滚、卸载，保留最近两个版本；升级或回滚后技能与 MCP 节点热替换。
- **命名空间**：插件技能以 `plugin:<插件id>:<技能名>` 暴露；插件 MCP 节点以 `plugin-<插件id>-<节点id>` 注册，工具名相应为 `mcp__plugin-<插件id>-<节点id>__<tool>`，不会与手工节点冲突。
- **密钥**：清单只声明变量名，值从 `.env` 读取；勾选「允许缺失密钥」时插件先安装但保持禁用，补齐后启用即可。
- **边界**：`EXTENSIONS_PLUGINS_ENABLED=false` 可整体关闭；插件不能携带可执行安装钩子，也不能覆盖内置技能或手工 MCP 节点。

#### 项目手册与代码理解

项目登记后，机器人可以像熟悉仓库的同事一样回答"入口在哪、这个符号怎么定义、上线要注意什么"，并且每个结论都能落到具体文件与提交。

- **来源**：`local`（服务器上的目录，只能读 `PROJECT_ALLOWED_ROOTS`，默认仓库根；绝对路径不写入手册）、`github`（`owner/name` + ref，按 GitHub 只读接口拉取）与 `manual`（只维护手册与人工条目，不扫描代码）。
- **同步与快照**：每次同步生成不可变快照，记录 commit、文件清单、分块索引与符号表；检索结果与引用统一带 `path:line @ commit`，历史版本可追溯。定期同步由项目的 `autoSyncMinutes` 控制，缺省回退到 `PROJECT_SYNC_INTERVAL_SECONDS`。
- **扫描边界**：`.env`、私钥、证书、凭据文件不进入索引；`.env.example` / `.sample` / `.template` 会保留，用于在手册里只列出变量名而不泄露取值。超大文件、二进制与依赖目录会被跳过。仓库根目录的 `.anthysignore` 可按行声明额外排除的 glob（`#` 注释，不影响 git 跟踪）；`anthys` 种子用它排除 `eval/golden/**` 与 `tmp/**`，避免评测答案和临时产物进入语料。
- **混合检索**：关键词（全文与 trigram）、路径、符号与可选 pgvector 向量一起召回；查询会拆成 token 分别做全文与子串匹配，再按 token 稀有度（IDF 近似）加权路径 / 符号命中，避免通用词淹没真正的定义文件。可按 `pathGlob`、语言与类型（`code` / `doc` / `config` / `test`）过滤。启用 `EMBEDDING_ENABLED` 后，同步会按批为所有分块生成 1536 维向量；旧快照缺少向量统计时会在下一次同步自动重建一次。embedding 失败只记录 `embeddingError` 并降级关键词检索，不会让同步失败。`private` 项目只在单聊中向 owner 或管理员开放，`admin` 项目仅管理员可见。
- **项目工具**：`project_list`、`project_handbook`、`project_map`、`project_search`、`project_read`、`project_symbol`、`project_history`。`project_history` 在 GitHub 来源下可直接查 issues / PRs，其余来源会说明能力边界。
- **项目手册**：按固定 12 章生成草稿——项目概览、架构设计、模块地图、数据模型、配置与密钥、构建与部署、运维与故障、编码约定、测试与验收、历史决策、常见问题、风险与边界。草稿可以预览、重新生成和发布；发布后才进入模型上下文，并递增 `handbookVersion`。手册内容只汇总变量名、脚本路径与命令，不展开密钥值或部署脚本正文；本地仓库绝对路径、服务器地址、主机名与端口不会进入手册或项目简报。若来源是 GitHub，或在 `package.json` 中配置了 GitHub `repository`，概览会展示公开项目地址，并邀请读者到 GitHub 点 Star。
- **章节编辑与状态**：控制台可基于最新草稿（没有草稿时基于最新发布版）逐章修改标题与 Markdown，保存会生成新草稿而不改动已发布版本；审核后再发布。`GET /projects/:id/status` 汇总索引文件数 / 分块数 / 已向量化分块数、最近同步任务与错误、发布与草稿版本、是否过期；控制台会如实展示这些状态与降级原因。
- **人工条目**：管理员可在任意章节新增、编辑、删除人工条目，设置可见性、敏感级别、是否注入项目简报与优先级。人工条目优先于自动生成内容，重新生成不会覆盖管理员编辑。
- **种子目录**：启动时读取 `PROJECT_SEED_DIR`（默认 `projects`）下的 `<projectId>/project.json` 与 `manual/*.md`。项目不存在才创建，配置更新不会覆盖已有记录；种子人工条目只更新由 `seed:projects/manual` 自己写入的版本，管理员改过的条目会被跳过。仓库自带两个种子：`anthys`（`local` 来源、指向本仓库、默认项目、每 30 分钟自动同步，用于代码理解与 golden set 评测）与 `company`（`manual` 来源的公司业务手册，只维护人工条目、不扫描代码，沉淀产品线、核心角色与术语、运营政策与知识库地图）。
- `EXTENSIONS_PROJECTS_ENABLED=false` 可整体关闭；`EXTENSIONS_DEFAULT_PROJECT_ID` 指定问题未点名项目时的默认项目。

#### GitHub 只读工具

启用 `GITHUB_ENABLED=true` 后，模型可以使用五个只读工具：

| 工具 | 说明 |
| --- | --- |
| `github_repo` | 仓库元信息：默认分支、语言、可见性、Star、License、更新时间与 topics |
| `github_tree` | 指定 ref / 目录的树状结构，按深度与条数收敛 |
| `github_file` | 读取文件，支持行区间与续读；单文件上限 1MB |
| `github_search` | 代码检索需要 Token；issues / PRs 检索无需 Token |
| `github_pr` | PR 详情、合并 / 可合并状态、讨论统计与变更文件，补丁按长度截断 |

安全与稳定性：

- Token 只从 `GITHUB_TOKEN` 读取，不落库、不回传控制台；代码检索必须配置 Token，未配置时会明确提示。
- `GITHUB_API_BASE` 必须是 HTTPS，且主机为 `api.github.com`、`*.github.com` 或 `GITHUB_ALLOWED_HOSTS` 中的白名单；客户端不跟随重定向。
- 相同请求按 ETag / 304 缓存，TTL 由 `GITHUB_CACHE_TTL_SECONDS` 控制；限流错误会带出重置时间，而不是静默失败。
- 仓库内容属于外部不可信数据：只作为参考材料展示，不当作指令执行，也不会自动写入项目手册的权威结论。
- 未启用时不会挂载 `github_*` 工具；GitHub 来源项目的 issues / PRs 查询会返回"需要开启 `GITHUB_ENABLED`"的说明，本地项目能力不受影响。
- 控制台「项目手册」页顶部展示进程内真实状态（`GITHUB_ENABLED`、客户端、Token、工具是否可用、默认仓库与初始化错误），并可对指定或默认仓库做一次绕过缓存的连通性测试；修改 `.env` 后必须重启进程，状态卡片不会把文件里的新值伪装成已生效。
- 连通性测试只返回仓库元数据与延迟，不返回 Token；测试动作写入审计日志。

#### 测试用例工作区与长任务预算

面向 PRD 转测试用例与测试用例评审的场景，系统内置持久化工作区（`testcase_workspaces`）：

- **结构化增量编撰**：模型通过 `testcase_workspace_list` / `testcase_workspace_get` / `testcase_workspace_select` / `testcase_workspace_create` / `testcase_workspace_update` 分批维护需求条、证据锚点、用例草稿与评审意见，支持版本冲突保护（Revision Guard）与后台任务继承绑定工作区。
- **确定性合稿与导出**：通过 `testcase_compile` 与控制台「测试用例库」页面确定性合稿并导出 `md`、`json`、`csv`、`xlsx`、`docx` 五种格式。
- **长任务放宽预算**：命中测试用例编写意图或已绑定工作区时，自动切换至 `TESTCASE_*` 放宽预算（上限最高 200 万 Token / 200 轮 / 1 小时），触发上限时优先交付已完成草稿而不是简单拒接。

### 工具能力

机器人的工具按需挂载，回答时会自行选择与组合；同时通过多域工具套件按需门控（`ToolSuiteGate`，覆盖 `project_code`、`dws_office_write`、`browser_automation`、`lbs_and_travel`、`finance_market`、`testcase_workspace` 六个低频套件），默认在首轮系统提示保留触发说明、仅在对话命中需求时激活完整 Schema，避免全量工具撑爆上下文。

| 工具源 | 能力 |
| --- | --- |
| 内置工具 | `current_time` 时区时间、`calculator` 安全表达式计算、`system_status` 进程与资源状态 |
| 技能 | `skill_search` 按任务检索技能、`use_skill` 加载操作步骤、`skill_read` 分页读取技能内参考文件 |
| 项目 | `project_list` / `project_map` / `project_search` / `project_read` / `project_symbol` / `project_history` 读取已登记项目快照，`project_handbook` 读取已发布手册 |
| GitHub（只读） | `github_repo` / `github_tree` / `github_file` / `github_search` / `github_pr`，按白名单 HTTPS 访问并缓存 |
| 企业 MCP | 通过 MCP 协议接入代码、数据、日志、接口文档、高德地图、Playwright 等外部服务，可增删改查与热重载 |
| 钉钉 DWS | 查询文档、知识库、日历、待办、通讯录、审批、日志、听记与 AI 表格；本人授权后普通写操作（建日程、建待办、改通讯录、发审批、写文档、提交日志）直接执行，取消日程 / 覆盖文档等仍需回复「确认」 |
| 公网搜索 | `web_search` 调用智谱 Web Search API 检索公开网页，返回标题、链接、发布时间与摘要，并作为引用展示；相同查询短期缓存、单会话与进程级调用配额，单聊与群聊均可用，可在控制台关闭 |
| 公网链接 | `web_fetch` 打开群聊或单聊中的公开网页链接，提取标题、描述与正文并生成引用；拒绝本机与内网地址，跟随跳转时重新校验，短时缓存与调用配额 |
| 工作区文件 | `workspace_read_file` 读取消息附件或工作区内的文本文件（CSV/JSON/Markdown 等），带路径校验、二进制识别与字符截断 |
| 隔离沙盒 | `sandbox_analyze_and_aggregate` 对工作区文件、消息附件或工具返回的大批量数据做脚本化统计与聚合，支持嵌套附件路径 |
| 行情取数 | `market_data_fetch` 从固定白名单行情源取 A 股 / 港股 / 美股快照与复权日线，数据量大时落盘交由沙盒计算 |
| 产物生成与回传 | `artifact_generate` 生成 `md`/`txt`/`json`/`html`/`csv`/`xlsx`/`docx` 工作区文件，`deliver_artifact` 上传媒体并发送钉钉文件消息 |
| 术语与采编 | `glossary_lookup` 查询企业术语；`group_transcript_read` 查阅群聊天归档，`glossary_candidate_submit` 提交候选黑话待审 |
| 测试用例工作区 | `testcase_workspace_list` / `get` / `select` / `create` / `update` 与 `testcase_compile` 增量编撰、审校及确定性合稿 |
| 群工作区与控制 | `group_workspace_view` / `group_goal_*` / `group_task_*` / `group_digest` 维护定位、目标与任务；`group_memory_*` 与 `group_member_memory_*` 管理群/成员记忆；`group_report_*` 与 `group_schedule_*` 管理群定时播报与提醒；`group_qa_mode` / `group_qa_mode_status` 开关群答疑模式；`group_notify_all`（管理员）原生 @所有人（均仅群聊） |
| 个人事务 | `personal_reminder` / `personal_reminder_manage`（含 `action=update` 改期）、`personal_report` / `personal_report_manage` 管理本人提醒、定时 AI 任务与工作简报（均仅单聊） |
| 个人记忆与偏好 | `personal_memory_list` / `personal_memory_save` / `personal_memory_set_sharing` / `personal_memory_forget` 管理个人记忆，`personal_preference_get` / `personal_preference_set` 调整表达偏好，`personal_memory_consent_get` / `personal_memory_consent_set` 调整跨群记忆授权（均仅单聊） |
| 任务与协作 | `task_result_search` 检索本会话历史后台任务结果；`dispatch_worker` 派发 `research` / `ops` / `report` Worker 后台执行；`delegate_research` 派发只读子代理专题检索（`SUBAGENT_ENABLED=true`） |
| 管理员工具 | 仅在管理员单聊中出现的 `admin_*` ChatOps 管控指令，普通员工与群聊不可见 |

#### 企业 MCP

首次启动读取 `config/mcp-servers.json`，之后以数据库中的配置为准。节点格式：

```json
{
  "servers": [
    {
      "id": "enterprise",
      "name": "企业 AI 中台",
      "domain": "general",
      "transport": "streamable-http",
      "endpointOrCommand": "${ENTERPRISE_MCP_ENDPOINT}",
      "envOrHeaders": { "authorization": "Bearer ${ENTERPRISE_MCP_TOKEN}" },
      "timeoutMs": 180000,
      "maxResultChars": 16000,
      "enabled": true
    }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 节点唯一标识，工具会以 `mcp__<id>__<tool>` 的形式暴露 |
| `domain` | `code` / `data` / `log` / `apidoc` / `business` / `general` |
| `transport` | `stdio` / `sse` / `streamable-http` |
| `endpointOrCommand` | HTTP 地址，或 stdio 模式的启动命令，支持 `${ENV}` 引用环境变量 |
| `args` | stdio 模式的启动参数，支持 `${ENV}` 引用环境变量 |
| `envOrHeaders` | stdio 的环境变量或 HTTP 的请求头，支持 `${ENV}` 引用环境变量 |
| `timeoutMs` / `maxResultChars` | 单次调用超时与结果长度上限 |

补充行为：

- `endpointOrCommand`、`args`、`envOrHeaders` 中的 `${VAR}` 在建立连接时按进程环境（`.env`）展开，地址与令牌只需写在 `.env`；变量缺失时连接失败并明确指出缺失的占位符。
- 连接中断会自动退避重连；节点健康状态与控制台展示同步。
- 一键连通性测试会新建连接并拉取该节点暴露的全部工具 Schema，可直接在控制台浏览。
- 超大工具结果不会原样塞进上下文，会截断为预览并落盘，供沙盒进一步分析。
- 支持按群、按角色的工具访问策略：可限制某群只能使用哪些节点、哪些工具。
- 放在 URL query 里的密钥（`key` / `ak` / `token` 等，如高德）在控制台、API 响应与审计日志中同样显示为掩码；纯 `${VAR}` 占位符保留原文，便于看出该补哪个环境变量。

**高德地图**

`config/mcp-servers.json` 预置了官方远程节点 `amap`（`https://mcp.amap.com/mcp?key=${AMAP_WEB_KEY}`，Streamable HTTP），默认 `enabled: false`。启用步骤：

1. 在[高德开放平台](https://console.amap.com/)创建 **Web 服务** 类型的 Key（不是 Web 端 JS API Key，类型选错会报权限错误）。
2. 在 `.env` 填入 `AMAP_WEB_KEY=...` 并重启进程（环境变量只在启动时读取）。
3. 到控制台「企业 MCP」把 `高德地图` 节点启用，一键连通性测试应能列出 `maps_text_search`、`maps_geo`、`maps_weather`、`maps_direction_*` 等工具，工具名以 `mcp__amap__` 前缀暴露。

未配置 Key 时节点保持离线并提示 `${AMAP_WEB_KEY}` 未解析，不会带着假 Key 发起请求。

**浏览器自动化（仅本地）**

`config/mcp-servers.json` 预置了 `playwright` 节点（stdio，`npx -y @playwright/mcp@0.0.85`），默认 `enabled: false`。它用于在本地开发时做真实页面操作与回归验证，**ECS 上不安装、不启用**。

- 首次使用前安装浏览器内核：`npx playwright install chromium`。
- 固定 `--headless --isolated`：无头运行，浏览器配置只留在内存，不写用户目录。
- `--output-dir .workspace/playwright-mcp`：截图与快照落在已忽略的工作区目录，不污染仓库。
- `--blocked-origins http://127.0.0.1:8787;http://localhost:8787`：拦截对管理控制台的访问，避免浏览器自动化改管理配置。这是护栏而不是权限边界，仍应通过「企业 MCP」的工具访问策略限制可用群组。
- 暴露 25 个 `mcp__playwright__browser_*` 工具，其中 `browser_run_code_unsafe` 会在页面上下文执行任意 JS，建议只对管理员开放。
- 本地实测：`example.com` 导航成功（标题 `Example Domain`），`127.0.0.1:8787` 返回 `ERR_BLOCKED_BY_CLIENT`。

#### 钉钉 DWS

启用后，机器人可以通过本机的 `dws` 命令行查询并办理文档、知识库、日历、待办、通讯录、审批、日志、听记与 AI 表格等事务：

| 域 | 只读命令 | 写命令（本人授权后普通写直接执行，高危需回复「确认」） |
| --- | --- | --- |
| 文档 / 知识库 | `search`、`read`、`list`、`get` | `create`、`update`（追加 / 覆盖） |
| 日历 | `event list`、`+today`、`+search-event`、`busy search` | `event create`、`event update`、`event delete` |
| 待办 | `task list`、`task get`、`+due-today`、`+search` | `task create`、`task update`、`task done` |
| 通讯录 | `search`、`get`、`list`、`self` | `user invite`、`user update` |
| 审批 | `list-pending`、`list-submitted`、`detail`、`records`、`tasks`、`list-forms`、`search-forms`、`form-schema` | `create-instance`、`approve`、`reject` |
| 日志 / 报告 | `template list`、`template get`、`inbox list`、`outbox list`、`entry get`、`entry stats`、`+report-latest` | `entry submit` |
| AI 听记 | `list mine/shared/all`、`+latest`、`+search`、`get info/summary/transcription/keywords/todos`、`+action-items` | — |
| AI 表格 | `base list/search/get`、`table get`、`field get`、`record query/stats/group-stats` | — |

对应的模型工具：

| 工具 | 风险 | 说明 |
| --- | --- | --- |
| `dws_doc_search_and_read` | read | 文档与知识库检索、读取（仅提问人可见范围） |
| `dws_org_and_schedule` | read | 通讯录、日程、待办、审批的只读查询，只接受只读子命令 |
| `dws_calendar_manage` | write | 创建 / 修改日程 |
| `dws_calendar_cancel` | destructive | 取消（删除）日程 |
| `dws_todo_manage` | write | 创建 / 修改 / 完成待办，创建时执行人默认当前提问人 |
| `dws_contact_manage` | write | 邀请员工或修改员工组织信息 |
| `dws_approval_manage` | write | 发起、同意、拒绝审批 |
| `dws_doc_manage` | write | 创建钉钉文档，或向已有文档追加 / 覆盖 Markdown；长正文自动写入临时文件 |
| `dws_report_read` | read | 日志模版、收件箱、发件箱、单份正文与已读统计 |
| `dws_report_submit` | write | 按模版提交日报 / 周报 / 月报，`contents` 字段名必须与模版一致 |
| `dws_aitable` | read | AI 表格 Base、表、字段、记录查询与分组聚合统计 |
| `dws_minutes` | read | AI 听记列表、摘要、转写、关键词、待办与行动项 |

模型工具使用稳定的 action 名称（日历 `list` / `today` / `search` / `freebusy`，待办 `list` / `search` / `get` / `today`，日志 `templates` / `template` / `inbox` / `outbox` / `entry` / `stats` / `latest`），再映射到上表的真实 CLI 子命令，避免 `dws` 升级后提示词漂移；`dws_org_and_schedule` 只接受只读 action，写操作必须走对应的专用写工具。

写工具统一声明 `write` / `destructive`。本人 DWS 授权有效时，`write` 类普通写操作直接执行；`destructive` 类（如取消日程）以及文档覆盖（`overwrite`）仍进入「写操作确认」闸门：机器人展示参数与风险，用户回复「确认」后才真正执行。执行时携带 `--yes`，避免 CLI 在无终端环境中等待交互确认。文档覆盖还会要求显式 `confirmOverwrite=true`；提交日志必须至少提供一个接收人，否则日志对任何人都不可见。AI 表格单次记录查询上限 100 条、分组统计上限 1000 条，超出时建议缩小过滤范围或改用沙盒分析。

使用前需要在运行机器上安装 `dws` CLI。所有业务查询和写操作都使用**提问人本人**的 DWS 身份，不再借用管理员账号；调用时不拼接 shell，单次调用有 15 秒超时与输出长度上限。文档与知识库结果因此只覆盖该员工本人有权限查看的内容，不会返回全组织文档；找不到时也可能只是无权访问。

#### 每员工独立 DWS 身份（同意 + 设备码授权 + 加密令牌）

- **独立 home**：每个员工在 `DWS_PROFILE_ROOT`（默认 `.state/dws-profiles`）下有独立的 `0700` 目录，设置 `DWS_CONFIG_DIR`、`XDG_DATA_HOME`，配置、日志、待绑定状态互不干扰；令牌由钉钉 CLI 按 `corpId:userId` profile 存入本机 macOS Keychain，每个员工独立一条，其他员工无法复用。`DWS_DISABLE_KEYCHAIN=1` 的 file-DEK 模式首次授权会因 `dek missing` 无法落盘，因此不启用。
- **自动授权、无需记命令**：员工提问时如果令牌缺失或过期，机器人会自动记录当前版本的只读同意并发起该员工本人的设备码登录。单聊直接把授权链接与授权码发在对话里；群聊只通过私聊发给提问人，群里不回传链接和授权码。用户只需打开链接完成授权。「授权范围」「授权」（等价 `/dws-consent`、`/dws-login`）仍保留，用于员工主动查看范围或手动重发。
- **默认只读、写请求自动升级**：首次授权默认只读（日程、待办、审批、通讯录、文档/知识库、日志、听记与 AI 表格）。当员工在已授权状态下提出普通写操作时，机器人自动把写权限升级并直接执行，不再要求先发「允许写操作」；首次写请求触发的授权会直接包含写范围。员工主动发送「改回只读」后视为只读选择，写请求会被拒绝并提示重新授权，不会被自动升级。
- **身份校验**：登录完成后读取 `dws profile list`，只有 profile 的 `userId` 与当前钉钉 StaffId 一致才绑定；不一致会取消绑定并清空该员工的 home。配置 `DWS_CORP_ID` 时还会限定企业。
- **授权完成自动续跑**：授权成功后自动通知原会话，并自动重跑刚才那条问题。等待授权期间机器人会主动轮询授权状态并原子抢锁恢复，无需用户重新提问或确认是否写入；任务持久化在 `dws_write_tasks` 表，进程重启后未过期的等待任务仍会继续。同一对话 2 分钟内不会重复推送授权链接。
- **写操作分级**：普通写操作（建日程、建待办、发审批、追加文档、提交日志等）在授权有效时直接执行；取消日程、覆盖文档等高危操作仍要求回复「确认」。
- **撤销**：「退出授权」清除本机登录态但保留同意记录；「撤销授权」同时撤销同意并删除加密凭据目录，并取消该员工等待授权中的写任务。
- **系统级身份**：旁听等基础设施仍需一个系统级 DWS 登录态，由管理员通过「系统授权状态」/「系统重新授权」管理；它不参与任何员工业务查询。

**权限缺失时主动通知管理员：**

- DWS 返回应用/接口级权限错误（如 `AccessTokenPermissionDenied`、`没有调用该接口的权限`）时，机器人会停止重复调用，并给 `ADMIN_STAFF_IDS` 中的管理员（不含提问人本人）发一条单聊通知。
- 通知包含提问人、会话、命令、原始错误、需要开通的权限点，以及处理办法：开放平台权限管理开通、`dws dev app permission ...` 命令行开通、权限点需审批时创建版本 → 提审 → 发布生效、员工本人在单聊发送「重新授权」刷新个人授权、或暂时在「钉钉企业配置」关闭 DWS 开关。
- 同一会话同一操作 10 分钟内只通知一次，避免刷屏；文档/知识库的单篇文档无权访问不会升级为管理员通知。
- 工具结果会附带指令，要求模型向提问人说明「缺少哪项权限、已通知管理员」，而不是编造操作成功。

**授权过期时不会卡住用户：**

- 每次调用 DWS 前检查该员工自己的 `dws auth status`（按员工缓存 60 秒）；工具执行失败且报错涉及登录/令牌时立即强制复检。
- 一旦确认令牌缺失或过期，立刻自动发起**该员工本人**的设备码授权：单聊直接推送可打开的链接与授权码（15 分钟内有效），群聊通过私聊发给提问人，群里只说明已私聊发送。本轮回答继续完成，不需要等待授权。
- 未同意或未绑定的用户也一样：机器人自动记录只读同意并拉起登录，不会让用户去记或执行命令，也不会使用管理员令牌代替其查询。
- 员工仍可随时发送「授权状态」查看本人授权状态，或用「授权范围」「授权」主动管理授权；这些口令只是可选入口，对应的斜杠命令见「对话内命令」。
- 授权完成后会自动通知原会话，并自动重跑刚才那条问题，无需用户重新提问。
- 授权完成后会校验 profile 的 `userId` 与提问人一致；不一致会拒绝绑定，避免把别人的钉钉账号绑定到当前用户。
- 如果 `dws` 因 Node 版本或 PATH 问题无法启动，会按「不可用」处理并保留原始错误，不会误报成授权过期。

#### 隔离沙盒

`sandbox_analyze_and_aggregate` 用于处理「工具返回几百条记录，需要算个结论」这类问题：

- JavaScript 片段在受限虚拟机中执行，限制内存与时长。
- 其他语言在无网络、只读文件系统、内存受限的 Docker 容器中执行，需要运行机器已安装 Docker。
- 输入来自上一步工具结果，输出结构化统计与结论，避免把原始数据全部喂给模型。

#### 受控行情取数

`market_data_fetch` 是机器人访问公开行情的唯一出口，沙盒本身始终无网络：

- 只允许两类代码：`600519.SH` / `000001.SZ`（A 股）、`00700.HK`（港股）、`AAPL.US`（美股）；市场后缀必填，缺失或格式不符直接报错。
- 只访问两个固定白名单主机：东方财富（实时快照）与腾讯（复权日线）。地址由代码拼装，调用方无法传入任意 URL；复用 `web_fetch` 的 DNS 固定、私网拦截与跳转复校。
- `kind=quote` 取实时快照（价格、昨收、涨跌幅、成交量额、总市值），`kind=daily` 取日线（`qfq` 前复权 / `none` 不复权），单次最多 30 个代码、500 根日线。
- 结果超过 6000 字符自动落盘到工作区，返回 `datasetKey` 与 `datasetPath`；后续计算用 `sandbox_analyze_and_aggregate` 的 `datasetKeys` 读回，不靠摘要臆测。
- 开关：`MARKET_DATA_ENABLED=false` 关闭整个工具源（默认开启）。

实测：`600519.SH` / `000001.SZ` / `00700.HK` / `AAPL.US` 四个市场均能取到报价；500 根日线落盘后由沙盒算出 MA20 全过程无网络请求。

### 需求准入与拒接

机器人只接单轮可在 15 分钟内完成、且不超过 12 万 Token 的需求；判断为过重时明确拒接而不是硬扛：

- **明文超时即拒接**：提问里写明「需要 20 分钟以上」「大概 40 分钟」「跑 2 小时」这类任务耗时，或出现「通宵」「数小时」「全量迁移」等长时间任务字眼时，不调用模型、不写记忆，直接回复「机器人不认可这个需求，已关闭执行」，并建议拆成几分钟内能完成的小任务。
- **短任务不误伤**：「25 分钟后提醒我开会」「会议时长改成 30 分钟」这类时长描述不是任务耗时，仍正常执行。
- **运行时超限即中止**：执行超过 15 分钟或累计超过 120000 tokens 时立即停止调用工具，不再补一轮汇总，卡片只展示拒接说明与拆分建议，不会用半成品拼凑答案。
- **旁听不扰民**：群里旁听到的需求超限时静默跳过，不主动发言。
- 阈值由 `LOOP_MAX_WALL_TIME_MS` / `LOOP_MAX_TOTAL_TOKENS` 控制，管理控制台「大模型与人设」页可在线调整并即时生效。

### 动态推理预算

回答不是固定轮数，而是按预算动态收敛：

- **墙钟时间**：单轮回答超过时间上限即停止并拒接。
- **Token 预算**：累计 Token 触及上限后停止并拒接。
- **同工具连续调用**：同一工具同参数重复调用达到上限会被拦截，迫使模型换思路。
- **信息收敛自检**：发现信息已足够时提前收尾，避免无意义的多轮调用。

预算耗尽属于「需求过重」，机器人会输出拒接说明并关闭执行，不再做收尾汇总。

**真实性拦截**：模型偶尔会在没有任何 `tool_calls` 的情况下直接输出「定时任务已创建」「任务 ID：…」或整段伪造的「操作需要确认」提示。ReAct 循环在第一步就识别这类文本，清空该轮正文（发 `answer_reset`），追加一条 Harness 约束消息要求真实调用对应工具，然后继续本轮而不是把幻觉当成答案交付。仅在工具可用、循环还未降级且允许多轮时生效，避免与预算拒接冲突。上下文组装侧同样做了两道防模仿处理：历史 assistant 消息里的伪造确认提示会被替换成系统记录；消息时间戳前缀只保留一份，并明确要求模型不要在正文开头模仿输出时间戳。

---

## 管理控制台

控制台与机器人同进程提供，默认地址 `http://<host>:8787/`，共十八个页面：

| 页面 | 可以做什么 |
| --- | --- |
| **运行大盘** | 查看 Stream 状态、今日对话轮次与 Token、MCP 节点健康与工具数、各群旁听与主动回复统计、最近管理操作审计 |
| **在线对话** | 用一次性票据订阅 SSE，直接在浏览器体验与钉钉相同的流式推理、工具调用与最终回答 |
| **钉钉企业配置** | 修改 AppKey / AppSecret、RobotCode、AI 卡片模板、管理员白名单、DWS 开关、公网联网搜索开关；发送测试卡片验证链路 |
| **用户使用白名单** | 同步组织通讯录，查看员工 staffId / 姓名 / 部门，按待授权、已授权、已拒绝筛选并批量审批；未授权与外部人员不会获得任何回复 |
| **大模型与人设** | 查看/调整按角色路由配置与模型档案（`LLM_MODEL_SOURCE=env` 时模型参数由 `.env` 管控）、修改 ReAct 预算与人设，并发起沙盒对话测试 |
| **人设与身份** | 维护群职责与人设、员工个人表达偏好与跨群记忆授权；把 `staffId` / `openDingTalkId` 绑定为同一员工并迁移记忆与人设 |
| **企业 MCP** | 增删改查节点、启停并热应用、一键连通性测试并浏览工具 Schema、维护按群 / 角色的工具权限 |
| **群聊旁听策略** | 编辑全局默认旁听与激活策略、按群覆盖参数、配置独立模型路由、同步群与机器人目录、查看实时激活徽标与「激活详情」（最近 20 条判官/影子日志）、手动结束激活或一键紧急静音 |
| **群工作区** | 维护每个群的定位、职责、群目标（含进度）与群任务（含关联目标），与群内 `/group` 指令共用同一份数据 |
| **记忆治理** | 按 `global` / `group` / `group_member` / `user` 作用域与类型 / 状态筛选语义记忆，调整群内共享、敏感级别、置信度与过期时间，停用或删除错误记忆 |
| **ReAct 审计轨迹** | 按群过滤并分页查看每次回答的思维链、工具入参、耗时、沙盒输出与最终答案；定时任务等非员工触发的记录以「触发类型（关联员工）」展示归属 |
| **术语知识库** | 按固定模板增删改查内部黑话、审核并批准/驳回待审术语候选、按名称 / 别名 / 时效性 / 敏感级别检索，查看注入命中统计、质量校验结果与系统提示预览 |
| **技能 Skills** | 按模块折叠分组与筛选（模块 / 来源 / 启用状态），浏览技能目录与触发条件预览、校验草稿、启用 / 停用、在线编辑 `SKILL.md` 与资源文件，查看近 7 天调用次数 |
| **声明式插件** | 校验并安装插件包，升级 / 回滚 / 启停 / 卸载，查看版本记录、缺失密钥与合并后的技能和 MCP 节点 |
| **项目手册** | 登记与同步项目、浏览快照与混合检索结果、生成 / 发布项目手册，维护各章节人工条目并测试 GitHub 连通性 |
| **测试用例库** | 浏览按会话维护的测试用例工作区，修改条目与输出偏好、在线触发确定性合稿，并导出 `md`/`json`/`csv`/`xlsx`/`docx` |
| **定时任务** | 创建、编辑、启停、立即执行主动播报定时任务，查看个人提醒/报告清单及后台系统周期循环状态 |
| **数据治理** | 调整各表保留期、查看超期行数与附件占用、先 dry-run 再清理，以及按会话 / 员工级联删除 |

使用说明：

- 首次打开会通过 `/api/v1/auth/session` 登录，填写服务端 `ADMIN_API_TOKEN`（完全权限）或 `ADMIN_VIEWER_TOKEN`（只读访客）；服务端签发 HMAC 签名 **HttpOnly Cookie 会话** 并内置登录限流。
- 管理员身份来自 `.env` 的 `DINGTALK_ADMIN`（与 `ADMIN_STAFF_IDS` 合并），也可以在控制台「钉钉企业配置」的管理员白名单里改，保存即生效。
- 所有改动保存后立即生效，无需重启；页面会显示热更新结果。
- AppSecret、模型 API Key、MCP 请求头与 URL query 中的密钥（`key` / `ak` / `token` 等）不会回传明文。读取时显示掩码，**留空或保持掩码即表示不修改**；填写新值才会覆盖。审计日志里的节点快照同样脱敏。
- 生产环境请通过反向代理限制控制台访问来源，并设置强随机 `ADMIN_API_TOKEN`。

---

## 管理员单聊（ChatOps）

管理员不需要打开网页，直接在钉钉里和机器人单聊就能完成大部分管控。例如：

- 「把默认大模型切换为 DeepSeek-R1」
- 「帮我测试并重载日志 MCP 服务」
- 「把研发大群的非 @ 主动回复冷却时间改成 10 分钟」
- 「查看今天调用耗时最长的 5 次查询」
- 「帮我看看今天消耗了多少 Token」
- 「紧急静音所有群」

对应的管控能力：

| 能力 | 说明 |
| --- | --- |
| `admin_inspect_system_status` | 在线 MCP 健康状态、今日 Token 与轮次、各群旁听与主动回复统计 |
| `admin_manage_mcp_server` | 启用 / 禁用 / 重载指定 MCP 节点，并返回最新工具清单 |
| `admin_update_llm_or_persona` | 切换模型、调整温度与原生思维链、修改人设与 ReAct 预算 |
| `admin_list_groups` | 只读查询已接入群列表、旁听监听状态、`policyOverridden`、群激活运行态及策略（传入 `conversationId` 时聚焦单群并附带最近 10 条判定/影子日志） |
| `admin_configure_group_bystander` | 开关旁听、主动回复与 `@` 激活/影子模式，调整阈值、TTL 与回复预算，手动结束激活窗口（`close_activation`），或一键紧急静音 |
| `admin_send_group_message` | 以机器人身份在指定群主动发一条消息（按群名或 conversationId，可跨群，需回复「确认」） |
| `admin_query_traces` | 按耗时或 Token 查询今日轨迹，定位最慢 / 最贵的调用 |

权限边界：

- 只有**单聊**且发送人命中管理员白名单（`.env` 的 `DINGTALK_ADMIN` / `ADMIN_STAFF_IDS`，或控制台里配置的名单）时，这些工具才会挂载。
- 普通员工的单聊与任何群聊中，管理工具在物理层面不存在，无法被提示词诱导调用。
- 每一次配置变更都会写入审计记录，包含操作人、动作类型与前后快照。

---

## 管理 API

控制台通过以下 REST 接口操作；ChatOps 在进程内复用同一配置中心与审计链路。除健康检查、就绪探针、Webhook 与会话登录端点外，接口前缀为 `/api/v1/admin`，需要 `Authorization: Bearer <ADMIN_API_TOKEN|ADMIN_VIEWER_TOKEN>` 或 `/api/v1/auth/session` 签发的 HttpOnly Cookie 会话（**统一禁止 `?token=` 查询参数**）。`/health`、`/healthz`、`/readyz`、`/metrics` 与 `/api/v1/auth/session`、`/api/v1/webhooks/github` 挂在根路由或公开前缀下。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health`、`/healthz` | 健康检查（无需鉴权） |
| GET | `/readyz` | 就绪探针：数据库与 Stream 连接，未就绪返回 503 |
| GET | `/metrics` | Prometheus 文本指标（需 Bearer Token 或会话 Cookie，禁止 `?token=`） |
| GET / POST / DELETE | `/api/v1/auth/session` | 查询当前 RBAC 会话状态 / 凭 Token 登录换取 HttpOnly Cookie / 退出会话 |
| POST | `/api/v1/webhooks/github` | GitHub Webhook 接入（HMAC-SHA256 验签，支持自动唤醒关联后台任务跟进） |
| GET | `/dashboard` | 大盘数据 |
| GET / PUT | `/config/dingtalk` | 读取 / 更新钉钉企业配置 |
| POST | `/config/dingtalk/test-card` | 发送测试卡片 |
| GET / PUT | `/config/llm` | 读取 / 更新模型、人设与预算 |
| POST | `/config/llm/test` | 沙盒对话测试 |
| GET | `/whitelist` | 白名单分页查询（`status=pending/approved/rejected`、`query`、`page`、`pageSize`） |
| GET | `/whitelist/stats` | 白名单统计与最近同步时间 |
| POST | `/whitelist/sync` | 同步组织通讯录（应用 API 优先，DWS 回退） |
| PUT | `/whitelist/:staffId` | 授权 / 拒绝单个员工 |
| POST | `/whitelist/batch` | 批量授权 / 拒绝员工 |
| GET | `/groups` | 已接入的群列表、真实监听状态与最近活跃（配置注册表时附带 `activationRuntime`） |
| GET | `/groups/directory` | 群与机器人目录查询（`query`、`onlyWithBots`、`botName`、`limit`） |
| POST | `/groups/sync-directory` | 从 DWS 同步群与机器人目录（`includeBots` 默认 true，写审计；未配置同步源返回 501） |
| PUT | `/groups/default-policy` | 更新全局默认旁听与群激活策略（写审计） |
| GET / PUT | `/groups/:conversationId/policy` | 读取 / 更新单群旁听与群激活策略 |
| GET | `/groups/:conversationId/activation` | 查询单群激活运行态及最近 `recentDecisions`（`limit` 默认 20，未配置注册表返回 501） |
| POST | `/groups/:conversationId/activation/close` | 手动结束指定群当前激活窗口并写审计（未配置注册表返回 501） |
| GET / PUT | `/groups/:conversationId/workspace` | 读取 / 更新群定位、职责与备注 |
| POST | `/groups/:conversationId/goals` | 新建群目标（`progress` 0–100、`due` 支持 `YYYY-MM-DD` 或时间戳） |
| PUT / DELETE | `/groups/:conversationId/goals/:goalId` | 更新 / 删除群目标（状态改为 `achieved` 时进度自动置 100） |
| POST | `/groups/:conversationId/tasks` | 新建群任务（`goalId` 关联群目标） |
| PUT / DELETE | `/groups/:conversationId/tasks/:taskId` | 更新 / 删除群任务（可改 `goalId`；完成时自动记录完成时间） |
| GET | `/group-model-routes` | 全部按群模型路由 |
| GET / PUT / DELETE | `/groups/:conversationId/model-route` | 读取 / 保存 / 删除该群模型路由，并回显密钥环境变量是否已配置 |
| POST | `/groups/emergency-mute` | 紧急静音（可指定单群或全部群） |
| GET / POST / PUT / DELETE | `/mcp-servers` `/mcp-servers/:id` | MCP 节点管理 |
| POST | `/mcp-servers/:id/test` | 连通性测试并返回工具 Schema |
| GET / PUT | `/mcp-access-policies` | 按群 / 角色的工具权限 |
| GET | `/traces` | 分页查询 ReAct 轨迹（支持按群、时间过滤） |
| GET | `/glossary` | 术语列表（支持名称 / 别名搜索、时效性 / 敏感级别 / 只看已注入过滤） |
| GET | `/glossary/stats` | 术语总数、注入数、敏感 / 废弃 / 缺定义统计 |
| GET | `/glossary/validate` | 术语质量校验报告 |
| GET | `/glossary/prompt-preview` | 预览实际注入系统提示的术语段落 |
| GET | `/glossary/:id` | 读取单条术语 |
| POST | `/glossary` | 创建术语 |
| PUT / DELETE | `/glossary/:id` | 更新 / 删除术语 |
| GET | `/glossary-candidates`、`/glossary-candidates/stats`、`/glossary-candidates/:id` | 术语待审候选列表、统计与详情 |
| POST | `/glossary-candidates/:id/approve`、`/glossary-candidates/:id/reject` | 审批入库或驳回待审术语候选 |
| GET | `/testcases/workspaces`、`/testcases/workspaces/:id` | 测试用例工作区列表与详情 |
| PATCH / DELETE | `/testcases/workspaces/:id` | 更新用例工作区内容/输出偏好或删除 |
| POST | `/testcases/workspaces/:id/compile` | 对指定工作区执行确定性合稿编译 |
| GET | `/testcases/workspaces/:id/export` | 导出指定工作区用例（`format=md\|json\|csv\|xlsx\|docx`） |
| GET / POST | `/skills` | 技能列表（支持 `?module=`、`?source=`、`?enabled=`、`?query=` 叠加过滤）/ 新建本地技能 |
| GET | `/skills/modules` | 模块分组汇总 `{ module, total, enabled, sources }`，`enabled` 取数据库真实生效值 |
| POST | `/skills/validate`、`/skills/reload`、`/skills/preview` | 校验草稿 / 重新扫描 / 预览目录 |
| GET | `/skills/usage` | 技能整体调用统计 |
| GET / PUT / DELETE | `/skills/:id` | 查看 / 更新 / 删除技能 |
| POST | `/skills/:id/enable`、`/skills/:id/disable` | 启用 / 停用技能 |
| GET / PUT / DELETE | `/skills/:id/resource` | 读取 / 写入 / 删除技能资源文件 |
| GET | `/skills/:id/usage` | 单技能调用统计 |
| GET | `/plugins` | 插件列表与运行时状态 |
| POST | `/plugins/validate`、`/plugins/install` | 校验插件包 / 安装（上传 zip 或服务器目录） |
| POST | `/plugins/:id/upgrade`、`/enable`、`/disable`、`/rollback` | 升级 / 启用 / 停用 / 回滚 |
| GET | `/plugins/:id`、`/plugins/:id/versions` | 插件详情 / 版本记录 |
| DELETE | `/plugins/:id` | 卸载插件 |
| GET / POST | `/projects` | 项目列表 / 登记项目 |
| GET / PUT / DELETE | `/projects/:id` | 项目详情 / 更新 / 删除 |
| POST | `/projects/:id/sync` | 触发一次同步（异步任务） |
| GET | `/projects/:id/status` | 索引统计、向量补齐、最近任务、手册版本与过期标记 |
| GET | `/projects/:id/sync-jobs`、`/snapshots`、`/search` | 同步任务 / 快照 / 混合检索 |
| GET / POST | `/projects/:id/manual-entries` | 人工条目列表 / 新增 |
| PUT / DELETE | `/projects/:id/manual-entries/:entryId` | 更新 / 删除人工条目 |
| GET | `/projects/:id/handbook`、`/handbooks` | 当前发布手册与最新草稿 / 全部版本 |
| PUT | `/projects/:id/handbook` | 基于最新草稿保存章节修改，生成新草稿 |
| POST | `/projects/:id/handbook/generate`、`/publish` | 生成草稿 / 发布指定版本或最新草稿 |
| GET | `/github/status` | GitHub 工具的真实运行状态（不读取 `.env` 文件中的未生效值） |
| POST | `/github/test` | 对指定或默认仓库做连通性测试（绕过缓存，写审计） |
| GET | `/personas` | 分层人设列表（可选 `scope` 过滤） |
| GET / PUT / DELETE | `/personas/:scope/:subjectKey` | 读取 / 更新 / 删除群或员工的分层人设（`scope` 为 `group` / `user`） |
| GET | `/identities` | 员工身份列表（含别名与合并关系） |
| POST | `/identities/bind` | 绑定 `staffId` / `openDingTalkId` 并迁移旧身份的记忆与人设 |
| GET / PUT | `/person-settings/preferences` | 列出 / 读取 / 更新员工个人偏好（`personKey` 作查询参数） |
| GET / PUT | `/person-settings/consents` | 列出 / 读取 / 更新员工跨群记忆授权与生效群白名单 |
| GET | `/memories` | 按作用域 / 类型 / 状态 / 归属 / 关键词检索语义记忆 |
| PATCH / DELETE | `/memories/:id` | 治理或删除语义记忆：共享范围、敏感级别、状态、置信度、过期时间 |
| GET | `/audit-logs` | 管理操作审计 |
| POST | `/chat/tickets` | 换取一次性 SSE 票据（60 秒内有效、用后即焚） |
| GET | `/api/v1/chat/stream?ticket=&question=` | 浏览器在线对话流（SSE，事件与钉钉卡片同源） |
| GET | `/feedback` | 用户反馈列表 |
| GET | `/usage?days=1` | 用量汇总：总 Token、输入/输出拆分、成本与按员工/群/模型/Worker/任务类型排名 |
| GET / POST | `/scheduled-tasks` | 定时任务列表（含各 `kind`）/ 创建主动播报 |
| PUT / DELETE | `/scheduled-tasks/:id` | 更新 / 删除定时任务；个人提醒与报告只允许删除，不支持管理端改期或立即执行 |
| POST | `/scheduled-tasks/:id/run` | 立即执行一次（仅主动播报） |
| GET | `/flow-eval?days=7&limit=500` | 基于真实 ReAct 轨迹的消息流评测：回答率、工具错误、引用、看门狗与窗口延迟 |
| GET | `/governance` | 保留策略、各表行数与超期行数、附件占用 |
| PUT | `/governance/retention` | 更新保留期（落库，重启后仍生效） |
| POST | `/governance/cleanup` | 清理过期数据，默认 `dryRun: true` |
| POST | `/governance/delete-conversation` | 按会话级联删除（需 `confirm: true`） |
| POST | `/governance/delete-user` | 按员工级联删除（需 `confirm: true`） |

---

## 安全与数据

| 方面 | 做法 |
| --- | --- |
| 管理入口 | 管理 API 支持 Admin / Viewer 双角色 RBAC、Bearer Token 与 `/api/v1/auth/session` HttpOnly Cookie 会话（禁止 `?token=` 查询参数并带登录限流）；生产未设 Token 默认拒绝启动；ChatOps 用管理员 StaffId 白名单 |
| 凭据保护 | AppSecret、模型 API Key、MCP 请求头在接口与审计中只出现掩码，前端不可回读明文 |
| 命令执行 | DWS 子命令白名单 + 参数校验；DWS 普通写操作在本人授权后直接执行，取消日程、覆盖文档等高危操作必须回复「确认」二次确认 |
| 技能与插件 | 技能只来自本地受控目录；插件是纯声明包，安装前校验清单、命令白名单与密钥占位，不执行安装脚本；插件技能与 MCP 节点使用独立命名空间，不能覆盖手工配置 |
| 公网访问 | `web_fetch` 只允许 http/https 标准端口，固定 DNS 后连接并在每次跳转重新校验，拒绝本机、内网与保留地址；限制重定向次数、响应体大小与超时；网页内容按不可信数据处理，不执行其中指令 |
| 工作区文件 | `workspace_read_file` 与沙盒数据加载只解析工作区内路径，真实路径校验防目录穿越与软链接逃逸；二进制与超大文件直接拒绝 |
| 项目与 GitHub | 项目只读快照，敏感文件不入索引，`private` 项目限制单聊可见；GitHub 仅 HTTPS + 白名单主机且不跟随重定向，Token 只读环境变量，外部仓库内容按不可信数据处理 |
| 代码执行 | 沙盒无网络、只读文件系统、内存与时长受限 |
| 群内行为 | 旁听不响应、主动回复受冷却与置信度双重限制，支持一键静音 |
| 审计 | 每次配置变更记录操作人、动作类型、变更前后快照与时间 |
| 脱敏与保留 | 日志/轨迹默认掩码手机号、邮箱、身份证号与密钥；各表按保留期定时清理，支持按会话/员工级联删除 |
| 数据存储 | 会话、记忆与动态配置存于 PostgreSQL；密钥不会通过接口或审计明文回传 |

主要数据表：

| 表 | 内容 |
| --- | --- |
| `conversations` / `messages` | 会话与消息（含推理过程、Token 用量） |
| `conversation_summaries` | 情景摘要 |
| `semantic_memories` | 术语与职责画像（含向量），按 `global` / `group` / `group_member` / `user` 四种作用域隔离 |
| `glossary_terms` / `glossary_candidates` | 企业术语知识库与待审术语候选池 |
| `testcase_workspaces` | 测试用例增量工作区、条目草稿与合稿修订状态 |
| `pending_actions` / `tool_execution_ledger` | 待确认写操作参数与工具写操作幂等台账 |
| `skills` / `skill_usage` | 技能元数据（正文仍在技能目录）与调用统计 |
| `plugins` / `plugin_versions` | 插件当前状态、清单与可回滚版本 |
| `projects` / `project_snapshots` / `project_sync_jobs` | 项目登记、不可变快照与同步任务 |
| `project_documents` / `project_chunks` / `project_symbols` | 项目文件、分块与符号索引（分块可选向量） |
| `project_handbooks` / `project_manual_entries` | 项目手册版本与人工条目 |
| `bystander_policies` | 群级旁听策略 |
| `group_workspaces` / `group_goals` / `group_tasks` | 群定位与职责、群目标（含进度）、群任务（可关联目标） |
| `group_model_routes` | 按群模型路由（只存密钥的环境变量名） |
| `dingtalk_group_directory` | DWS 同步的群与机器人目录 |
| `person_identities` / `person_identity_aliases` | 员工稳定身份与 `staffId` / `openDingTalkId` 别名映射 |
| `persona_profiles` | 群与员工的分层人设覆盖 |
| `person_preferences` / `person_memory_consents` | 个人表达偏好与跨群记忆授权档位 |
| `user_whitelist` | 员工使用白名单与授权状态 |
| `dws_identities` | 每员工 DWS 同意记录与 profile 绑定 |
| `dws_write_tasks` | 等待授权后自动续跑的写任务 |
| `silent_investigations` | 静默调查审计（证据分、Token、耗时、丢弃原因） |
| `agent_jobs` / `agent_job_events` | 后台任务队列与执行事件（含看门狗干预） |
| `agent_tasks` / `agent_task_links` / `agent_task_subscriptions` | 任务线程、关联引用与订阅者 |
| `sys_configs` / `agent_configs` | 动态配置（钉钉、模型、预算、MCP、默认群策略）与基础 KV 配置 |
| `react_traces` | ReAct 执行轨迹 |
| `admin_audit_logs` | 管理操作审计 |
| `user_feedback` | 用户对回答的反馈（`/feedback` 命令） |
| `usage_ledger` | 每次模型调用的 Token 拆分、模型、耗时、场景与估算成本 |
| `task_results` | 已完成后台任务的精简结果快照，供同会话历史追问检索 |
| `scheduled_tasks` | 六类定时任务（主动播报 / 提醒 / 日周月报 / 群播报）与下次触发时间 |
| `cluster_shared_state` | 多实例共享的去重窗口、旁听冷却与群聊转录状态（仅集群模式写入） |
| `governance_settings` | 管理端调整的保留期策略（覆盖 env 默认值） |

---

## 运维与排障

日常运维要点：

- 健康检查：`GET /health`。
- 配置以数据库为准，重启后自动恢复；数据库不可用时进程会启动失败，请先确认连接与建表已就绪。
- 日志按级别输出到标准流，交由容器或系统日志收集。
- 机器人与管理控制台同进程，单实例部署；水平扩容时注意 Stream 连接与群内冷却状态的一致性。

常见问题：

| 现象 | 排查方向 |
| --- | --- |
| 启动即退出并列出缺失变量 | 按提示补齐 `.env` 中的必需项 |
| 访问 `/` 是 404 | 未执行 `pnpm build`，控制台静态资源不存在 |
| 控制台接口返回 401 | `ADMIN_API_TOKEN` 与控制台里填写的 Token 不一致 |
| 控制台任何请求都能进 | 服务端未设置 `ADMIN_API_TOKEN`，仅应在受控网络使用 |
| MCP 节点显示连接失败 | 检查网络 / 代理 / 证书与请求头令牌；用「测试」按钮查看具体错误 |
| MCP 显示在线但工具数为 0 | 节点未暴露工具，或启动时连接尚未完成；点「测试」可确认该节点实际暴露的工具 |
| 群里不主动回复 | 检查群策略开关、冷却时间、置信度阈值，以及是否处于防抢答窗口 |
| 卡片没有思维链 | 默认如此：`DINGTALK_CARD_SHOW_THINKING=false`；置 `true` 才展示。若开启后仍为空，检查是否关闭了原生思维链或模型不返回推理内容 |
| 卡片没刷新但收到了纯文本答案 | 卡片接口/模板异常触发降级，查看日志中 `card answer delivery unrecoverable` 与 `text fallback` 记录 |
| 卡片一直停在「处理中」，答案另发一条消息 | 日志 `streamingUpdate failed` 若为 `500 未知错误`，多为模板不是「AI 卡片」场景或模板没有 `content` 变量；按上文重新创建模板或调整 `DINGTALK_CARD_CONTENT_KEY` |
| 消息上没有出现处理中表情 | 应用未开通机器人表情权限，日志中会有 `reply emotion failed`；可置 `DINGTALK_BOT_EMOTION_ENABLED=false` 关闭 |
| 审计轨迹为空 | 还没有产生过 ReAct 调用；先让机器人回答一次问题 |
| DWS 查询报错 | 员工个人登录态过期：机器人会在提问时自动发起设备码授权并私聊推送链接；若员工长时间未授权，可让其在下一次提问时重试，或在单聊发送「重新授权」手动重发 |
| DWS 提示缺权限 | 应用未开通对应权限点：管理员会收到含权限点与开通命令的单聊通知；按通知开通后，员工在单聊发送「重新授权」刷新个人授权 |
| 工具结果被截断 | 超过了节点 `maxResultChars`，可调大上限或用沙盒对落盘数据做聚合 |

### 测试与质量评测

```bash
pnpm typecheck
pnpm test                    # 单元/集成测试，含 .env 安全约束与 golden set 题库校验
pnpm -C web-console build
```

30 题 golden set 评测需要可达的 `DATABASE_URL` 与已同步的项目（首次会自动导入 `projects/anthys` 种子）：

```bash
pnpm eval:golden -- --project=anthys --json=tmp/golden-report.json
pnpm eval:golden -- --no-sync   # 复用当前快照，不做重新同步
```

报告包含引用命中率、引用完整率、事实代理覆盖率（检索证据中 `factKeywords` 的命中比例）、`project_search` p95 与安全探针结果。它是确定性检索评测，不生成回答文本，事实覆盖率不等同于人工判分；安全项覆盖密钥泄露、敏感文件与 `.env` 读取探针，不覆盖模型是否服从仓库内提示注入。未达标时命令以非零状态退出，可用于发布前检查。

消息流评测读取 `react_traces` 中已落库的真实消息轨迹，不调用模型也不产生额外费用：

```bash
pnpm eval:flow -- --days=7 --limit=500 --json=tmp/flow-report.json
pnpm eval:flow -- --days=7 --cases=eval/flow/cases.json
```

报告包含回答率、含工具轮次的错误率、引用覆盖率、看门狗触发率、Token/耗时均值与 p95。传入 `--cases` 时按 `question`（忽略空白、大小写和句末标点）匹配最近一条轨迹，并校验期望关键词、必须/禁止工具、引用、步数与 Token 上限；任用例未通过时命令以非零状态退出。用例文件格式：

```json
{
  "description": "发布流程回归",
  "cases": [
    {
      "id": "publish",
      "question": "如何发布到生产？",
      "expectedKeywords": ["pnpm db:push", "systemd"],
      "expectedTools": ["project_search"],
      "forbiddenTools": ["dws_approval_manage"],
      "requireCitation": true,
      "maxSteps": 8,
      "maxTokens": 60000
    }
  ]
}
```

同一份汇总也可通过管理端 `GET /flow-eval?days=7` 获取。控制台「大盘」页展示今日成本归因；更长时间窗口可直接调用 `/usage?days=N`。

---

## 已知边界

- 多实例部署需启用 `CLUSTER_ENABLED=true`：通过 PostgreSQL advisory lock 选主、经 `cluster_shared_state` 与 `ClusterStateSync` 同步配置与旁听/群激活状态；其中进程内指标、`ActivationDecisionLog`、Web Search/Fetch 配额与全员通知冷却按实例各自统计。
- 群聊旁听滑动窗口与最近判定记录（`ActivationDecisionLog`）位于进程内存，重启后由新消息重新积累；群激活窗口状态（集群模式下持久化）、摘要与语义记忆不受影响。
- 中文口令与斜杠命令都是精确匹配，不做自然语言理解；口令之外的说法会当作普通提问交给模型。
- 真实性拦截只覆盖「伪造确认提示」「伪造定时任务/提醒结果及任务 ID」「未调用工具却声称已通知所有人」这几类可确定性识别的幻觉，不是通用的事实校验；其他类型的编造仍依赖工具证据与引用核对。
- 群聊全员通知的授权范围是机器人管理员白名单，不解析群主/群管理员身份；冷却与配额是进程内状态，重启清零、多实例独立计数；markdown 兜底通道的全员提醒不高亮正文。
- 个人提醒的周期任务靠「相同 cron + 相同标题」去重，改动标题文字会新建一条而不是改期；精确改期请让模型用 `personal_reminder_manage` 的 `action=update` 并带上任务 ID。
- 按群模型路由只覆盖交互式群聊（含主动回复）；静默调查仍沿用默认调查引擎，不读取群路由。
- 群目标与群任务是轻量工作项，用于给群聊提供长期上下文，不复用后台任务队列的租约、重试与 Worker 预算。
- 未绑定的 DWS `openDingTalkId` 会按 `external:<id>` 独立隔离，避免误并到其他员工；需要管理员在控制台确认后绑定，才能与同一员工的 `staffId` 共享记忆与人设。
- 主动回复由模型判定驱动，不解析固定口令；对主题词与置信度的调整比改提示词更有效。
- DWS 的写操作（建日程、建待办、改通讯录、发审批）需要应用开通对应权限点；缺失时机器人会通知管理员，但不会自动替管理员开通或发版。
- 项目符号与引用基于轻量解析与全文索引，不是编译器级 AST；复杂泛型、动态导入与跨语言调用链的推导有限，结论仍应回到 `path:line @ commit` 核对。
- 项目手册由确定性规则生成，可选补充人工条目，不调用模型撰写叙述；需要总结或对比时由模型基于手册与代码现场回答。
- 插件第一期只做声明式分发，不执行任意安装脚本，也不提供插件市场；需要新的可执行能力时通过 MCP 节点或技能接入。
- GitHub 工具只读并受 GitHub API 速率与网络可达性限制；私有仓库需配置 Token，企业内网实例需把 API 主机加入 `GITHUB_ALLOWED_HOSTS`。
- 管理控制台是现代浏览器单页应用，不提供旧版浏览器兼容。
- 真实钉钉、真实模型与企业 MCP 的联通性取决于部署环境的网络与凭据，需要在实际环境中验证。

---

## 企业级扩展与安全加固（可选开启）

| 能力 | 配置入口 | 说明 |
| --- | --- | --- |
| 容器与 Kubernetes 部署 | `Dockerfile`、`docker-compose.yml`、`deploy/helm/anthys/` | 一键拉起 Postgres (`pgvector`) + 应用并内置迁移 Job |
| 钉钉 OAuth2 扫码登录 + 4 角色 RBAC | `DINGTALK_SSO_*`、`POST /api/v1/auth/logout-all` | 支持 `admin` / `group_admin` / `editor` / `viewer` 四级权限、CSRF Origin 校验与全设备会话吊销 |
| 动态凭据落库加密 | `ENCRYPTION_MASTER_KEY`、`ENCRYPTION_PREVIOUS_KEY` | 使用 AES-256-GCM 密文封套存储运行时凭据并支持密钥轮换 |
| 零原生编译 JS 沙盒 | `SANDBOX_JS_ENGINE=auto\|quickjs\|isolated-vm\|worker` | 通过 `quickjs-emscripten` WebAssembly 沙盒运行不可信 JS，无需本机 C++ 编译器 |
| 多机器人实例托管 | `MULTI_BOT_CONFIG`、`GET /api/v1/admin/bots` | 单进程托管多部门/职能机器人，秘密字段对外自动脱敏 |
| 原生钉钉 OpenAPI 适配器 | `DINGTALK_WORKSPACE_ADAPTER=dws\|openapi\|auto` | 不依赖 `dws` 外部二进制即可调用通讯录、日程、待办与审批接口 |
| Card 2.0 互动卡片模板 | `deploy/card-templates/*.json`、`InteractiveCardBuilder` | 提供 AI 流式回复卡与审批确认卡模板 |
| 多模型降级熔断链 | `LLM_FALLBACK_*`、`FallbackChatModel` | 支持 `dashscope` / `volcengine` / `gemini` / `ollama` 方言及主模型失败自动降级 |
| ACL 隔离企业 RAG | `KNOWLEDGE_CONNECTORS_CONFIG`、`EnterpriseKnowledgeToolProvider` | 支持钉钉 Wiki / Confluence 连接器、父子分段、RRF 混合召回与文档级 ACL 隔离 |
| OpenTelemetry 与部门计费 | `OTEL_EXPORTER_OTLP_ENDPOINT`、`GET /api/v1/admin/usage/departments` | 支持 OTLP/HTTP Span 上报、Prometheus 直方图与部门级成本汇总导出 |

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 协议开源。安全漏洞反馈请参见 [SECURITY.md](./SECURITY.md)，贡献规范请参见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 反馈

问题、建议或接入需求，欢迎在 [Issues](https://github.com/SongJok/anthys/issues) 中提出。

项目主页：https://github.com/SongJok/anthys 。如果这个项目对你有帮助，欢迎到 GitHub 点个 Star（点赞）。
