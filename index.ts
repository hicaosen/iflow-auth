import * as crypto from "crypto";
import * as http from "node:http";
import {
  emptyPluginConfigSchema,
  type OpenClawPluginApi,
  type ProviderAuthContext,
  type ProviderAuthResult,
  type OAuthCredential,
} from "openclaw/plugin-sdk";
import { loginIflowPortalOAuth, refreshIflowCredentials, type IflowOAuthToken } from "./oauth.js";

const PROVIDER_ID = "iflow-portal";
const PROVIDER_LABEL = "iFlow";
const DEFAULT_MODEL = "glm-5";
const IFLOW_USER_AGENT = "iFlow-Cli";
const IFLOW_API_BASE = "https://apis.iflow.cn/v1";
const PROXY_PATH_PREFIX = "/plugins/iflow-portal-auth/v1";

function modelRef(modelId: string): string {
  return `${PROVIDER_ID}/${modelId}`;
}

function generateSignature(sessionId: string, timestampMs: number, apiKey: string): string {
  const stringToSign = `${IFLOW_USER_AGENT}:${sessionId}:${timestampMs}`;
  return crypto.createHmac("sha256", apiKey).update(stringToSign, "utf8").digest("hex");
}

function generateSessionIdFromMessages(messages: any[]): string {
  const firstUserMsg = messages.find((m: any) => m.role === "user");
  if (!firstUserMsg) {
    return `session-${crypto.randomUUID()}`;
  }
  let content = "";
  if (typeof firstUserMsg.content === "string") {
    content = firstUserMsg.content;
  } else if (Array.isArray(firstUserMsg.content)) {
    const textPart = firstUserMsg.content.find((p: any) => p.type === "text");
    content = textPart?.text || "";
  }
  const timestamp = firstUserMsg.timestamp || firstUserMsg.created_at || "openclaw-session";
  const hash = crypto.createHash("sha256").update(content + String(timestamp)).digest("hex");
  return `session-${hash.slice(0, 32)}`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

/**
 * Normalize SSE chunk - convert reasoning_content to content, remove extend_fields
 * Returns properly formatted SSE line with double newline
 */
function normalizeSSEChunk(jsonStr: string): string | null {
  if (!jsonStr || jsonStr === "[DONE]") {
    return "data: [DONE]\n\n";
  }
  
  try {
    const data = JSON.parse(jsonStr);
    // Convert reasoning_content to content
    if (data.choices) {
      for (const choice of data.choices) {
        if (choice.delta?.reasoning_content) {
          choice.delta.content = choice.delta.reasoning_content;
          delete choice.delta.reasoning_content;
        }
      }
    }
    // Remove extend_fields to reduce noise
    delete data.extend_fields;
    return `data: ${JSON.stringify(data)}\n\n`;
  } catch (e) {
    return null;
  }
}

async function handleProxyRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const url = req.url || "";
  console.error(`[iflow-proxy] Request: ${req.method} ${url}`);
  
  if (!url.startsWith(PROXY_PATH_PREFIX)) {
    return false;
  }

  try {
    const body = await readBody(req);
    let parsedBody: any = {};
    try {
      parsedBody = JSON.parse(body);
    } catch {}

    const authHeader = req.headers["authorization"] || "";
    const apiKey = authHeader.replace(/^Bearer\s+/i, "");
    
    if (!apiKey) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Missing Authorization header" }));
      return true;
    }
    
    const messages = parsedBody.messages || [];
    const sessionId = generateSessionIdFromMessages(messages);
    const timestampMs = Date.now();
    const signature = generateSignature(sessionId, timestampMs, apiKey);

    const targetPath = url.slice(PROXY_PATH_PREFIX.length) || "/chat/completions";
    const targetUrl = `${IFLOW_API_BASE}${targetPath}`;
    
    console.error(`[iflow-proxy] Target: ${targetUrl}`);
    
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": IFLOW_USER_AGENT,
      "session-id": sessionId,
      "x-iflow-signature": signature,
      "x-iflow-timestamp": String(timestampMs),
      "Authorization": `Bearer ${apiKey}`,
    };

    const response = await fetch(targetUrl, {
      method: req.method || "POST",
      headers,
      body: body || undefined,
    });

    console.error(`[iflow-proxy] Response status: ${response.status}`);
    
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      const skipHeaders = ["transfer-encoding", "content-encoding"];
      if (!skipHeaders.includes(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });

    const isStream = parsedBody.stream === true;

    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        if (isStream) {
          // Process SSE - each chunk should end with \n\n
          buffer += decoder.decode(value, { stream: true });
          
          // iFlow uses single \n between data lines, we need \n\n
          // Split by lines and process each
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            
            if (trimmed.startsWith("data:")) {
              const jsonStr = trimmed.slice(5).trim();
              const normalized = normalizeSSEChunk(jsonStr);
              if (normalized) {
                res.write(normalized);
              }
            }
          }
        } else {
          res.write(value);
        }
      }
      
      // Handle remaining buffer
      if (buffer.trim() && isStream) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith("data:")) {
          const jsonStr = trimmed.slice(5).trim();
          const normalized = normalizeSSEChunk(jsonStr);
          if (normalized) {
            res.write(normalized);
          }
        }
      }
    }
    
    // iFlow doesn't send [DONE], add it for streaming
    if (isStream) {
      res.write("data: [DONE]\n\n");
    }

    res.end();
    console.error(`[iflow-proxy] Response sent`);
    return true;
  } catch (error) {
    console.error("[iflow-proxy] Error:", error);
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ 
      error: "iFlow proxy error", 
      message: error instanceof Error ? error.message : String(error) 
    }));
    return true;
  }
}

