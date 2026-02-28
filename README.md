# OpenClaw iFlow Auth Plugin

OpenClaw 插件，提供 iFlow (iflow.cn) 模型的 OAuth 认证和代理服务。

## 功能

- **OAuth 认证**：通过手机号登录 iFlow 平台
- **签名代理**：自动为 API 请求生成 iFlow 所需的 HMAC-SHA256 签名
- **OpenAI 兼容**：通过本地代理提供标准 OpenAI API 接口

## 支持的模型

| 模型 ID           | 名称             | Context | Max Output |
| ----------------- | ---------------- | ------- | ---------- |
| deepseek-v3.2     | DeepSeek V3.2    | 128K    | 64K        |
| glm-4.7           | GLM-4.7          | 200K    | 32K        |
| glm-5             | GLM-5            | 170K    | 32K        |
| iFlow-ROME-30BA3B | iFlow ROME 30B   | 256K    | 64K        |
| kimi-k2-0905      | Kimi K2 0905     | 256K    | 32K        |
| kimi-k2-thinking  | Kimi K2 Thinking | 256K    | 32K        |
| kimi-k2.5         | Kimi K2.5        | 262K    | 32K        |
| minimax-m2.5      | MiniMax M2.5     | 128K    | 64K        |
| qwen3-coder-plus  | Qwen3 Coder Plus | 256K    | 64K        |

## 安装

```bash
# 从 npm 安装
openclaw plugins install @openclaw/iflow-auth

# 或本地安装
openclaw plugins install ./path/to/iflow-auth
```

## 使用

```bash
# 登录 iFlow
openclaw models auth login --provider iflow

# 使用模型
openclaw chat --model iflow/glm-5
```

## 环境变量

| 变量名               | 说明                       | 默认值  |
| -------------------- | -------------------------- | ------- |
| IFLOW_PROXY_PORT     | 本地代理服务器端口         | 18790   |

## 工作原理

```
┌─────────────┐      ┌──────────────────┐      ┌─────────────┐
│   OpenClaw  │ ───▶ │  Local Proxy     │ ───▶ │  iFlow API  │
│  (OpenAI SDK)│      │  (port 18790)    │      │             │
└─────────────┘      └──────────────────┘      └─────────────┘
                            │
                     添加 HMAC 签名
                     session-id
                     timestamp
```

1. **OAuth 流程**：用户通过手机号登录 iFlow，获取 API key
2. **本地代理**：插件启动本地 HTTP 代理服务器（默认端口 18790）
3. **签名生成**：代理为每个请求自动添加 HMAC-SHA256 签名
4. **OpenAI 兼容**：代理提供标准 OpenAI API 接口，支持流式输出

## 开发

```bash
# 安装依赖
npm install

# 类型检查
npm run typecheck

# 格式化
npm run format
```

## License

MIT
