# 贡献指南 (Contributing to Anthys)

欢迎为 Anthys 贡献代码、技能包、文档或 Issue 反馈！

## 开发环境要求

- **Node.js**: >= 24
- **pnpm**: >= 10
- **PostgreSQL**: >= 15（需启用 `pgvector` 与 `pg_trgm` 扩展）

## 本地开发流程

```bash
# 1. 安装工作区全部依赖
pnpm install

# 2. 准备环境变量（切勿提交 .env）
cp .env.example .env

# 3. 执行数据库版本化迁移
pnpm db:migrate

# 4. 启动后端开发服务 & Web 控制台
pnpm dev
pnpm -C web-console dev
```

## 提交前质量门禁

所有 PR 必须通过以下检查（退出码均为 0）：

```bash
pnpm run typecheck
pnpm run lint
pnpm run lint:biome
pnpm test
pnpm -C web-console test
pnpm run build
git diff --check
```

## 规范约定

1. **禁止提交任何真实密钥或特定企业的内部机密文档/人员信息**。
2. 新增 API 或配置字段优先在 `packages/contracts` 中用 Zod 定义共享契约。
3. 新增工具或技能需标明 `risk: read | write | destructive`，写操作默认经过确认门禁。
4. 新增或修改核心逻辑时补充对应的 Vitest 单元测试。
