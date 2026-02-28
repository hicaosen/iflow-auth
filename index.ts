import type {
  OpenClawPluginApi,
  ProviderAuthContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createHmac, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { loginIflowOAuth, refreshIflowCredentials } from "./oauth.js";

const PROVIDER_ID = "iflow";
const PROVIDER_LABEL = "iFlow";
const IFLOW_API_BASE = "https://apis.iflow.cn/v1";

// 插件 HTTP 路径前缀（简化）
const HTTP_PATH_PREFIX = "/iflow/v1";

// HMAC-SHA256 签名 for iFlow API
function generateSignature(sessionId: string, timestampMs: number, apiKey: string): string {
  return createHmac("sha256", apiKey).update(`iFlow-Cli:${sessionId}:${timestampMs}`).digest("hex");
}

// 基于第一条用户消息生成确定性的 session id
// 格式: session-{uuid}，其中 uuid 由消息内容哈希生成
function generateSessionIdFromMessages(messages: unknown[]): string {
  // 查找第一条用户消息
  const firstUserMsg = messages.find((m): m is Record<string, unknown> => {
    if (!m || typeof m !== "object") return false;
    return "role" in m && m.role === "user";
  });

  if (!firstUserMsg) {
    // 没有用户消息，使用随机 UUID
    return `session-${randomUUID()}`;
  }

  // 提取消息内容
  let content = "";
  const msgContent = firstUserMsg["content"];
  if (typeof msgContent === "string") {
    content = msgContent;
  } else if (Array.isArray(msgContent)) {
    const textPart = msgContent.find(
      (p): p is { type: string; text: string } =>
        p && typeof p === "object" && "type" in p && p.type === "text" && "text" in p
    );
    content = textPart?.text ?? "";
  }

  if (!content) {
    return `session-${randomUUID()}`;
  }

  // SHA-256 哈希后格式化为 UUID 格式
  const hash = createHmac("sha256", "iflow-session")
    .update(content)
    .digest("hex");

  // 格式化为 UUID: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
  const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;

  return `session-${uuid}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function isIFlowError(body: string): { isError: boolean; status?: number; message?: string } {
  try {
    const data = JSON.parse(body) as { status?: string; msg?: string; body?: unknown };
    if (data.status && data.msg && data.body === null) {
      return {
        isError: true,
        status: parseInt(data.status, 10) || 500,
        message: data.msg,
      };
    }
  } catch {
    // Not JSON, not an error
  }
  return { isError: false };
}

// 存储 API key（OAuth 成功后设置）
let currentApiKey: string | null = null;

// HTTP Route Handler: 只处理 /iflow/v1/* 路径
async function httpRouteHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const apiKey = currentApiKey;
  if (!apiKey) {
    res.statusCode = 401;
    res.end(JSON.stringify({ error: { message: "iFlow not authenticated" } }));
    return;
  }

  const url = req.url ?? "";
  const body = await readBody(req);

  // 解析请求体以提取 messages 和 stream 标志
  let messages: unknown[] = [];
  let isStream = false;
  try {
    const parsed = JSON.parse(body) as { messages?: unknown[]; stream?: boolean };
    messages = parsed.messages ?? [];
    isStream = parsed.stream === true;
  } catch {
    // 忽略解析错误
  }

  // 从 Authorization header 提取 API key，或使用 OAuth 的 apiKey
  const authHeader = req.headers["authorization"] ?? "";
  const requestApiKey = authHeader.replace(/^Bearer\s+/i, "") || apiKey;

  // 基于第一条用户消息生成确定性的 session id
  const sessionId = generateSessionIdFromMessages(messages);
  const timestampMs = Date.now();
  const targetPath = url.slice(HTTP_PATH_PREFIX.length) || "/chat/completions";
  const targetUrl = `${IFLOW_API_BASE}${targetPath}`;

  // iFlow 需要的签名头
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "iFlow-Cli",
    "session-id": sessionId,
    "x-iflow-signature": generateSignature(sessionId, timestampMs, requestApiKey),
    "x-iflow-timestamp": String(timestampMs),
    Authorization: `Bearer ${requestApiKey}`,
  };

  try {
    // 转发请求到 iFlow API
    const response = await fetch(targetUrl, {
      method: req.method ?? "POST",
      headers,
      body,
    });

    // 检查 iFlow 特有错误格式（非流式响应）
    if (!isStream) {
      const responseText = await response.text();
      const err = isIFlowError(responseText);
      if (err.isError) {
        res.statusCode = err.status === 434 ? 401 : (err.status ?? 500);
        res.end(JSON.stringify({ error: { message: err.message, type: "api_error" } }));
        return;
      }

      // 透明转发非流式响应
      res.statusCode = response.status;
      response.headers.forEach((v, k) => {
        if (!["transfer-encoding", "content-encoding", "connection"].includes(k.toLowerCase())) {
          res.setHeader(k, v);
        }
      });
      res.end(responseText);
      return;
    }

    // 流式响应 (SSE)
    if (!response.body) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: { message: "No response body" } }));
      return;
    }

    // 设置 SSE 响应头
    res.statusCode = response.status;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    // 流式转发
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        res.write(chunk);
      }
      res.end();
    } catch (readError) {
      // 客户端断开连接
      if (readError instanceof Error && readError.name === "AbortError") {
        return;
      }
      throw readError;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.statusCode = 500;
    res.end(JSON.stringify({ error: { message, type: "proxy_error" } }));
  }
};

function buildModel(params: {
  id: string;
  name: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}) {
  return {
    id: params.id,
    name: params.name,
    reasoning: params.reasoning ?? false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: params.contextWindow ?? 128000,
    maxTokens: params.maxTokens ?? 8192,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "zai" as const,
    },
  };
}

// 模型定义对齐 pi-ai: packages/ai/src/models.generated.ts
const MODELS = [
  buildModel({ id: "deepseek-v3.2", name: "DeepSeek-V3.2", reasoning: true, contextWindow: 128000, maxTokens: 64000 }),
  buildModel({ id: "glm-4.7", name: "GLM-4.7", reasoning: true, contextWindow: 200000, maxTokens: 32000 }),
  buildModel({ id: "glm-5", name: "GLM-5", reasoning: true, contextWindow: 170000, maxTokens: 32000 }),
  buildModel({ id: "iFlow-ROME-30BA3B", name: "iFlow-ROME-30BA3B", reasoning: false, contextWindow: 256000, maxTokens: 64000 }),
  buildModel({ id: "kimi-k2-0905", name: "Kimi-K2-0905", reasoning: true, contextWindow: 256000, maxTokens: 32000 }),
  buildModel({ id: "kimi-k2-thinking", name: "Kimi-K2-Thinking", reasoning: true, contextWindow: 256000, maxTokens: 32000 }),
  buildModel({ id: "kimi-k2.5", name: "Kimi K2.5", reasoning: true, contextWindow: 262144, maxTokens: 32768 }),
  buildModel({ id: "minimax-m2.5", name: "MiniMax-M2.5", reasoning: false, contextWindow: 128000, maxTokens: 64000 }),
  buildModel({ id: "qwen3-coder-plus", name: "Qwen3-Coder-Plus", reasoning: false, contextWindow: 256000, maxTokens: 64000 }),
];

const iflowAuthPlugin = {
  id: "iflow-auth",
  name: "iFlow Auth",
  description: "OAuth flow for iFlow models",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    // 注册 HTTP route 到 OpenClaw Gateway（只处理 /plugins/iflow-auth/v1/* 路径）
    api.registerHttpRoute({
      path: HTTP_PATH_PREFIX,
      handler: httpRouteHandler,
    });

    api.registerProvider({
      id: PROVIDER_ID,
      label: PROVIDER_LABEL,
      docsPath: "/providers/iflow",
      aliases: ["iflow"],
      auth: [
        {
          id: "oauth",
          label: "iFlow OAuth",
          hint: "Login with phone number",
          kind: "device_code",
          run: async (ctx: ProviderAuthContext): Promise<ProviderAuthResult> => {
            const progress = ctx.prompter.progress("Starting iFlow OAuth...");
            try {
              const result = await loginIflowOAuth({
                openUrl: ctx.openUrl,
                note: ctx.prompter.note,
                progress,
                promptCode: async () => {
                  return await ctx.prompter.text({
                    message: "Enter authorization code:",
                    placeholder: "code",
                    validate: (v) => (!v ? "Code is required" : undefined),
                  });
                },
              });

              progress.stop("iFlow OAuth complete");

              if (result.userName) {
                await ctx.prompter.note(`Logged in as ${result.userName}`, "iFlow");
              }

              // 存储 API key 供 HTTP handler 使用
              currentApiKey = result.apiKey;

              // baseUrl 使用 Gateway 默认端口 18789
              // 如果用户修改了 Gateway 端口，需设置 OPENCLAW_GATEWAY_PORT 环境变量后重新登录
              const gatewayPort = process.env["OPENCLAW_GATEWAY_PORT"] ?? "18789";
              const baseUrl = `http://127.0.0.1:${gatewayPort}/iflow/v1`;

              const profileId = `${PROVIDER_ID}:default`;

              return {
                profiles: [
                  {
                    profileId,
                    credential: {
                      type: "oauth",
                      provider: PROVIDER_ID,
                      access: result.apiKey,
                      refresh: result.refresh,
                      expires: result.expires,
                    },
                  },
                ],
                configPatch: {
                  models: {
                    providers: {
                      [PROVIDER_ID]: {
                        baseUrl,
                        apiKey: result.apiKey,
                        api: "openai-completions",
                        models: MODELS,
                      },
                    },
                  },
                  agents: {
                    defaults: {
                      models: Object.fromEntries(
                        MODELS.map((m) => [
                          `${PROVIDER_ID}/${m.id}`,
                          { alias: m.id.toLowerCase().replace(/[^a-z0-9]/g, "-") },
                        ]),
                      ),
                    },
                  },
                },
                defaultModel: `${PROVIDER_ID}/glm-5`,
                notes: [
                  `API key: ${result.apiKey.substring(0, 10)}...`,
                  `Proxy: ${baseUrl}`,
                  "If you change the Gateway port, set OPENCLAW_GATEWAY_PORT and re-login.",
                ],
              };
            } catch (err) {
              const errorMsg = err instanceof Error ? err.message : String(err);
              progress.stop(`iFlow OAuth failed: ${errorMsg}`);
              throw err;
            }
          },
        },
      ],
      formatApiKey: (c): string => {
        if (c.type === "oauth") {
          return c.access;
        }
        if (c.type === "api_key" && c.key) {
          return c.key;
        }
        if (c.type === "token") {
          return c.token;
        }
        throw new Error("Invalid credential type");
      },
      refreshOAuth: async (cred) => {
        const result = await refreshIflowCredentials({
          access: cred.access,
          refresh: cred.refresh,
          expires: cred.expires,
        });
        // 更新存储的 API key
        currentApiKey = result.apiKey;
        return {
          type: "oauth",
          provider: PROVIDER_ID,
          access: result.apiKey,
          refresh: result.refresh,
          expires: result.expires,
        };
      },
    });
  },
};

export default iflowAuthPlugin;