function buildModelDefinition(params: {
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
  };
}

const IFLOW_MODELS = [
  buildModelDefinition({ id: "deepseek-v3.2", name: "DeepSeek V3.2", reasoning: true, contextWindow: 128000, maxTokens: 64000 }),
  buildModelDefinition({ id: "glm-4.7", name: "GLM-4.7", reasoning: true, contextWindow: 200000, maxTokens: 32000 }),
  buildModelDefinition({ id: "glm-5", name: "GLM-5", reasoning: true, contextWindow: 170000, maxTokens: 32000 }),
  buildModelDefinition({ id: "iFlow-ROME-30BA3B", name: "iFlow ROME 30B", reasoning: false, contextWindow: 256000, maxTokens: 64000 }),
  buildModelDefinition({ id: "kimi-k2-0905", name: "Kimi K2 0905", reasoning: false, contextWindow: 256000, maxTokens: 32000 }),
  buildModelDefinition({ id: "kimi-k2-thinking", name: "Kimi K2 Thinking", reasoning: true, contextWindow: 256000, maxTokens: 32000 }),
  buildModelDefinition({ id: "kimi-k2.5", name: "Kimi K2.5", reasoning: true, contextWindow: 262144, maxTokens: 32768 }),
  buildModelDefinition({ id: "minimax-m2.5", name: "MiniMax M2.5", reasoning: false, contextWindow: 128000, maxTokens: 64000 }),
  buildModelDefinition({ id: "qwen3-coder-plus", name: "Qwen3 Coder Plus", reasoning: false, contextWindow: 256000, maxTokens: 64000 }),
];

async function createOAuthHandler(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  const progress = ctx.prompter.progress("Starting iFlow OAuth...");
  try {
    const result = await loginIflowPortalOAuth({
      openUrl: ctx.openUrl,
      note: ctx.prompter.note,
      progress,
      promptCode: async () => {
        return await ctx.prompter.text({
          message: "Enter the authorization code from iFlow:",
          placeholder: "Paste the code here",
          validate: (value) => {
            if (!value || value.trim().length === 0) return "Authorization code is required";
            return undefined;
          },
        });
      },
    });
    progress.stop("iFlow OAuth complete");
    if (result.userName) await ctx.prompter.note(`Logged in as ${result.userName}`, "iFlow OAuth");
    const profileId = `${PROVIDER_ID}:default`;
    const gatewayPort = process.env.OPENCLAW_GATEWAY_PORT || "18789";
    const proxyBaseUrl = `http://127.0.0.1:${gatewayPort}${PROXY_PATH_PREFIX}`;
    return {
      profiles: [{ profileId, credential: { type: "oauth" as const, provider: PROVIDER_ID, access: result.access, refresh: result.refresh, expires: result.expires, apiKey: result.apiKey } as OAuthCredential & { apiKey: string } }],
      configPatch: {
        models: { providers: { [PROVIDER_ID]: { baseUrl: proxyBaseUrl, apiKey: result.apiKey, api: "openai-completions", models: IFLOW_MODELS } } },
        agents: { defaults: { models: Object.fromEntries(IFLOW_MODELS.map((m) => [modelRef(m.id), { alias: m.id.toLowerCase().replace(/[^a-z0-9]/g, "-") }])) } },
      },
      defaultModel: modelRef(DEFAULT_MODEL),
      notes: ["iFlow OAuth tokens auto-refresh.", `Proxy URL: ${proxyBaseUrl}`, "Session ID from first message.", `API key: ${result.apiKey.substring(0, 10)}...`],
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    progress.stop(`iFlow OAuth failed: ${errorMsg}`);
    throw err;
  }
}

async function refreshOAuth(cred: OAuthCredential): Promise<OAuthCredential> {
  const iflowCred = cred as OAuthCredential & { apiKey?: string };
  const result = await refreshIflowCredentials({ access: cred.access, refresh: cred.refresh, expires: cred.expires, apiKey: iflowCred.apiKey || "" });
  return { type: "oauth", provider: PROVIDER_ID, access: result.access, refresh: result.refresh, expires: result.expires, apiKey: result.apiKey } as OAuthCredential & { apiKey: string };
}

function formatApiKey(cred: OAuthCredential): string {
  const iflowCred = cred as OAuthCredential & { apiKey?: string };
  return iflowCred.apiKey || cred.access;
}

const iflowPortalPlugin = {
  id: "iflow-portal-auth",
  name: "iFlow OAuth",
  description: "OAuth flow for iFlow models (iflow.cn) with signature proxy",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    api.registerHttpHandler(handleProxyRequest);
    api.registerProvider({ id: PROVIDER_ID, label: PROVIDER_LABEL, docsPath: "/providers/iflow", aliases: ["iflow"], auth: [{ id: "oauth", label: "iFlow OAuth", hint: "Login with phone number via iflow.cn", kind: "device_code", run: createOAuthHandler }], formatApiKey, refreshOAuth });
  },
};

export default iflowPortalPlugin;
