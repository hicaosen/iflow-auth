import type {
  OpenClawPluginApi,
  ProviderAuthContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { loginIflowOAuth, refreshIflowCredentials } from "./oauth.js";

const PROVIDER_ID = "iflow";
const PROVIDER_LABEL = "iFlow";
const IFLOW_API_BASE = "https://apis.iflow.cn/v1";

// Default proxy port (can be configured via environment variable)
const DEFAULT_PROXY_PORT = 18790;
const PROXY_PATH_PREFIX = "/v1";

// HMAC-SHA256 signature for iFlow API
function generateSignature(sessionId: string, timestampMs: number, apiKey: string): string {
  return createHmac("sha256", apiKey).update(`iFlow-Cli:${sessionId}:${timestampMs}`).digest("hex");
}

function generateSessionId(): string {
  return `session-${randomUUID()}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

interface IFlowErrorResponse {
  status?: string;
  msg?: string;
  body?: unknown;
}

function isIFlowError(body: string): { isError: boolean; status?: number; message?: string } {
  try {
    const data = JSON.parse(body) as IFlowErrorResponse;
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

function formatSSEChunk(jsonStr: string): string | null {
  if (!jsonStr || jsonStr === "[DONE]") {
    return "data: [DONE]\n\n";
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const data = JSON.parse(jsonStr);
    if (typeof data === "object" && data !== null) {
      delete (data as Record<string, unknown>)["extend_fields"];
    }
    return `data: ${JSON.stringify(data)}\n\n`;
  } catch {
    return null;
  }
}

interface ProxyServer {
  server: Server;
  port: number;
}

let proxyServer: ProxyServer | null = null;

async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  apiKey: string,
): Promise<void> {
  const url = req.url ?? "";
  const body = await readBody(req);

  let parsedBody: Record<string, unknown> = {};
  try {
    parsedBody = JSON.parse(body) as Record<string, unknown>;
  } catch {
    // Empty or invalid body
  }

  // Extract API key from Authorization header or use the one from OAuth
  const authHeader = req.headers["authorization"] ?? "";
  const requestApiKey = authHeader.replace(/^Bearer\s+/i, "") || apiKey;

  if (!requestApiKey) {
    res.statusCode = 401;
    res.end(JSON.stringify({ error: { message: "Missing API key" } }));
    return;
  }

  const sessionId = generateSessionId();
  const timestampMs = Date.now();
  const targetPath = url.startsWith(PROXY_PATH_PREFIX) ? url.slice(PROXY_PATH_PREFIX.length) : url;
  const targetUrl = `${IFLOW_API_BASE}${targetPath || "/chat/completions"}`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "iFlow-Cli",
    "session-id": sessionId,
    "x-iflow-signature": generateSignature(sessionId, timestampMs, requestApiKey),
    "x-iflow-timestamp": String(timestampMs),
    Authorization: `Bearer ${requestApiKey}`,
  };

  try {
    const response = await fetch(targetUrl, {
      method: req.method ?? "POST",
      headers,
      body,
    });

    const responseText = await response.text();

    // Check for iFlow-specific errors
    const err = isIFlowError(responseText);
    if (err.isError) {
      res.statusCode = err.status === 434 ? 401 : (err.status ?? 500);
      res.end(JSON.stringify({ error: { message: err.message, type: "api_error" } }));
      return;
    }

    // Forward response
    res.statusCode = response.status;
    response.headers.forEach((v, k) => {
      if (!["transfer-encoding", "content-encoding"].includes(k.toLowerCase())) {
        res.setHeader(k, v);
      }
    });

    const isStream = parsedBody["stream"] === true;

    if (isStream) {
      // Process SSE stream
      for (const line of responseText.split("\n")) {
        const t = line.trim();
        if (!t || !t.startsWith("data:")) continue;
        const js = t.slice(5).trim();
        const f = formatSSEChunk(js);
        if (f) {
          res.write(f);
        }
      }
      res.write("data: [DONE]\n\n");
    } else {
      res.write(responseText);
    }
    res.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.statusCode = 500;
    res.end(JSON.stringify({ error: { message, type: "proxy_error" } }));
  }
}

function startProxyServer(port: number, apiKey: string): Promise<ProxyServer> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      handleProxyRequest(req, res, apiKey).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message } }));
      });
    });

    server.on("error", reject);

    server.listen(port, () => {
      resolve({ server, port });
    });
  });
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
    input: ["text" as const, "image" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: params.contextWindow ?? 128000,
    maxTokens: params.maxTokens ?? 8192,
    // iFlow API 兼容性配置
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "openai" as const,
    },
  };
}

const MODELS = [
  buildModel({
    id: "deepseek-v3.2",
    name: "DeepSeek V3.2",
    reasoning: true,
    contextWindow: 128000,
    maxTokens: 64000,
  }),
  buildModel({
    id: "glm-4.7",
    name: "GLM-4.7",
    reasoning: true,
    contextWindow: 200000,
    maxTokens: 32000,
  }),
  buildModel({
    id: "glm-5",
    name: "GLM-5",
    reasoning: true,
    contextWindow: 170000,
    maxTokens: 32000,
  }),
  buildModel({
    id: "iFlow-ROME-30BA3B",
    name: "iFlow ROME 30B",
    contextWindow: 256000,
    maxTokens: 64000,
  }),
  buildModel({ id: "kimi-k2-0905", name: "Kimi K2 0905", contextWindow: 256000, maxTokens: 32000 }),
  buildModel({
    id: "kimi-k2-thinking",
    name: "Kimi K2 Thinking",
    reasoning: true,
    contextWindow: 256000,
    maxTokens: 32000,
  }),
  buildModel({
    id: "kimi-k2.5",
    name: "Kimi K2.5",
    reasoning: true,
    contextWindow: 262144,
    maxTokens: 32768,
  }),
  buildModel({ id: "minimax-m2.5", name: "MiniMax M2.5", contextWindow: 128000, maxTokens: 64000 }),
  buildModel({
    id: "qwen3-coder-plus",
    name: "Qwen3 Coder Plus",
    contextWindow: 256000,
    maxTokens: 64000,
  }),
];

const iflowAuthPlugin = {
  id: "iflow-auth",
  name: "iFlow Auth",
  description: "OAuth flow for iFlow models",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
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

              // Start proxy server if not already running
              const port =
                parseInt(process.env["IFLOW_PROXY_PORT"] ?? "", 10) || DEFAULT_PROXY_PORT;
              if (!proxyServer) {
                proxyServer = await startProxyServer(port, result.apiKey);
                api.logger.info(`iFlow proxy server started on port ${proxyServer.port}`);
              }

              const profileId = `${PROVIDER_ID}:default`;
              const baseUrl = `http://127.0.0.1:${proxyServer.port}${PROXY_PATH_PREFIX}`;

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
                  `Proxy running on http://127.0.0.1:${proxyServer.port}`,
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
        // Use access field as API key (we store apiKey in access)
        if (c.type === "oauth") {
          return c.access;
        }
        // Fallback for other credential types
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
        return {
          type: "oauth",
          provider: PROVIDER_ID,
          access: result.apiKey,
          refresh: result.refresh,
          expires: result.expires,
        };
      },
    });

    // Register background service for the proxy
    api.registerService({
      id: "iflow-proxy",
      start: async () => {
        // Proxy is started on-demand during OAuth
        api.logger.info("iFlow proxy service ready");
      },
      stop: async () => {
        if (proxyServer) {
          await new Promise<void>((resolve) => {
            proxyServer!.server.close(() => resolve());
          });
          proxyServer = null;
          api.logger.info("iFlow proxy server stopped");
        }
      },
    });
  },
};

export default iflowAuthPlugin;
