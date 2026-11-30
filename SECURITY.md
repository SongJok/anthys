# 安全策略 (Security Policy)

## 支持的版本

| 版本 | 支持状态 |
| --- | --- |
| `main` 分支最新提交 | :white_check_mark: 持续维护与安全修复 |
| 历史标签 / 旧版本 | :x: 建议升级至最新 `main` |

## 漏洞报告流程

**请勿**直接在公开 GitHub Issue 中披露高危安全漏洞（如认证绕过、密钥泄露、SSRF、沙盒逃逸、越权访问等）。

请通过以下方式私密反馈：
1. 使用 GitHub 仓库的 **Security Advisories（Report a vulnerability）** 功能提交报告；
2. 附上复现步骤、影响范围、相关组件路径及建议的缓解方案。

我们将在 **48 小时** 内确认收到报告，并在验证后尽快发布修复补丁与安全公告。

## 企业生产部署安全基线

1. 生产环境（`NODE_ENV=production`）务必设置高强度 `ADMIN_API_TOKEN` 或启用钉钉扫码 SSO（`DINGTALK_SSO_ENABLED=true`），严禁开启 `ADMIN_ALLOW_INSECURE=true` 暴露至公网。
2. 仅在明确位于受控反向代理后时设置 `ADMIN_TRUST_PROXY=true`，避免客户端伪造 `X-Forwarded-For` 绕过限流。
3. 建议配置 `ENCRYPTION_MASTER_KEY` 开启数据库静态密钥加密（AES-256-GCM），妥善保管主密钥。
4. 沙盒执行建议启用 Docker 隔离或 QuickJS WebAssembly 沙盒（`SANDBOX_JS_ENGINE=auto` 或 `quickjs`）。
5. 切勿将 `.env`、`.secrets/`、私钥文件或企业内部机密手册提交至版本控制。
