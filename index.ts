import * as crypto from "crypto";
import * as http from "node:http";
import * as fs from "node:fs";
import {
  emptyPluginConfigSchema,
  type OpenClawPluginApi,
  type ProviderAuthContext,
  type ProviderAuthResult,
  type OAuthCredential,
} from "openclaw/plugin-sdk";
import { loginIflowPortalOAuth, refreshIflowCredentials } from "./oauth.js";

const LOG_FILE = "/tmp/iflow-proxy.log";
function log(msg: string) { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`); }

const PROVIDER_ID = "iflow-portal";
const IFLOW_API_BASE = "https://apis.iflow.cn/v1";
const PROXY_PATH_PREFIX = "/plugins/iflow-portal-auth/v1";

function generateSignature(sessionId: string, timestampMs: number, apiKey: string): string {
  return crypto.createHmac("sha256", apiKey).update(`iFlow-Cli:${sessionId}:${timestampMs}`, "utf8").digest("hex");
}

function generateSessionIdFromMessages(messages: any[]): string {
  const firstUserMsg = messages.find((m: any) => m.role === "user");
  if (!firstUserMsg) return `session-${crypto.randomUUID()}`;
  let content = typeof firstUserMsg.content === "string" ? firstUserMsg.content 
    : Array.isArray(firstUserMsg.content) ? (firstUserMsg.content.find((p: any) => p.type === "text")?.text || "") : "";
  return `session-${crypto.createHash("sha256").update(content + String(firstUserMsg.timestamp || "openclaw")).digest("hex").slice(0, 32)}`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function isIFlowError(body: string): { isError: boolean; status?: number; message?: string } {
  try {
    const data = JSON.parse(body);
    if (data.status && data.msg && data.body === null) return { isError: true, status: parseInt(data.status) || 500, message: data.msg };
  } catch {}
  return { isError: false };
}

function formatSSEChunk(jsonStr: string): string | null {
  if (!jsonStr || jsonStr === "[DONE]") return "data: [DONE]\n\n";
  try { const data = JSON.parse(jsonStr); delete data.extend_fields; return `data: ${JSON.stringify(data)}\n\n`; } catch { return null; }
}

async function handleProxyRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const url = req.url || "";
  if (!url.startsWith(PROXY_PATH_PREFIX)) return false;

  log(`========== REQUEST ==========`);
  log(`URL: ${url}`);
  try {
    const body = await readBody(req);
    log(`Body: ${body.substring(0, 200)}...`);
    
    let parsedBody: any = {};
    try { parsedBody = JSON.parse(body); } catch {}

    const apiKey = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
    log(`Auth: ${apiKey.substring(0, 20)}...`);
    
    if (!apiKey) { res.statusCode = 401; res.end(JSON.stringify({ error: { message: "Missing auth" } })); return true; }

    const sessionId = generateSessionIdFromMessages(parsedBody.messages || []);
    const timestampMs = Date.now();
    const targetUrl = `${IFLOW_API_BASE}${url.slice(PROXY_PATH_PREFIX.length) || "/chat/completions"}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json", "User-Agent": "iFlow-Cli", "session-id": sessionId,
      "x-iflow-signature": generateSignature(sessionId, timestampMs, apiKey),
      "x-iflow-timestamp": String(timestampMs), "Authorization": `Bearer ${apiKey}`,
    };

    const start = Date.now();
    const response = await fetch(targetUrl, { method: "POST", headers, body });
    log(`Response status: ${response.status} (${Date.now() - start}ms)`);

    const responseText = await response.text();
    log(`Response body (${responseText.length}b): ${responseText.substring(0, 500)}`);
    
    const err = isIFlowError(responseText);
    if (err.isError) {
      log(`iFlow error: ${err.message}`);
      res.statusCode = err.status === 434 ? 401 : err.status || 500;
      res.end(JSON.stringify({ error: { message: err.message, type: "api_error" } }));
      return true;
    }

    res.statusCode = response.status;
    response.headers.forEach((v, k) => { if (!["transfer-encoding", "content-encoding"].includes(k.toLowerCase())) res.setHeader(k, v); });

    const isStream = parsedBody.stream === true;
    
    if (isStream) {
      log("Processing stream...");
      let chunkCount = 0;
      let contentLen = 0;
      for (const line of responseText.split("\n")) {
        const t = line.trim();
        if (!t || !t.startsWith("data:")) continue;
        chunkCount++;
        const js = t.slice(5).trim();
        const f = formatSSEChunk(js);
        if (f) {
          res.write(f);
          if (js !== "[DONE]") {
            try { contentLen += (JSON.parse(js).choices?.[0]?.delta?.content || "").length; } catch {}
          }
        }
      }
      res.write("data: [DONE]\n\n");
      log(`Streamed ${chunkCount} chunks, ${contentLen} content chars`);
    } else {
      res.write(responseText);
      try {
        const respData = JSON.parse(responseText);
        log(`Non-stream content: ${respData.choices?.[0]?.message?.content?.substring(0, 100)}`);
      } catch {}
    }
    res.end();
    log(`========== DONE ==========`);
    return true;
  } catch (error) {
    log(`ERROR: ${error}`);
    res.statusCode = 500; res.end(JSON.stringify({ error: { message: String(error) } }));
    return true;
  }
}

