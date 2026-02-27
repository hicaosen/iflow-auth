# OpenClaw iFlow Portal Auth Plugin

OpenClaw 插件，提供 iFlow (iflow.cn) 模型的 OAuth 认证和代理服务。

## 功能

- **OAuth 认证**：通过手机号登录 iFlow 平台
- **签名代理**：自动为 API 请求生成 iFlow 所需的签名
- **会话管理**：基于第一条消息生成确定性 session-id

## 支持的模型

| 模型 ID | 名称 | Context | Max Output |
|---------|------|---------|------------|
| deepseek-v3.2 | DeepSeek V3.2 | 128K | 64K |
| glm-4.7 | GLM-4.7 | 200K | 32K |
| glm-5 | GLM-5 | 170K | 32K |
| iFlow-ROME-30BA3B | iFlow ROME 30B | 256K | 64K |
| kimi-k2-0905 | Kimi K2 0905 | 256K | 32K |
| kimi-k2-thinking | Kimi K2 Thinking | 256K | 32K |
| kimi-k2.5 | Kimi K2.5 | 262K | 32K |
| minimax-m2.5 | MiniMax M2.5 | 128K | 64K |
| qwen3-coder-plus | Qwen3 Coder Plus | 256K | 64K |

## 安装

将此目录复制到 OpenClaw 的扩展目录：

```bash
cp -r . ~/.local/lib/node_modules/openclaw/extensions/iflow-portal-auth/
```

## 使用

```bash
# 登录 iFlow
openclaw models auth login iflow-portal

# 使用模型
openclaw chat --model iflow-portal/glm-5
```

## 工作原理

1. **OAuth 流程**：用户通过手机号登录 iFlow，获取 API key
2. **代理服务**：插件注册 HTTP handler，拦截发往 `/plugins/iflow-portal-auth/v1/*` 的请求
3. **签名生成**：为每个请求生成 HMAC-SHA256 签名
4. **Session ID**：基于会话第一条用户消息的 SHA-256 哈希生成确定性 ID

## License

MIT
