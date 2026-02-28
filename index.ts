import type {
  OpenClawPluginApi,
  PluginLogger,
  ProviderAuthContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import OpenAI from "openai";
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  getUserInfo,
  refreshIflowToken,
} from "./oauth.js";

// ============================================================================
// 常量
// ============================================================================

export const PROVIDER_ID = "iflow";
export const PROVIDER_LABEL = "iFlow";
export const IFLOW_API_BASE = "https://apis.iflow.cn/v1";
export const IFLOW_USER_AGENT = "iFlow-Cli";
export const HTTP_PATH_PREFIX = "/iflow/v1";

// ============================================================================
// 纯函数（导出用于测试）
// ============================================================================

/**
 * 生成 iFlow API 签名
 * HMAC-SHA256(apiKey, "iFlow-Cli:{sessionId}:{timestampMs}")
 */
export function generateSignature(
  sessionId: string,
  timestampMs: number,
  apiKey: string,
): string {
  return createHmac("sha256", apiKey)
    .update(`${IFLOW_USER_AGENT}:${sessionId}:${timestampMs}`)
    .digest("hex");
}

/**
 * 从消息列表提取第一条用户消息的内容
 */
export function extractFirstUserContent(messages: unknown[]): string | null {
  const firstUserMsg = messages.find((m): m is Record<string, unknown> => {
    if (!m || typeof m !== "object") return false;
    return "role" in m && m.role === "user";
  });

  if (!firstUserMsg) return null;

  const msgContent = firstUserMsg["content"];
  if (typeof msgContent === "string") {
    return msgContent;
  }

  if (Array.isArray(msgContent)) {
    const textPart = msgContent.find(
      (p): p is { type: string; text: string } =>
        p && typeof p === "object" && p.type === "text" && "text" in p,
    );
    return textPart?.text ?? null;
  }

  return null;
}

/**
 * 基于内容生成确定性的 UUID 格式字符串
 */
export function contentToUuid(content: string): string {
  const hash = createHash("sha256").update(content).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

/**
 * 基于第一条用户消息生成确定性的 session id
 * 格式: session-{uuid}
 */
export function generateSessionIdFromMessages(
  messages: unknown[],
  fallbackRandom?: () => string,
): string {
  const content = extractFirstUserContent(messages);

  if (!content) {
    // 没有用户消息，使用随机 UUID
    const uuid = fallbackRandom ? fallbackRandom() : randomUUID();
    return `session-${uuid}`;
  }

  return `session-${contentToUuid(content)}`;
}

/**
 * 从请求头提取 API key
 */
export function extractApiKey(headers: Record<string, string | string[] | undefined>): string | null {
  const authHeader = headers["authorization"];
  if (!authHeader) return null;
  const header = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!header) return null;
  const key = header.replace(/^Bearer\s+/i, "");
  return key || null;
}

/**
 * 解析请求体为 JSON
 */
export function parseRequestBody(body: string): {
  success: true;
  data: Record<string, unknown>;
} | {
  success: false;
  error: string;
} {
  try {
    const data = JSON.parse(body) as Record<string, unknown>;
    return { success: true, data };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Invalid JSON" };
  }
}

/**
 * 构建 OpenAI 客户端配置
 */
export function buildOpenAIConfig(params: {
  apiKey: string;
  sessionId: string;
  timestampMs: number;
}): OpenAI {
  return new OpenAI({
    apiKey: params.apiKey,
    baseURL: IFLOW_API_BASE,
    dangerouslyAllowBrowser: true,
    defaultHeaders: {
      "user-agent": IFLOW_USER_AGENT,
      "session-id": params.sessionId,
      "x-iflow-signature": generateSignature(
        params.sessionId,
        params.timestampMs,
        params.apiKey,
      ),
      "x-iflow-timestamp": String(params.timestampMs),
    },
  });
}

/**
 * 构建模型定义
 */
