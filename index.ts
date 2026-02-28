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
export function generateSignature(sessionId: string, timestampMs: number, apiKey: string): string {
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
    const uuid = fallbackRandom ? fallbackRandom() : randomUUID();
    return `session-${uuid}`;
  }

  return `session-${contentToUuid(content)}`;
}

/**
 * 从请求头提取 API key
 */
export function extractApiKey(
  headers: Record<string, string | string[] | undefined>,
): string | null {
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
export function parseRequestBody(
  body: string,
): { success: true; data: Record<string, unknown> } | { success: false; error: string } {
  try {
    const data = JSON.parse(body) as Record<string, unknown>;
    return { success: true, data };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Invalid JSON" };
  }
}

// ============================================================================
// Thinking 参数处理
// ============================================================================

/**
 * Thinking 参数类型
 * 支持三种输入格式：
 * 1. boolean: true/false
 * 2. string: "off"/"low"/"medium"/"high"
 * 3. object: { type: "enabled"|"disabled", clear_thinking?: boolean }
 */
export type ThinkingParam = boolean | string | { type?: string; clear_thinking?: boolean };

/**
 * 标准化模型 ID
 */
export function normalizeModelId(modelId: string): string {
  return modelId.trim().toLowerCase();
}

/**
 * 判断 thinking 是否启用
 */
export function isThinkingEnabled(thinkingParam: unknown): boolean {
  if (thinkingParam === undefined) return false;
  if (typeof thinkingParam === "boolean") return thinkingParam;
  if (typeof thinkingParam === "string") return thinkingParam !== "off";
  if (typeof thinkingParam === "object" && thinkingParam !== null) {
    const obj = thinkingParam as { type?: string };
    return obj.type === "enabled";
  }
  return false;
}

/**
 * 检查 thinking 参数是否已经是正确的对象格式
 * 透明传递：如果格式正确，不需要转换
 */
export function isCorrectThinkingFormat(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const obj = input as Record<string, unknown>;
  return obj["type"] === "enabled" || obj["type"] === "disabled";
}

/**
 * 将各种 thinking 参数格式标准化为对象格式
 * 仅在格式不匹配时调用此函数
 */
export function normalizeThinkingParam(
  input: ThinkingParam,
  isGlmModel: boolean,
): { type: "enabled" | "disabled"; clear_thinking?: boolean } | undefined {
  // 已经是正确格式（理论上不会走到这里，因为调用方会先检查）
  if (typeof input === "object" && input !== null) {
    const obj = input as { type?: string; clear_thinking?: boolean };
    if (obj.type === "enabled" || obj.type === "disabled") {
      const result: { type: "enabled" | "disabled"; clear_thinking?: boolean } = {
        type: obj.type,
      };
      if (isGlmModel && obj.type === "enabled") {
        result.clear_thinking = obj.clear_thinking === true;
      }
      return result;
    }
    // 对象格式不对，无法转换
    return undefined;
  }

  // boolean 转换
  if (typeof input === "boolean") {
    const result: { type: "enabled" | "disabled"; clear_thinking?: boolean } = {
      type: input ? "enabled" : "disabled",
    };
    if (isGlmModel && input) {
      result.clear_thinking = false;
    }
    return result;
  }

  // string 转换
  if (typeof input === "string") {
    if (input === "off") {
      return { type: "disabled" };
    }
    // "low" / "medium" / "high" / "on" 等都视为启用
    const result: { type: "enabled" | "disabled"; clear_thinking?: boolean } = {
      type: "enabled",
    };
    if (isGlmModel) {
      result.clear_thinking = false;
    }
    return result;
  }

  return undefined;
}

// ============================================================================
// 模型分类
// ============================================================================

/**
 * 不支持 thinking 的模型列表
 * 这些模型需要删除 thinking 参数
 */
const NO_THINKING_MODELS = new Set([
  "iflow-rome-30ba3b",
  "qwen3-coder-plus",
  "minimax-m2.5",
  "kimi-k2-0905",
]);

/**
 * 支持 thinking 的 GLM 模型
 * 需要处理 clear_thinking 参数
 */
const GLM_MODELS = new Set(["glm-4.7", "glm-5"]);

/**
 * DeepSeek V3.2 模型
 * 开启 thinking 时需要切换到 reasoner 模型
 */
function isDeepSeekV32Model(modelId: string): boolean {
  const normalized = normalizeModelId(modelId);
  return normalized === "deepseek-v3.2" || normalized === "deepseek-v3.2-chat";
}

/**
 * Kimi K2.5 模型
 * 不支持 temperature，需要特殊处理 tool_choice
 */
function isKimiK25Model(modelId: string): boolean {
  const normalized = normalizeModelId(modelId);
  return normalized === "kimi-k2.5" || normalized.startsWith("kimi-k2.5-");
}

// ============================================================================
// 模型特定参数处理
// ============================================================================

/**
 * 处理不支持 thinking 的模型
 * 删除 thinking 参数，必要时设置固定参数
 */
function handleNoThinkingModel(
  result: Record<string, unknown>,
  normalizedModelId: string,
): Record<string, unknown> {
  delete result["thinking"];

  // iFlow-ROME-30BA3B: 固定温度参数
  if (normalizedModelId === "iflow-rome-30ba3b") {
    result["temperature"] = 0.7;
    result["top_p"] = 0.8;
    result["top_k"] = 20;
  }

  return result;
}

/**
 * 处理 DeepSeek V3.2 模型
 * 开启 thinking 时切换到 reasoner 模型
 */
function handleDeepSeekV32Model(
  result: Record<string, unknown>,
  thinkingEnabled: boolean,
  reasoningLevel?: string,
): Record<string, unknown> {
  if (thinkingEnabled) {
    result["model"] = "deepseek-v3.2-reasoner";
    result["thinking_mode"] = true;
    if (reasoningLevel !== "low") {
      result["reasoning"] = true;
    }
  }
  delete result["thinking"];
  return result;
}

/**
 * 处理 GLM 模型（GLM-4.7 和 GLM-5）
 * 支持交错思考、保留式思考
 */
function handleGlmModel(
  result: Record<string, unknown>,
  normalizedModelId: string,
  thinkingParam: unknown,
  thinkingEnabled: boolean,
): Record<string, unknown> {
  result["temperature"] = 1;
  result["top_p"] = 0.95;
  result["chat_template_kwargs"] = { enable_thinking: thinkingEnabled };

  // GLM-5 额外需要 enable_thinking
  if (normalizedModelId === "glm-5") {
    result["enable_thinking"] = thinkingEnabled;
  }

  // 处理 thinking 参数：优先透明传递
  if (thinkingParam !== undefined) {
    if (isCorrectThinkingFormat(thinkingParam)) {
      // 透明传递：格式正确，不修改
      result["thinking"] = thinkingParam;
    } else {
      // 格式不匹配，需要转换
      const normalized = normalizeThinkingParam(thinkingParam as ThinkingParam, true);
      if (normalized) {
        result["thinking"] = normalized;
      } else {
        delete result["thinking"];
      }
    }
  }

  return result;
}

/**
 * 处理 Kimi K2 Thinking 模型
 * 使用 thinking_mode 参数
 */
function handleKimiK2ThinkingModel(
  result: Record<string, unknown>,
  thinkingEnabled: boolean,
): Record<string, unknown> {
  if (thinkingEnabled) {
    result["thinking_mode"] = true;
  }
  delete result["thinking"];
  return result;
}

/**
 * 处理 Kimi K2.5 模型
 * 不支持 temperature，thinking + tools 时需要设置 tool_choice
 */
function handleKimiK25Model(
  result: Record<string, unknown>,
  thinkingParam: unknown,
  thinkingEnabled: boolean,
  hasTools: boolean,
): Record<string, unknown> {
  // Kimi K2.5 不接受 temperature
  delete result["temperature"];
  result["top_p"] = 0.95;
  result["n"] = 1;
  result["presence_penalty"] = 0;
  result["frequency_penalty"] = 0;

  // 处理 thinking 参数：优先透明传递
  if (thinkingParam !== undefined) {
    if (isCorrectThinkingFormat(thinkingParam)) {
      // 透明传递
      result["thinking"] = thinkingParam;
    } else {
      // 格式转换
      const normalized = normalizeThinkingParam(thinkingParam as ThinkingParam, false);
      if (normalized) {
        result["thinking"] = normalized;
      }
    }
  }

  // thinking + tools 时，确保 tool_choice 为 auto
  if (thinkingEnabled && hasTools) {
    const currentChoice = result["tool_choice"];
    if (!currentChoice || (currentChoice !== "auto" && currentChoice !== "none")) {
      result["tool_choice"] = "auto";
    }
  }

  return result;
}

/**
 * 处理其他支持 thinking 的模型
 * 优先透明传递，格式不匹配时转换
 */
function handleDefaultThinkingModel(
  result: Record<string, unknown>,
  thinkingParam: unknown,
): Record<string, unknown> {
  if (thinkingParam === undefined) {
    return result;
  }

  if (isCorrectThinkingFormat(thinkingParam)) {
    // 透明传递
    result["thinking"] = thinkingParam;
  } else {
    // 格式转换
    const normalized = normalizeThinkingParam(thinkingParam as ThinkingParam, false);
    if (normalized) {
      result["thinking"] = normalized;
    }
  }

  return result;
}

/**
 * 应用模型特定参数
 *
 * 策略：
 * 1. 优先透明传递 - 如果 thinking 参数已经是正确的对象格式，不修改
 * 2. 仅在格式不匹配时转换 - 将 boolean/string 转换为对象格式
 * 3. 模型特定处理 - 某些模型需要特殊处理（如 DeepSeek 切换模型）
 *
 * @param modelId - 模型 ID
 * @param params - 原始请求参数
 * @param hasTools - 是否包含工具
 * @returns 处理后的请求参数
 */
export function applyModelSpecificParams(
  modelId: string,
  params: Record<string, unknown>,
  hasTools: boolean,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...params };
  const normalizedModelId = normalizeModelId(modelId);
  const thinkingParam = params["thinking"];
  const reasoningLevel = params["reasoning"] as string | undefined;
  const thinkingEnabled = isThinkingEnabled(thinkingParam);

  // ========== 分组 1: 不支持 thinking 的模型 ==========
  if (NO_THINKING_MODELS.has(normalizedModelId)) {
    return handleNoThinkingModel(result, normalizedModelId);
  }

  // ========== 分组 2: DeepSeek V3.2 - 切换模型 ==========
  if (isDeepSeekV32Model(normalizedModelId)) {
    return handleDeepSeekV32Model(result, thinkingEnabled, reasoningLevel);
  }

  // ========== 分组 3: GLM 模型 ==========
  if (GLM_MODELS.has(normalizedModelId)) {
    return handleGlmModel(result, normalizedModelId, thinkingParam, thinkingEnabled);
  }

  // ========== 分组 4: Kimi K2 Thinking ==========
  if (normalizedModelId === "kimi-k2-thinking") {
    return handleKimiK2ThinkingModel(result, thinkingEnabled);
  }

  // ========== 分组 5: Kimi K2.5 ==========
  if (isKimiK25Model(normalizedModelId)) {
    return handleKimiK25Model(result, thinkingParam, thinkingEnabled, hasTools);
  }

  // ========== 分组 6: 其他模型 - 默认 thinking 处理 ==========
  return handleDefaultThinkingModel(result, thinkingParam);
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
    },
  };
}