function buildModel(p: { id: string; name: string; reasoning?: boolean; contextWindow?: number; maxTokens?: number }) {
  return { id: p.id, name: p.name, reasoning: p.reasoning ?? false, input: ["text" as const, "image" as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: p.contextWindow ?? 128000, maxTokens: p.maxTokens ?? 8192 };
}

const MODELS = [
  buildModel({ id: "deepseek-v3.2", name: "DeepSeek V3.2", reasoning: true, contextWindow: 128000, maxTokens: 64000 }),
  buildModel({ id: "glm-4.7", name: "GLM-4.7", reasoning: true, contextWindow: 200000, maxTokens: 32000 }),
  buildModel({ id: "glm-5", name: "GLM-5", reasoning: true, contextWindow: 170000, maxTokens: 32000 }),
  buildModel({ id: "iFlow-ROME-30BA3B", name: "iFlow ROME 30B", contextWindow: 256000, maxTokens: 64000 }),
  buildModel({ id: "kimi-k2-0905", name: "Kimi K2 0905", contextWindow: 256000, maxTokens: 32000 }),
  buildModel({ id: "kimi-k2-thinking", name: "Kimi K2 Thinking", reasoning: true, contextWindow: 256000, maxTokens: 32000 }),
  buildModel({ id: "kimi-k2.5", name: "Kimi K2.5", reasoning: true, contextWindow: 262144, maxTokens: 32768 }),
  buildModel({ id: "minimax-m2.5", name: "MiniMax M2.5", contextWindow: 128000, maxTokens: 64000 }),
  buildModel({ id: "qwen3-coder-plus", name: "Qwen3 Coder Plus", contextWindow: 256000, maxTokens: 64000 }),
];

async function createOAuthHandler(ctx: ProviderAuthContext): Promise<ProviderAuthResult> {
  const progress = ctx.prompter.progress("Starting iFlow OAuth...");
  try {
    const result = await loginIflowPortalOAuth({ openUrl: ctx.openUrl, note: ctx.prompter.note, progress, promptCode: async () => await ctx.prompter.text({ message: "Enter code:", placeholder: "code", validate: v => !v ? "Required" : undefined }) });
    progress.stop("Done");
    if (result.userName) await ctx.prompter.note(`Logged in as ${result.userName}`, "iFlow");
    const port = process.env.OPENCLAW_GATEWAY_PORT || "18789";
    return {
      profiles: [{ profileId: `${PROVIDER_ID}:default`, credential: { type: "oauth", provider: PROVIDER_ID, access: result.apiKey, refresh: result.refresh, expires: result.expires, apiKey: result.apiKey } as OAuthCredential & { apiKey: string } }],
      configPatch: { models: { providers: { [PROVIDER_ID]: { baseUrl: `http://127.0.0.1:${port}${PROXY_PATH_PREFIX}`, apiKey: result.apiKey, api: "openai-completions", models: MODELS } } }, agents: { defaults: { models: Object.fromEntries(MODELS.map(m => [`${PROVIDER_ID}/${m.id}`, { alias: m.id.toLowerCase().replace(/[^a-z0-9]/g, "-") }])) } } },
      defaultModel: `${PROVIDER_ID}/glm-5`, notes: [`Key: ${result.apiKey.substring(0, 10)}...`],
    };
  } catch (err) { progress.stop(`Failed: ${err}`); throw err; }
}

async function refreshOAuth(cred: OAuthCredential): Promise<OAuthCredential> {
  const r = await refreshIflowCredentials({ access: cred.access, refresh: cred.refresh, expires: cred.expires, apiKey: (cred as any).apiKey || "" });
  return { type: "oauth", provider: PROVIDER_ID, access: r.apiKey, refresh: r.refresh, expires: r.expires, apiKey: r.apiKey } as OAuthCredential & { apiKey: string };
}

const iflowPortalPlugin = {
  id: "iflow-portal-auth", name: "iFlow OAuth", description: "iFlow OAuth proxy", configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    api.registerHttpHandler(handleProxyRequest);
    api.registerProvider({ id: PROVIDER_ID, label: "iFlow", docsPath: "/providers/iflow", aliases: ["iflow"], auth: [{ id: "oauth", label: "OAuth", hint: "Login", kind: "device_code", run: createOAuthHandler }], formatApiKey: c => (c as any).apiKey || c.access, refreshOAuth });
  },
};

export default iflowPortalPlugin;
