import { describe, it, expect } from "vitest";
import {
  generateSignature,
  generateSessionIdFromMessages,
  extractFirstUserContent,
  contentToUuid,
  parseRequestBody,
  buildModel,
  extractApiKey,
  // Thinking 参数处理函数
  normalizeModelId,
  isThinkingEnabled,
  isCorrectThinkingFormat,
  normalizeThinkingParam,
  applyModelSpecificParams,
} from "./index.js";

describe("generateSignature", () => {
  it("应该生成正确的 HMAC-SHA256 签名", () => {
    // 固定输入，验证输出格式和确定性
    const sessionId = "session-test-123";
    const timestampMs = 1700000000000;
    const apiKey = "test-api-key";

    const signature = generateSignature(sessionId, timestampMs, apiKey);

    // 签名应该是 64 位十六进制字符串
    expect(signature).toMatch(/^[a-f0-9]{64}$/);

    // 相同输入应该产生相同输出（确定性）
    const signature2 = generateSignature(sessionId, timestampMs, apiKey);
    expect(signature).toBe(signature2);
  });

  it("不同输入应该产生不同签名", () => {
    const base = { sessionId: "session-1", timestampMs: 1000, apiKey: "key1" };

    const sig1 = generateSignature(base.sessionId, base.timestampMs, base.apiKey);
    const sig2 = generateSignature("session-2", base.timestampMs, base.apiKey);
    const sig3 = generateSignature(base.sessionId, 2000, base.apiKey);
    const sig4 = generateSignature(base.sessionId, base.timestampMs, "key2");

    expect(sig1).not.toBe(sig2);
    expect(sig1).not.toBe(sig3);
    expect(sig1).not.toBe(sig4);
  });
});

describe("extractFirstUserContent", () => {
  it("应该从字符串内容提取", () => {
    const messages = [
      { role: "system", content: "You are helpful" },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" },
    ];

    expect(extractFirstUserContent(messages)).toBe("Hello");
  });

  it("应该从多部分内容提取文本", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image_url", image_url: { url: "..." } },
        ],
      },
    ];

    expect(extractFirstUserContent(messages)).toBe("What is this?");
  });

  it("没有用户消息时返回 null", () => {
    const messages = [
      { role: "system", content: "System" },
      { role: "assistant", content: "Hi" },
    ];

    expect(extractFirstUserContent(messages)).toBeNull();
  });

  it("空消息列表返回 null", () => {
    expect(extractFirstUserContent([])).toBeNull();
  });

  it("用户消息无内容时返回 null 或空字符串", () => {
    const messages = [{ role: "user" }];
    expect(extractFirstUserContent(messages)).toBeNull();

    // 空字符串是有效提取结果（内容确实存在，只是为空）
    const messages2 = [{ role: "user", content: "" }];
    expect(extractFirstUserContent(messages2)).toBe("");

    // 空数组没有文本部分
    const messages3 = [{ role: "user", content: [] }];
    expect(extractFirstUserContent(messages3)).toBeNull();
  });
});

