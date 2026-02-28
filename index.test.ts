import { describe, it, expect } from "vitest";
import {
  generateSignature,
  generateSessionIdFromMessages,
  extractFirstUserContent,
  contentToUuid,
  parseRequestBody,
  buildModel,
  extractApiKey,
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
    const id1 = generateSessionIdFromMessages([
      { role: "user", content: "Same text" },
    ]);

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
        thinkingFormat: "zai",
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
