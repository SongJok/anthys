---
name: anthys-ecs-ops
description: >-
  Connect to the production Alibaba Cloud ECS host using .joony metadata to diagnose online
  Anthys DingTalk bot issues (logs, systemd, PostgreSQL bystander/activation policies, DWS listener),
  safely commit and push local changes to GitHub main, and deploy updates to ECS.
  Use when investigating live bot behavior or deploying Anthys updates to ECS.
---

# Anthys ECS 运维、排障与发布流程

本技能封装了连接阿里云 ECS、排查 Anthys 钉钉智能体线上问题、提交推送至 GitHub `main` 以及在 ECS 上执行幂等发布的固定标准流程。

## 安全与前置约定

- 统一通过 [ecs.sh](./scripts/ecs.sh) 连接 ECS。脚本会在运行期动态读取仓库根目录 `.joony` 中的公网 IP、账户、端口与部署路径（实际 systemd 工作目录自动识别为 `/mnt/anthys/app` 或 `.joony` 路径下的 `app/`）。
- **严禁**把 `.joony` 中的密码、ECS `.env` 中的 API Key / Token / Secret 写入仓库、日志或输出文本。
- **严禁**在未经用户明确授权时执行 `git commit`、`git push`、`deploy` 或任何修改线上数据库/配置的写操作。只读排查可随时执行。

---

## 流程 A：线上问题排查（只读诊断）

1. **查看服务运行状态与上线版本**：
   ```bash
   ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh status
   ```
   核对：`dingtalk-agent.service` 是否 active、是否存在 `dws event consume user_im_message_receive_group_all` 与 `dws event _bus` 子进程、线上 `git log` 是否与期望一致、`/health` 与 `/readyz` 是否返回 `ok: true`。

2. **单群/全局深度诊断**（群内非 `@` 无回复首选）：
   ```bash
   ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh diagnose [conversationId]
   ```
   或直接查数据库群策略与近期轨迹：
   ```bash
   ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh inspect-group [conversationId]
   ```

3. **查看最新日志**：
   ```bash
   ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh logs 200
   ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh logs --since "30 min ago"
   ```

4. **群内非 `@` 无回复核查清单**：
   - **代码版本**：确认线上 `git log -1` 已部署最新 `main` 功能。
   - **群策略字段**：检查 `bystander_policies` 对应 `conversation_id`：
     - `bystander_enabled` 与 `proactive_reply_enabled` 必须为 `t`（否则 DWS 不会订阅或不会触发主动回复）；
     - `activation_enabled`：若希望 `@` 后连续追问直接由激活判官接管，该字段必须为 `t`（默认 `f`）；
     - `qa_mode_enabled` 与 `qa_expires_cst`：检查限时答疑模式是否已过期；
     - 若需观察命中情况但暂不发言，先打开 `activation_shadow_mode`。
   - **DWS 监听链路**：日志应出现 `dws group listener ready`，且目标 `conversationId` 应在 `dws group listen allowlist updated` 名单中（否则日志会记录 `dws group message archived without proactive reply`）。
   - **旁听判定与白名单日志**：
     - 看到 `action":"SILENT"` / `L1: 未命中技术信号或关注主题`：说明非 `@` 消息进入了老旁听规则层并因未开启 `activation_enabled` 或未命中主题词被静默；
     - 看到 `sender is in the ignore list`：检查发送人名称是否混入了机器人忽略名单；
     - 看到被白名单拦截：检查数据库 `user_whitelist` 与 `dws_identities` 绑定状态。

---

## 流程 B：本地验证并提交推送到 GitHub `main`

> 仅在用户明确要求提交/推送代码时执行。

1. **本地全量预检（全部必须退出码 0）**：
   ```bash
   pnpm run lint && pnpm test && pnpm run build && git diff --check
   ```
2. **确认敏感文件未被跟踪**：
   ```bash
   git status --short
   ```
   确保 `.env`、`.env.*`、`.joony` 等未进入待提交列表。
3. **检查远端 `main` 是否有领先提交并对齐**：
   ```bash
   git fetch origin
   git log --oneline --left-right HEAD...origin/main
   ```
   若远端有先行提交（如 `origin/main` 领先本地），先 `git rebase origin/main`（或按需合并）后再重跑 `pnpm test`。
4. **提交并推送到 `main`**：
   ```bash
   git add -A
   git commit -m "<清晰的中文或英文提交说明>"
   git push origin main
   ```

---

## 流程 C：ECS 线上部署与验活

> 仅在代码已推送至 `origin/main` 且用户明确要求部署时执行。

1. **执行幂等部署**：
   ```bash
   ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh deploy
   ```
   该命令会：
   - 预检 `anthys` 用户在 ECS 上是否能连通 `origin`；
   - 自动以 `APP_DIR=/mnt/anthys SERVICE=dingtalk-agent` 调用服务器上的 `deploy/deploy.sh`（拉取 `main` → `pnpm install --frozen-lockfile` → `pnpm build` → `db:baseline` + `db:migrate` → 重启服务 → 轮询 `/health`）；
   - 如确认无新增数据库迁移文件，可加 `--skip-db-push` 跳过迁移步骤。

2. **部署后验活**：
   - 确认输出中 `git log` 已更新为刚推送的提交；
   - 运行 `./.agents/skills/anthys-ecs-ops/scripts/ecs.sh logs 80`，确认出现 `dingtalk agent is ready`、`dws group listener ready` 且无新的启动报错。

3. **ECS GitHub 连通异常排查**（若 `deploy` 预检失败）：
   - 确认 `dingtalk-agent.service` 中的 `HOME`（`/mnt/anthys/app/.state/system-home`）与 `anthys` 默认家目录 `/home/anthys/.ssh` 是否均具备 GitHub SSH 密钥或 HTTPS 凭据：
     ```bash
     ./.agents/skills/anthys-ecs-ops/scripts/ecs.sh exec "runuser -u anthys -- ssh -T git@github.com || true"
     ```
   - 严禁把明文密钥打印到聊天输出；修复权限或同步 `~/.ssh/id_*` / `known_hosts` 后再重新运行 `deploy`。