describe("generateSessionIdFromMessages", () => {
  it("相同内容应该生成相同 session id（确定性）", () => {
    const messages = [{ role: "user", content: "Hello world" }];

    const id1 = generateSessionIdFromMessages(messages);
    const id2 = generateSessionIdFromMessages(messages);

    expect(id1).toBe(id2);
    expect(id1).toMatch(/^session-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  });

  it("不同内容应该生成不同 session id", () => {
    const id1 = generateSessionIdFromMessages([{ role: "user", content: "Hello" }]);
    const id2 = generateSessionIdFromMessages([{ role: "user", content: "World" }]);

    expect(id1).not.toBe(id2);
  });

  it("无用户消息时使用回退随机值", () => {
    let callCount = 0;
    const fallbackRandom = () => {
      callCount++;
      return "fallback-uuid";
    };

    const id = generateSessionIdFromMessages([], fallbackRandom);

    expect(id).toBe("session-fallback-uuid");
    expect(callCount).toBe(1);
  });

  it("内容相同但格式不同应该生成相同 session id", () => {
    // 字符串内容
    const id1 = generateSessionIdFromMessages([{ role: "user", content: "Same text" }]);

    // 多部分内容
    const id2 = generateSessionIdFromMessages([
      { role: "user", content: [{ type: "text", text: "Same text" }] },
    ]);

    expect(id1).toBe(id2);
  });
});

describe("contentToUuid", () => {
  it("应该生成有效的 UUID 格式", () => {
    const uuid = contentToUuid("test content");

    expect(uuid).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  });

  it("相同内容应该生成相同 UUID", () => {
    const uuid1 = contentToUuid("test");
    const uuid2 = contentToUuid("test");

    expect(uuid1).toBe(uuid2);
  });

  it("不同内容应该生成不同 UUID", () => {
    const uuid1 = contentToUuid("hello");
    const uuid2 = contentToUuid("world");

    expect(uuid1).not.toBe(uuid2);
  });
});

describe("extractApiKey", () => {
  it("应该从 Bearer 头提取 API key", () => {
    const headers = { authorization: "Bearer sk-test-123" };
    expect(extractApiKey(headers)).toBe("sk-test-123");
  });

  it("应该处理数组形式的 header", () => {
    const headers = { authorization: ["Bearer sk-test-123"] };
    expect(extractApiKey(headers)).toBe("sk-test-123");
  });

  it("没有 authorization 头时返回 null", () => {
    expect(extractApiKey({})).toBeNull();
    expect(extractApiKey({ authorization: undefined })).toBeNull();
  });

  it("空 Bearer 时返回 null", () => {
    const headers = { authorization: "Bearer " };
    expect(extractApiKey(headers)).toBeNull();
  });
});

describe("parseRequestBody", () => {
  it("应该解析有效的 JSON", () => {
    const result = parseRequestBody('{"model":"gpt-4","stream":true}');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ model: "gpt-4", stream: true });
    }
  });

  it("无效 JSON 应该返回错误", () => {
    const result = parseRequestBody("not json");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeDefined();
    }
  });
});

describe("buildModel", () => {
  it("应该构建完整的模型定义", () => {
    const model = buildModel({
      id: "test-model",
      name: "Test Model",
      reasoning: true,
      contextWindow: 100000,
      maxTokens: 4000,
    });

    expect(model).toEqual({
      id: "test-model",
      name: "Test Model",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 4000,
      compat: {
        supportsReasoningEffort: true,
      },
    });
  });

  it("应该有合理的默认值", () => {
    const model = buildModel({ id: "test", name: "Test" });

    expect(model.reasoning).toBe(false);
    expect(model.contextWindow).toBe(128000);
    expect(model.maxTokens).toBe(8192);
  });
});

// ============================================================================
// Thinking 参数处理测试
// ============================================================================

describe("normalizeModelId", () => {
  it("应该标准化模型 ID", () => {
    expect(normalizeModelId("GLM-4.7")).toBe("glm-4.7");
    expect(normalizeModelId("  DeepSeek-V3.2  ")).toBe("deepseek-v3.2");
    expect(normalizeModelId("kimi-k2.5")).toBe("kimi-k2.5");
  });
});

describe("isThinkingEnabled", () => {
  it("boolean 格式", () => {
    expect(isThinkingEnabled(true)).toBe(true);
    expect(isThinkingEnabled(false)).toBe(false);
  });

  it("string 格式", () => {
    expect(isThinkingEnabled("off")).toBe(false);
    expect(isThinkingEnabled("low")).toBe(true);
    expect(isThinkingEnabled("medium")).toBe(true);
    expect(isThinkingEnabled("high")).toBe(true);
  });

  it("object 格式", () => {
    expect(isThinkingEnabled({ type: "enabled" })).toBe(true);
    expect(isThinkingEnabled({ type: "disabled" })).toBe(false);
  });

  it("undefined 返回 false", () => {
    expect(isThinkingEnabled(undefined)).toBe(false);
  });
});

