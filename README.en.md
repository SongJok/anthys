# Anthys — Enterprise DingTalk AI Agent

> Read in Chinese: [README.md](./README.md)

**Anthys** is an open-source, enterprise-grade DingTalk AI Agent platform built with Node.js 24, TypeScript, PostgreSQL (`pgvector`), Drizzle ORM, Hono, and React (`antd`). It runs inside 1:1 chats and group chats via DingTalk Stream mode without requiring public inbound webhooks, combining ReAct tool orchestration, MCP integrations, DingTalk workspace automation, isolated sandboxes, multi-scope memory, and a full Web Admin Console.

---

## Key Capabilities

- **Zero-Domain Stream Integration & Optional Card Fallback**: Connects via DingTalk Stream long-polling (`DINGTALK_CARD_TEMPLATE_ID` optional with automatic text fallback; Card 2.0 streaming & interactive approval templates provided under `deploy/card-templates/`).
- **Multi-Model Routing & Automatic Fallback**: Supports OpenAI-compatible APIs (OpenAI, DeepSeek, Moonshot/Kimi, Zhipu/GLM, DashScope/Qwen, Volcengine/Ark, Gemini, Ollama) and Anthropic Messages API with role-based profiles (`default`, `admin`, `proactive`), per-group routing, and circuit-breaking `FallbackChatModel`.
- **Dual DingTalk Workspace Adapters**: Supports per-user DWS CLI authorization (`DINGTALK_WORKSPACE_ADAPTER=dws`) as well as native DingTalk OpenAPI v1.0 (`openapi` / `auto`) without external binaries.
- **Multi-Bot Hosting**: Manage multiple department/function DingTalk bots within one runtime via `MULTI_BOT_CONFIG` (`@anthys/contracts` validated, secrets redacted from admin APIs).
- **ACL-Aware Enterprise RAG**: Hybrid BM25 + vector RRF + optional HTTP Rerank retriever (`ParentChildChunker`, DingTalk Wiki & Confluence connectors) with fail-closed `public` / `department` / `users` ACL isolation.
- **Isolated Code Sandbox**: Executes untrusted JavaScript inside WebAssembly (`quickjs-emscripten`) with configurable `SANDBOX_JS_ENGINE=auto|quickjs|isolated-vm|worker`, plus container/process isolation for Python/shell.
- **Security & Governance**:
  - DingTalk OAuth2 SSO login + 4-role RBAC (`admin`, `group_admin`, `editor`, `viewer`)
  - CSRF Origin verification, reverse-proxy-safe `ADMIN_TRUST_PROXY`, HttpOnly signed Cookie sessions, and `POST /api/v1/auth/logout-all`
  - AES-256-GCM at-rest encryption (`ENCRYPTION_MASTER_KEY`) with key rotation (`ENCRYPTION_PREVIOUS_KEY`) for persisted credentials
  - PII & secret redaction in logs/traces + automated data retention cleanup
- **Observability & FinOps**: Prometheus `/metrics` with counters/gauges/histograms, zero-dependency OpenTelemetry OTLP/HTTP trace exporter (`OTEL_EXPORTER_OTLP_ENDPOINT`), and department-level token/cost billing (`GET /api/v1/admin/usage/departments`).

---

## Architecture (pnpm Monorepo)

- `.` — Core agent runtime, DingTalk Stream & Card engine, ReAct loop, RAG, sandboxes, Hono Admin API (`src/`)
- `packages/contracts` (`@anthys/contracts`) — Shared Zod schemas and cross-package contracts
- `web-console` — React 19 + Ant Design 5 Admin Console with URL path routing, lazy-loaded route chunks, `ErrorBoundary`, and DingTalk SSO UI
- `deploy/helm/anthys` — Production Kubernetes Helm chart with migration Job hook
- `examples/projects/acme-corp` — Sanitized example enterprise handbook project

---

## Quick Start

### 1. Local Development

```bash
pnpm install
cp .env.example .env
# Edit .env with DATABASE_URL, DINGTALK_CLIENT_ID/SECRET/ROBOT_CODE, and LLM_* settings

psql "$DATABASE_URL" -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;"
pnpm run db:migrate
pnpm run db:seed
pnpm run build
pnpm start
```

### 2. Docker Compose

```bash
cp .env.example .env
docker compose up -d --build
```

Services started:
- `postgres`: PostgreSQL 16 with `pgvector`
- `anthys`: Runs `db:migrate` on startup and starts both DingTalk Stream Gateway and Web Console on port `8787` (`/health`, `/readyz`, `/metrics`).

### 3. Kubernetes (Helm)

```bash
helm upgrade --install anthys deploy/helm/anthys \
  --set env.DATABASE_URL="postgres://..." \
  --set secrets.DINGTALK_CLIENT_ID="..." \
  --set secrets.DINGTALK_CLIENT_SECRET="..." \
  --set secrets.LLM_API_KEY="..."
```

---

## Database Migrations

- **New deployments**: run `pnpm run db:migrate` (executes versioned SQL migrations in `drizzle/`).
- **Existing `db:push` databases**: run `pnpm run db:baseline && pnpm run db:migrate` once to mark already-applied baseline migrations safely before applying newer migrations.

---

## Verification & Quality Gates

```bash
pnpm run lint        # TypeScript + hardcoded org data + secret leakage checks
pnpm run lint:biome  # Biome static lint checks
pnpm run typecheck   # Full workspace & @anthys/contracts typecheck
pnpm test            # Backend & contract Vitest suites
pnpm -C web-console test
pnpm run build       # Web Console production bundle + backend dist build
```

---

## Security & License

- **Security Policy**: See [SECURITY.md](./SECURITY.md) for vulnerability reporting guidelines.
- **Contributing**: See [CONTRIBUTING.md](./CONTRIBUTING.md) for monorepo conventions and PR checklists.
- **License**: Licensed under the [Apache License 2.0](./LICENSE).
