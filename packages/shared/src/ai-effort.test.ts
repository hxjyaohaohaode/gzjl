import { expect, it } from "vitest";
import { aiGenerationOptionsSchema, buildAiChatBody, type AiProtocol } from "./ai-provider.js";
import { aiEffortSchema, chatEfforts, withChatEffort } from "./ai-effort.js";

function model(name: string, protocol: AiProtocol, extraBody = {}) {
  return { model: name, generationOptions: aiGenerationOptionsSchema.parse({ protocol, extraBody }), baseUrl: "https://ai.example", apiKey: "", maxOutputTokens: 512 };
}

it("uses the native parameter without mutating defaults, losing siblings or sending choices to unsupported models", () => {
  const chat = model("vendor/gpt-5-mini", "openai_compatible", { reasoning_effort: "low" });
  expect(withChatEffort(chat)).toBe(chat);
  expect(buildAiChatBody(withChatEffort(chat, "high"), [])).toMatchObject({ reasoning_effort: "high" });
  expect(chat.generationOptions.extraBody.reasoning_effort).toEqual("low");
  const responses = model("gpt-5.2", "responses", { reasoning: { summary: "auto" } });
  expect(buildAiChatBody(withChatEffort(responses, "xhigh"), [])).toMatchObject({ reasoning: { summary: "auto", effort: "xhigh" }, store: false });
  const anthropic = model("claude-sonnet-4-6", "anthropic", { output_config: { format: { type: "json_schema" } } });
  expect(buildAiChatBody(withChatEffort(anthropic, "medium"), [])).toMatchObject({ output_config: { format: { type: "json_schema" }, effort: "medium" } });
  expect(chatEfforts(model("deepseek-v4-pro", "openai_compatible"))).toContain("max");
  expect(chatEfforts(model("deepseek-v4-pro", "anthropic", { thinking: { type: "disabled" } }))).toEqual([]);
  expect(chatEfforts(model("claude-opus-4-7", "anthropic"))).toContain("xhigh");
  expect(chatEfforts(model("qwen4-max", "openai_compatible"))).toEqual(["low", "high", "xhigh"]);
  expect(chatEfforts(model("qwen4-max", "openai_compatible", { enable_thinking: false }))).toEqual([]);
  expect(chatEfforts(model("glm-5.4", "openai_compatible"))).toEqual(["low", "high", "max"]);
  expect(chatEfforts(model("MiniMax/MiniMax-M4", "openai_compatible"))).toContain("max");
  expect(chatEfforts(model("gpt-5-pro", "responses"))).toEqual([]);
  expect(() => withChatEffort(model("unrecognized", "responses"), "low")).toThrow("不支持");
  expect(aiEffortSchema.safeParse({ effort: "high" }).success).toBe(false);
});
