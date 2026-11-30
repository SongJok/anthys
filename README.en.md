# Anthys — Enterprise DingTalk AI Agent

> 中文文档: [README.md](./README.md)

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![pnpm workspace](https://img.shields.io/badge/pnpm-Monorepo-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

**Anthys** is an open-source, enterprise-grade DingTalk AI Agent platform built with Node.js 24, TypeScript, PostgreSQL (`pgvector`), Drizzle ORM, Hono, and React (`antd` 5). It connects to 1:1 and group chats via DingTalk Stream mode without requiring public inbound domains, combining ReAct orchestration, MCP servers, DingTalk workspace automation, WebAssembly code sandboxes, multi-scope memory, ACL-aware RAG, and an 18-page Admin Console.

---

## Key Capabilities

- **Zero-Domain Stream Integration & Card Fallback**: Receives DingTalk events via Stream long-polling. `DINGTALK_CARD_TEMPLATE_ID` is optional (automatically falls back to plain/chunked text when unset), with reference Card 2.0 streaming and approval templates included under [`deploy/card-templates/`](./deploy/card-templates/).
- **Multi-Bot Hosting & Dual Workspace Adapters**:
  - Host multiple department/function bots in one runtime via `MULTI_BOT_CONFIG` (`@anthys/contracts` validated, secrets redacted on admin endpoints).
  - Switch between per-user authorized DWS CLI (`DINGTALK_WORKSPACE_ADAPTER=dws`, default) and zero-CLI native DingTalk OpenAPI v1.0 (`openapi` / `auto`).
- **Multi-Model Routing & Circuit-Breaking Fallback**: Supports 8 OpenAI-compatible dialects (`openai`, `deepseek`, `moonshot`, `zhipu`, `dashscope`, `volcengine`, `gemini`, `ollama`) plus Anthropic Messages API, role-based profiles (`default`, `admin`, `proactive`), per-group model routing, and `FallbackChatModel`.
- **Measured Group Collaboration**: Supports `@` mention-only context backfill (`mentionOnly`), timed group Q&A mode, sliding-window `@` activation judge + shadow mode, and a 3-stage bystander funnel with read-only silent investigation.
- **3-Layer Memory, Glossary & ACL-Aware RAG**:
  - Working + episodic summary + semantic memory isolated across `global`, `group`, `group_member`, and `user` scopes;
  - Glossary promotion workflow from recurring group jargon candidates;
  - `HybridRerankRetriever` (`ParentChildChunker`, DingTalk Wiki & Confluence connectors, lexical + vector RRF, optional HTTP Rerank) enforcing `public` / `department` / `users` ACL isolation.
- **Skills, Declarative Plugins, Projects & Multimodal**:
  - **35 built-in & market skills** (22 in `skills/builtin`, 13 in `skills/market`), declarative plugin packages (no arbitrary install scripts), project handbook snapshots (see sanitized [`examples/projects/acme-corp`](./examples/projects/acme-corp)), read-only GitHub tools, testcase workspaces (`md`/`json`/`csv`/`xlsx`/`docx` export), multimodal enrichment (vision, PDF/Office, ASR, video keyframes), and artifact delivery.
- **Wasm Sandbox, Persistent Jobs & Watchdog**:
  - Runs untrusted JS inside WebAssembly via `quickjs-emscripten` (`SANDBOX_JS_ENGINE=auto|quickjs|isolated-vm|worker`) without native C++ toolchains;
  - PostgreSQL-backed `agent_jobs` queue, scoped `research`/`ops`/`report` workers, task threads, and runtime watchdog budgets.
- **Security, 4-Role RBAC & Observability**:
  - DingTalk OAuth2 SSO + 4-role RBAC (`admin`, `group_admin`, `editor`, `viewer`), CSRF Origin check, `ADMIN_TRUST_PROXY`, `POST /api/v1/auth/logout-all`, AES-256-GCM at-rest secret encryption (`ENCRYPTION_MASTER_KEY` / `ENCRYPTION_PREVIOUS_KEY`), and PII/secret redaction;
  - Prometheus `/metrics` (counters, gauges, latency histograms), zero-dependency OpenTelemetry OTLP/HTTP trace exporter (`OTEL_EXPORTER_OTLP_ENDPOINT`), and department-level cost billing (`GET /api/v1/admin/usage/departments?format=csv`).

---

## Monorepo Architecture

```text
anthys/
├── .                            # Core runtime, Hono Admin API, ReAct, RAG, sandboxes (src/)
├── packages/contracts/          # @anthys/contracts shared Zod schemas & contracts
├── web-console/                 # React 19 + Ant Design 5 Admin Console (18 pages, URL routing, lazy chunks, SSO UI)
├── skills/                      # 22 built-in skills + 13 market skills
├── deploy/                      # Dockerfile assets, Helm chart (deploy/helm/anthys/), Card 2.0 templates, ECS scripts
├── drizzle/                     # Versioned SQL migrations & snapshots (0000–0010)
└── examples/projects/acme-corp/ # Sanitized example project handbook
```

---

## Quick Start

### 1. Docker Compose

```bash
cp .env.example .env
# Edit .env with DINGTALK_CLIENT_ID/SECRET/ROBOT_CODE and LLM_* settings
docker compose up -d --build
```

Starts PostgreSQL 16 (`pgvector`) and Anthys (serving Web Console, `/health`, `/readyz`, and `/metrics` on port `8787`).

### 2. Local Development / Source Build

```bash
pnpm install
cp .env.example .env

psql "$DATABASE_URL" -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;"
pnpm run db:migrate
# For existing databases previously managed with db:push, run once:
# pnpm run db:baseline && pnpm run db:migrate
pnpm run db:seed        # Optional initial agent seed

pnpm run build          # Builds @anthys/contracts, web-console bundle, and server dist/
pnpm start              # Or pnpm run start:dev during development
```

### 3. Kubernetes (Helm) & Linux ECS

- **Helm Chart**: [`deploy/helm/anthys/`](./deploy/helm/anthys/Chart.yaml) (includes `db:migrate` hook Job):

  ```bash
  helm upgrade --install anthys deploy/helm/anthys \
    --set env.DATABASE_URL="postgres://..." \
    --set secrets.DINGTALK_CLIENT_ID="..." \
    --set secrets.DINGTALK_CLIENT_SECRET="..." \
    --set secrets.LLM_API_KEY="..."
  ```

- **Linux / ECS**: [`deploy/deploy.sh`](./deploy/deploy.sh), [`deploy/dingtalk-agent.service`](./deploy/dingtalk-agent.service), and [`deploy/nginx.conf`](./deploy/nginx.conf) provide idempotent systemd deployment (`pnpm install --frozen-lockfile` → `pnpm build` → `db:baseline` → `db:migrate` → restart + health probe).

---

## Key Endpoints

- **Health & Observability**: `GET /health`, `GET /healthz`, `GET /readyz`, `GET /metrics`
- **Auth & DingTalk SSO**: `GET/POST/DELETE /api/v1/auth/session`, `POST /api/v1/auth/logout-all`, `GET /api/v1/auth/dingtalk/{config,login,callback}`
- **Realtime & Webhooks**: `POST /api/v1/admin/chat/tickets`, `GET /api/v1/chat/stream`, `POST /api/v1/webhooks/github`
- **Admin API (`/api/v1/admin`)**: `/dashboard`, `/usage`, `/usage/departments?days=1&format=csv`, `/bots`, `/flow-eval`, `/traces`, `/audit-logs`, `/config/{dingtalk,llm}`, `/whitelist*`, `/groups*`, `/mcp-servers*`, `/mcp-access-policies`, `/skills*`, `/plugins*`, `/projects*`, `/glossary*`, `/memories*`, `/personas*`, `/identities*`, `/person-settings*`, `/testcases/workspaces*`, `/scheduled-tasks*`, `/governance*`.

---

## Verification & Quality Gates

```bash
pnpm run lint             # Workspace TypeScript check + static privacy/secret scan
pnpm run lint:biome       # Biome static lint check
pnpm run typecheck        # @anthys/contracts & server tsc check
pnpm test                 # Backend & contract Vitest suites
pnpm -C web-console test  # Web Console Vitest suite
pnpm run build            # Full monorepo production build
```

---

## Security & License

- **Security Policy**: [SECURITY.md](./SECURITY.md)
- **Contributing Guide**: [CONTRIBUTING.md](./CONTRIBUTING.md)
- **License**: [Apache License 2.0](./LICENSE)