describe("isCorrectThinkingFormat", () => {
  it("正确格式应该返回 true", () => {
    expect(isCorrectThinkingFormat({ type: "enabled" })).toBe(true);
    expect(isCorrectThinkingFormat({ type: "disabled" })).toBe(true);
    expect(isCorrectThinkingFormat({ type: "enabled", clear_thinking: false })).toBe(true);
  });

  it("错误格式应该返回 false", () => {
    expect(isCorrectThinkingFormat(true)).toBe(false);
    expect(isCorrectThinkingFormat("high")).toBe(false);
    expect(isCorrectThinkingFormat({})).toBe(false);
    expect(isCorrectThinkingFormat({ type: "invalid" })).toBe(false);
    expect(isCorrectThinkingFormat(null)).toBe(false);
  });
});

describe("normalizeThinkingParam", () => {
  it("boolean 转换", () => {
    expect(normalizeThinkingParam(true, false)).toEqual({ type: "enabled" });
    expect(normalizeThinkingParam(false, false)).toEqual({ type: "disabled" });
  });

  it("string 转换", () => {
    expect(normalizeThinkingParam("off", false)).toEqual({ type: "disabled" });
    expect(normalizeThinkingParam("low", false)).toEqual({ type: "enabled" });
    expect(normalizeThinkingParam("medium", false)).toEqual({ type: "enabled" });
    expect(normalizeThinkingParam("high", false)).toEqual({ type: "enabled" });
  });

  it("GLM 模型应该添加 clear_thinking", () => {
    expect(normalizeThinkingParam(true, true)).toEqual({ type: "enabled", clear_thinking: false });
    expect(normalizeThinkingParam("high", true)).toEqual({
      type: "enabled",
      clear_thinking: false,
    });
    expect(normalizeThinkingParam(false, true)).toEqual({ type: "disabled" });
  });

  it("对象格式应该保留", () => {
    expect(normalizeThinkingParam({ type: "enabled", clear_thinking: true }, true)).toEqual({
      type: "enabled",
      clear_thinking: true,
    });
    expect(normalizeThinkingParam({ type: "disabled" }, true)).toEqual({ type: "disabled" });
  });
});