export function buildModel(params: {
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

// ============================================================================
// 模型定义
// ============================================================================

export const MODELS = [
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

// ============================================================================
// HTTP 处理
// ============================================================================

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

/**
 * 创建 HTTP Handler
 */
function createHttpHandler(logger: PluginLogger) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = req.url ?? "";

    // 检查路径前缀
    if (!url.startsWith(HTTP_PATH_PREFIX)) {
      return false;
    }

    // 立即打印，确认 handler 被调用
    logger.info?.(`iflow-auth: handler invoked for ${req.method} ${url}`);

    const method = req.method ?? "POST";
    const path = url.slice(HTTP_PATH_PREFIX.length) || "/";
    const apiKey = extractApiKey(req.headers);

    if (!apiKey) {
      logger.warn?.(`iflow-auth: missing API key for ${method} ${path}`);
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: "Missing API key" } }));
      return true;
    }

    // Log API key prefix for debugging
    logger.debug?.(`iflow-auth: API key prefix=${apiKey.slice(0, 10)}... length=${apiKey.length}`);
    logger.debug?.(`iflow-auth: ${method} ${path}`);

    const body = await readBody(req);
    const parsed = parseRequestBody(body);

    if (!parsed.success) {
      logger.warn?.(`iflow-auth: invalid JSON body: ${parsed.error}`);
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: parsed.error } }));
      return true;
    }

    const messages = (parsed.data["messages"] as unknown[]) ?? [];
    const model = parsed.data["model"] as string | undefined;
    const sessionId = generateSessionIdFromMessages(messages);
    const timestampMs = Date.now();

    logger.debug?.(`iflow-auth: model=${model} sessionId=${sessionId}`);

    const isStream = parsed.data["stream"] === true;

    // 构建请求参数，透传额外参数
    // 过滤掉 iFlow 不支持的参数
    const unsupportedParams = ["store", "max_completion_tokens"];
    const extraParams = Object.fromEntries(
      Object.entries(parsed.data).filter(
        ([k]) =>
          !["model", "messages", "stream", "temperature", "max_tokens", "top_p", ...unsupportedParams].includes(k),
      ),
    );

    // 转换 thinking 参数为 iFlow 格式
    // OpenClaw 可能传递 thinking: true/false 或 thinking: "low"/"medium"/"high"
    // iFlow 需要 thinking: { type: "enabled" | "disabled" }
    const thinkingParam = extraParams["thinking"];
    if (thinkingParam !== undefined) {
      if (typeof thinkingParam === "boolean") {
        extraParams["thinking"] = { type: thinkingParam ? "enabled" : "disabled" };
      } else if (typeof thinkingParam === "string") {
        // "low", "medium", "high" 等都视为启用 thinking
        extraParams["thinking"] = { type: "enabled" };
      }
      // 如果已经是 { type: "enabled" | "disabled" } 格式，保持不变
    }

    const requestParams: OpenAI.Chat.Completions.ChatCompletionCreateParams = {
      model: parsed.data["model"] as string,
      messages: parsed.data["messages"] as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      stream: isStream,
      ...(parsed.data["temperature"] !== undefined
        ? { temperature: parsed.data["temperature"] as number }
        : {}),
      ...(parsed.data["max_tokens"] !== undefined
        ? { max_tokens: parsed.data["max_tokens"] as number }
        : {}),
      ...(parsed.data["top_p"] !== undefined
        ? { top_p: parsed.data["top_p"] as number }
        : {}),
      ...extraParams,
    } as OpenAI.Chat.Completions.ChatCompletionCreateParams;

    const extraKeys = Object.keys(extraParams);
    logger.debug?.(`iflow-auth: request model=${requestParams.model} stream=${isStream} messages=${requestParams.messages.length}${extraKeys.length ? ` extra=${extraKeys.join(",")}` : ""}`);

    // Log thinking param specifically
    if ("thinking" in extraParams) {
      logger.debug?.(`iflow-auth: thinking param: ${JSON.stringify(extraParams["thinking"])}`);
    }

    // Log full request body for debugging (truncated)
    const rawRequestBody = JSON.stringify(requestParams);
    logger.debug?.(`iflow-auth: request body length=${rawRequestBody.length}`);

    try {
      // 先用原始 fetch 检查响应
      const rawResponse = await fetch(`${IFLOW_API_BASE}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "user-agent": IFLOW_USER_AGENT,
          "session-id": sessionId,
          "x-iflow-signature": generateSignature(sessionId, timestampMs, apiKey),
          "x-iflow-timestamp": String(timestampMs),
          "Authorization": `Bearer ${apiKey}`,
        },
        body: rawRequestBody,
      });

      logger.debug?.(`iflow-auth: raw response status=${rawResponse.status} ok=${rawResponse.ok}`);

      if (!rawResponse.ok) {
        const errorBody = await rawResponse.text();
        logger.error?.(`iflow-auth: API error ${rawResponse.status}: ${errorBody.slice(0, 500)}`);
        res.statusCode = rawResponse.status;
        res.end(JSON.stringify({ error: { message: errorBody, status: rawResponse.status } }));
        return true;
      }

      // 流式响应直接转发
      if (isStream) {
        logger.debug?.(`iflow-auth: streaming response for ${sessionId}`);
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");

        if (!rawResponse.body) {
          logger.error?.(`iflow-auth: no response body`);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { message: "No response body" } }));
          return true;
        }

        const reader = rawResponse.body.getReader();
        const decoder = new TextDecoder();
        let chunkCount = 0;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value, { stream: true });
            chunkCount++;
            logger.debug?.(`iflow-auth: raw chunk ${chunkCount}: ${chunk.slice(0, 200)}...`);

            // 检查第一个 chunk 是否是 iFlow 错误格式
            if (chunkCount === 1) {
              const errorMatch = chunk.match(/^\s*\{"status":"(\d+)","msg":"([^"]+)"/);
              if (errorMatch) {
                const status = parseInt(errorMatch[1] ?? "500", 10);
                const msg = errorMatch[2] ?? "Unknown error";
                logger.error?.(`iflow-auth: iFlow error ${status}: ${msg}`);
                res.statusCode = status === 434 ? 401 : status;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { message: msg, status } }));
                return true;
              }
            }

            res.write(chunk);
          }
          logger.debug?.(`iflow-auth: stream done, ${chunkCount} chunks`);
          res.end();
        } catch (streamErr) {
          logger.error?.(`iflow-auth: stream error after ${chunkCount} chunks: ${String(streamErr)}`);
          throw streamErr;
        }
      } else {
        // 非流式响应
        const responseText = await rawResponse.text();
        logger.debug?.(`iflow-auth: completed ${sessionId}, response length=${responseText.length}`);
        res.setHeader("Content-Type", "application/json");
        res.end(responseText);
      }
    } catch (error) {
      if (error instanceof OpenAI.APIError) {
        logger.error?.(`iflow-auth: API error ${error.status}: ${error.message}`);
        res.statusCode = error.status ?? 500;
        res.end(
          JSON.stringify({
            error: {
              message: error.message,
              type: error.name,
              code: error.code,
            },
          }),
        );
      } else {
        const message = error instanceof Error ? error.message : String(error);
        logger.error?.(`iflow-auth: proxy error: ${message}`);
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message, type: "proxy_error" } }));
      }
    }

    return true;
  };
}

// ============================================================================
// 插件定义
// ============================================================================

const iflowAuthPlugin = {
  id: "iflow-auth",
  name: "iFlow Auth",
  description: "OAuth flow for iFlow models",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    api.logger.info("iflow-auth: plugin registered");

    // 注册 HTTP handler（处理 /iflow/v1/* 路径前缀）
    api.registerHttpHandler(createHttpHandler(api.logger));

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
              // 构建 OAuth URL
              const state = Buffer.from(randomUUID()).toString("base64url");
              const authorizationUrl = buildAuthorizationUrl(state);

              await ctx.openUrl(authorizationUrl);
              progress.update("Waiting for authorization code...");

              const code = await ctx.prompter.text({
                message: "Enter authorization code:",
                placeholder: "code",
                validate: (v) => (!v ? "Code is required" : undefined),
              });

              progress.update("Exchanging code for tokens...");
              const tokens = await exchangeCodeForTokens(code);

              progress.update("Getting user info...");
              const userInfo = await getUserInfo(tokens.accessToken);

              progress.stop("iFlow OAuth complete");

              api.logger.info?.(`iflow-auth: logged in as ${userInfo.userName ?? "unknown"}`);

              if (userInfo.userName) {
                await ctx.prompter.note(`Logged in as ${userInfo.userName}`, "iFlow");
              }

              const gatewayPort = process.env["OPENCLAW_GATEWAY_PORT"] ?? "18789";
              const baseUrl = `http://127.0.0.1:${gatewayPort}/iflow/v1`;

              api.logger.info?.(`iflow-auth: storing API key prefix=${userInfo.apiKey.substring(0, 10)}... length=${userInfo.apiKey.length}`);

              return {
                profiles: [
                  {
                    profileId: `${PROVIDER_ID}:default`,
                    credential: {
                      type: "oauth",
                      provider: PROVIDER_ID,
                      access: userInfo.apiKey,  // iFlow API key (used for requests)
                      refresh: tokens.refreshToken,
                      expires: Date.now() + tokens.expiresIn * 1000 - 5 * 60 * 1000,
                      // Store accessToken for refresh flow
                      accessToken: tokens.accessToken,
                    },
                  },
                ],
                configPatch: {
                  models: {
                    providers: {
                      [PROVIDER_ID]: {
                        baseUrl,
                        apiKey: userInfo.apiKey,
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
                  `API key: ${userInfo.apiKey.substring(0, 10)}...`,
                  `Proxy: ${baseUrl}`,
                ],
              };
            } catch (err) {
              const errorMsg = err instanceof Error ? err.message : String(err);
              api.logger.error?.(`iflow-auth: OAuth failed: ${errorMsg}`);
              progress.stop(`iFlow OAuth failed: ${errorMsg}`);
              throw err;
            }
          },
        },
      ],
      formatApiKey: (c): string => {
        if (c.type === "oauth") return c.access;
        if (c.type === "api_key" && c.key) return c.key;
        if (c.type === "token") return c.token;
        throw new Error("Invalid credential type");
      },
      refreshOAuth: async (cred) => {
        api.logger.info?.("iflow-auth: refreshing OAuth token");
        // Use stored refresh token to get new access token
        const tokens = await refreshIflowToken(cred.refresh);
        // Get new apiKey with new access token
        const newUserInfo = await getUserInfo(tokens.accessToken);
        return {
          type: "oauth",
          provider: PROVIDER_ID,
          access: newUserInfo.apiKey,  // New API key
          refresh: tokens.refreshToken,
          expires: Date.now() + tokens.expiresIn * 1000 - 5 * 60 * 1000,
          accessToken: tokens.accessToken,
        };
      },
    });
  },
};

export default iflowAuthPlugin;
