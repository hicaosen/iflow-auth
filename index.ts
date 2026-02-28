import type {
  OpenClawPluginApi,
  ProviderAuthContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import OpenAI from "openai";
import { loginIflowOAuth, refreshIflowCredentials } from "./oauth.js";

const PROVIDER_ID = "iflow";
const PROVIDER_LABEL = "iFlow";
const IFLOW_API_BASE = "https://apis.iflow.cn/v1";
const IFLOW_USER_AGENT = "iFlow-Cli";
const HTTP_PATH_PREFIX = "/iflow/v1";

// HMAC-SHA256 签名 for iFlow API
function generateSignature(sessionId: string, timestampMs: number, apiKey: string): string {
  return createHmac("sha256", apiKey).update(`${IFLOW_USER_AGENT}:${sessionId}:${timestampMs}`).digest("hex");
}

// 基于第一条用户消息生成确定性的 session id
function generateSessionIdFromMessages(messages: unknown[]): string {
  const firstUserMsg = messages.find((m): m is Record<string, unknown> => {
    if (!m || typeof m !== "object") return false;
    return "role" in m && m.role === "user";
  });

  if (!firstUserMsg) {
    return `session-${randomUUID()}`;
  }

  let content = "";
  const msgContent = firstUserMsg["content"];
  if (typeof msgContent === "string") {
    content = msgContent;
  } else if (Array.isArray(msgContent)) {
    const textPart = msgContent.find(
      (p): p is { type: string; text: string } =>
        p && typeof p === "object" && p.type === "text" && "text" in p
    );
    content = textPart?.text ?? "";
  }

  if (!content) {
    return `session-${randomUUID()}`;
  }

  const hash = createHash("sha256").update(content).digest("hex");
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

function extractApiKey(req: IncomingMessage): string | null {
  const authHeader = req.headers["authorization"] ?? "";
  return authHeader.replace(/^Bearer\s+/i, "") || null;
}

// HTTP Route Handler: 使用 OpenAI SDK 转发请求
async function httpRouteHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const apiKey = extractApiKey(req);
  if (!apiKey) {
    res.statusCode = 401;
    res.end(JSON.stringify({ error: { message: "Missing API key" } }));
    return;
  }

  const body = await readBody(req);

  let parsedBody: Record<string, unknown> = {};
  try {
    parsedBody = JSON.parse(body) as Record<string, unknown>;
  } catch {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "Invalid JSON body" } }));
    return;
  }

  const messages = (parsedBody["messages"] as unknown[]) ?? [];
  const sessionId = generateSessionIdFromMessages(messages);
  const timestampMs = Date.now();

  // 创建 OpenAI 客户端，添加 iFlow 签名头
  const client = new OpenAI({
    apiKey,
    baseURL: IFLOW_API_BASE,
    dangerouslyAllowBrowser: true,
    defaultHeaders: {
      "User-Agent": IFLOW_USER_AGENT,
      "session-id": sessionId,
      "x-iflow-signature": generateSignature(sessionId, timestampMs, apiKey),
      "x-iflow-timestamp": String(timestampMs),
    },
  });

  const isStream = parsedBody["stream"] === true;

  try {
    // 使用 OpenAI SDK 发起请求
    const stream = await client.chat.completions.create({
      model: parsedBody["model"] as string,
      messages: parsedBody["messages"] as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      stream: isStream,
      ...(parsedBody["temperature"] !== undefined ? { temperature: parsedBody["temperature"] as number } : {}),
      ...(parsedBody["max_tokens"] !== undefined ? { max_tokens: parsedBody["max_tokens"] as number } : {}),
      ...(parsedBody["top_p"] !== undefined ? { top_p: parsedBody["top_p"] as number } : {}),
      // 透传其他 iFlow 特有参数
      ...Object.fromEntries(
        Object.entries(parsedBody).filter(([k]) =>
          !["model", "messages", "stream", "temperature", "max_tokens", "top_p"].includes(k)
        )
      ),
    } as OpenAI.Chat.Completions.ChatCompletionCreateParams);

    if (isStream) {
      // 流式响应
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");

      for await (const chunk of stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>) {
        const data = JSON.stringify(chunk);
        res.write(`data: ${data}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      // 非流式响应
      const completion = stream as OpenAI.Chat.Completions.ChatCompletion;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(completion));
    }
  } catch (error) {
    if (error instanceof OpenAI.APIError) {
      res.statusCode = error.status ?? 500;
      res.end(JSON.stringify({
        error: {
          message: error.message,
          type: error.name,
          code: error.code,
        }
      }));
    } else {
      const message = error instanceof Error ? error.message : String(error);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: { message, type: "proxy_error" } }));
    }
  }
}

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

              const gatewayPort = process.env["OPENCLAW_GATEWAY_PORT"] ?? "18789";
              const baseUrl = `http://127.0.0.1:${gatewayPort}/iflow/v1`;

              return {
                profiles: [
                  {
                    profileId: `${PROVIDER_ID}:default`,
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
        if (c.type === "oauth") return c.access;
        if (c.type === "api_key" && c.key) return c.key;
        if (c.type === "token") return c.token;
        throw new Error("Invalid credential type");
      },
      refreshOAuth: async (cred) => {
        const result = await refreshIflowCredentials({
          access: cred.access,
          refresh: cred.refresh,
          expires: cred.expires,
        });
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