describe("applyModelSpecificParams", () => {
  // ========== 分组 1: 不支持 thinking 的模型 ==========
  describe("不支持 thinking 的模型", () => {
    it("iFlow-ROME-30BA3B 应该删除 thinking 并设置固定参数", () => {
      const result = applyModelSpecificParams(
        "iFlow-ROME-30BA3B",
        { model: "iFlow-ROME-30BA3B", thinking: { type: "enabled" } },
        false,
      );
      expect(result).not.toHaveProperty("thinking");
      expect(result).toHaveProperty("temperature", 0.7);
      expect(result).toHaveProperty("top_p", 0.8);
      expect(result).toHaveProperty("top_k", 20);
    });

    it("Qwen3-Coder-Plus 应该删除 thinking", () => {
      const result = applyModelSpecificParams(
        "qwen3-coder-plus",
        { model: "qwen3-coder-plus", thinking: true },
        false,
      );
      expect(result).not.toHaveProperty("thinking");
    });
  });

  // ========== 分组 2: DeepSeek V3.2 ==========
  describe("DeepSeek V3.2", () => {
    it("启用 thinking 时应该切换到 reasoner 模型", () => {
      const result = applyModelSpecificParams(
        "deepseek-v3.2",
        { model: "deepseek-v3.2", thinking: true },
        false,
      );
      expect(result).toHaveProperty("model", "deepseek-v3.2-reasoner");
      expect(result).toHaveProperty("thinking_mode", true);
      expect(result).not.toHaveProperty("thinking");
    });

    it("禁用 thinking 时不应该切换模型", () => {
      const result = applyModelSpecificParams(
        "deepseek-v3.2",
        { model: "deepseek-v3.2", thinking: false },
        false,
      );
      expect(result).toHaveProperty("model", "deepseek-v3.2");
      expect(result).not.toHaveProperty("thinking_mode");
      expect(result).not.toHaveProperty("thinking");
    });
  });

  // ========== 分组 3: GLM 模型 ==========
  describe("GLM 模型", () => {
    it("GLM-4.7 应该设置 chat_template_kwargs", () => {
      const result = applyModelSpecificParams(
        "glm-4.7",
        { model: "glm-4.7", thinking: true },
        false,
      );
      expect(result).toHaveProperty("temperature", 1);
      expect(result).toHaveProperty("top_p", 0.95);
      expect(result).toHaveProperty("chat_template_kwargs", { enable_thinking: true });
    });

    it("GLM-4.7 透明传递：对象格式不修改", () => {
      const result = applyModelSpecificParams(
        "glm-4.7",
        { model: "glm-4.7", thinking: { type: "enabled", clear_thinking: true } },
        false,
      );
      expect(result).toHaveProperty("thinking", { type: "enabled", clear_thinking: true });
    });

    it("GLM-4.7 格式转换：boolean 转 object", () => {
      const result = applyModelSpecificParams(
        "glm-4.7",
        { model: "glm-4.7", thinking: true },
        false,
      );
      expect(result).toHaveProperty("thinking");
      expect((result["thinking"] as { type: string }).type).toBe("enabled");
      expect((result["thinking"] as { clear_thinking?: boolean }).clear_thinking).toBe(false);
    });

    it("GLM-5 应该同时设置 enable_thinking", () => {
      const result = applyModelSpecificParams("glm-5", { model: "glm-5", thinking: true }, false);
      expect(result).toHaveProperty("enable_thinking", true);
      expect(result).toHaveProperty("chat_template_kwargs", { enable_thinking: true });
    });
  });

  // ========== 分组 5: Kimi K2.5 ==========
  describe("Kimi K2.5", () => {
    it("应该删除 temperature", () => {
      const result = applyModelSpecificParams(
        "kimi-k2.5",
        { model: "kimi-k2.5", temperature: 0.7, thinking: true },
        false,
      );
      expect(result).not.toHaveProperty("temperature");
      expect(result).toHaveProperty("top_p", 0.95);
    });

    it("thinking + tools 时应该设置 tool_choice", () => {
      const result = applyModelSpecificParams(
        "kimi-k2.5",
        { model: "kimi-k2.5", thinking: true, tools: [{ type: "function" }] },
        true,
      );
      expect(result).toHaveProperty("tool_choice", "auto");
    });

    it("透明传递：对象格式不修改", () => {
      const result = applyModelSpecificParams(
        "kimi-k2.5",
        { model: "kimi-k2.5", thinking: { type: "enabled" } },
        false,
      );
      expect(result).toHaveProperty("thinking", { type: "enabled" });
    });
  });

  // ========== 分组 6: 其他模型 ==========
  describe("其他模型（默认处理）", () => {
    it("透明传递：对象格式不修改", () => {
      const result = applyModelSpecificParams(
        "unknown-model",
        { model: "unknown-model", thinking: { type: "enabled" } },
        false,
      );
      expect(result).toHaveProperty("thinking", { type: "enabled" });
    });

    it("格式转换：boolean 转 object", () => {
      const result = applyModelSpecificParams(
        "unknown-model",
        { model: "unknown-model", thinking: true },
        false,
      );
      expect(result).toHaveProperty("thinking", { type: "enabled" });
    });

    it("格式转换：string 转 object", () => {
      const result = applyModelSpecificParams(
        "unknown-model",
        { model: "unknown-model", thinking: "high" },
        false,
      );
      expect(result).toHaveProperty("thinking", { type: "enabled" });
    });

    it("无 thinking 参数时不添加", () => {
      const result = applyModelSpecificParams("unknown-model", { model: "unknown-model" }, false);
      expect(result).not.toHaveProperty("thinking");
    });
  });
});