// ============================================================================
// 模型定义
// ============================================================================

export const MODELS = [
  buildModel({
    id: "deepseek-v3.2",
    name: "DeepSeek-V3.2",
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
    name: "iFlow-ROME-30BA3B",
    reasoning: false,
    contextWindow: 256000,
    maxTokens: 64000,
  }),
  buildModel({
    id: "kimi-k2-0905",
    name: "Kimi-K2-0905",
    reasoning: true,
    contextWindow: 256000,
    maxTokens: 32000,
  }),
  buildModel({
    id: "kimi-k2-thinking",
    name: "Kimi-K2-Thinking",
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
  buildModel({
    id: "minimax-m2.5",
    name: "MiniMax-M2.5",
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 64000,
  }),
  buildModel({
    id: "qwen3-coder-plus",
    name: "Qwen3-Coder-Plus",
    reasoning: false,
    contextWindow: 256000,
    maxTokens: 64000,
  }),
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

    if (!url.startsWith(HTTP_PATH_PREFIX)) {
      return false;
    }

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

    logger.debug?.(`iflow-auth: API key prefix=${apiKey.slice(0, 10)}... length=${apiKey.length}`);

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

    // 构建基础请求参数
    // 过滤掉 iFlow 不支持的参数
    const unsupportedParams = ["store", "max_completion_tokens", "stream_options"];
    const baseParams: Record<string, unknown> = {
      model: parsed.data["model"],
      messages: parsed.data["messages"],
      stream: isStream,
    };

    // 添加可选参数
    if (parsed.data["temperature"] !== undefined) {
      baseParams["temperature"] = parsed.data["temperature"];
    }
    if (parsed.data["max_tokens"] !== undefined) {
      baseParams["max_tokens"] = parsed.data["max_tokens"];
    }
    if (parsed.data["top_p"] !== undefined) {
      baseParams["top_p"] = parsed.data["top_p"];
    }
    if (parsed.data["tools"] !== undefined) {
      baseParams["tools"] = parsed.data["tools"];
    }
    if (parsed.data["tool_choice"] !== undefined) {
      baseParams["tool_choice"] = parsed.data["tool_choice"];
    }
    if (parsed.data["thinking"] !== undefined) {
      baseParams["thinking"] = parsed.data["thinking"];
    }
    if (parsed.data["reasoning"] !== undefined) {
      baseParams["reasoning"] = parsed.data["reasoning"];
    }

    // 添加其他参数（排除已处理的）
    for (const [key, value] of Object.entries(parsed.data)) {
      if (
        ![
          "model",
          "messages",
          "stream",
          "temperature",
          "max_tokens",
          "top_p",
          "tools",
          "tool_choice",
          "thinking",
          "reasoning",
          ...unsupportedParams,
        ].includes(key)
      ) {
        baseParams[key] = value;
      }
    }

    // 应用模型特定参数
    const hasTools = Array.isArray(parsed.data["tools"]) && parsed.data["tools"].length > 0;
    const requestParams = applyModelSpecificParams(model ?? "", baseParams, hasTools);

    logger.debug?.(
      `iflow-auth: request model=${requestParams["model"]} stream=${isStream} messages=${messages.length}`,
    );
    if (requestParams["thinking"]) {
      logger.debug?.(`iflow-auth: thinking=${JSON.stringify(requestParams["thinking"])}`);
    }

    // 创建 OpenAI 客户端
    const client = new OpenAI({
      apiKey,
      baseURL: IFLOW_API_BASE,
      dangerouslyAllowBrowser: true,
      defaultHeaders: {
        "user-agent": IFLOW_USER_AGENT,
        "session-id": sessionId,
        "x-iflow-signature": generateSignature(sessionId, timestampMs, apiKey),
        "x-iflow-timestamp": String(timestampMs),
      },
    });

    try {
      const stream = await client.chat.completions.create(
        requestParams as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParams,
      );

      if (isStream) {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");

        let chunkCount = 0;
        for await (const chunk of stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>) {
          chunkCount++;
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        logger.debug?.(`iflow-auth: stream done, ${chunkCount} chunks`);
      } else {
        const completion = stream as OpenAI.Chat.Completions.ChatCompletion;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(completion));
        logger.debug?.(`iflow-auth: completed, id=${completion.id}`);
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

    // 注册 HTTP handler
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

              api.logger.info?.(
                `iflow-auth: storing API key prefix=${userInfo.apiKey.substring(0, 10)}... length=${userInfo.apiKey.length}`,
              );

              return {
                profiles: [
                  {
                    profileId: `${PROVIDER_ID}:default`,
                    credential: {
                      type: "oauth",
                      provider: PROVIDER_ID,
                      access: userInfo.apiKey,
                      refresh: tokens.refreshToken,
                      expires: Date.now() + tokens.expiresIn * 1000 - 5 * 60 * 1000,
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
                notes: [`API key: ${userInfo.apiKey.substring(0, 10)}...`, `Proxy: ${baseUrl}`],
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
        const tokens = await refreshIflowToken(cred.refresh);
        const newUserInfo = await getUserInfo(tokens.accessToken);
        return {
          type: "oauth",
          provider: PROVIDER_ID,
          access: newUserInfo.apiKey,
          refresh: tokens.refreshToken,
          expires: Date.now() + tokens.expiresIn * 1000 - 5 * 60 * 1000,
          accessToken: tokens.accessToken,
        };
      },
    });
  },
};

export default iflowAuthPlugin;
