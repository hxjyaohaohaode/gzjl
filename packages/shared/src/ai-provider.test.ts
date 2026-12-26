import { afterEach, describe, expect, it, vi } from "vitest";
import { aiChatEndpoint, aiExtraBodySchema, aiGenerationOptionsSchema, AiProviderResponseError, buildAiChatBody, requestAiChatCompletion, type AiChatProvider } from "./ai-provider.js";

const provider: AiChatProvider = {
  baseUrl: "https://provider.example/v1", apiKey: "test-secret", model: "vendor/model:free", maxOutputTokens: 4096,
  generationOptions: aiGenerationOptionsSchema.parse({}),
};
const messages = [{ role: "user" as const, content: "Only reply OK" }];
afterEach(() => vi.useRealTimers());

describe("configurable OpenAI-compatible transport", () => {
  it("forwards provider-specific JSON options alongside the selected model and parameters", () => {
    const extraBody = { reasoning_effort: "high", thinking: { type: "enabled", budget_tokens: 2048 }, top_k: 16 };
    const body = buildAiChatBody({ ...provider, generationOptions: aiGenerationOptionsSchema.parse({ extraBody }) }, messages);
    expect(body).toMatchObject({ ...extraBody, model: provider.model, messages, stream: false, max_tokens: 4096 });
  });
  it.each(["model", "messages", "stream", "n", "temperature", "max_tokens", "max_completion_tokens", "tools", "response_format"])("rejects an extension that overrides managed %s", (key) => {
    expect(aiExtraBodySchema.safeParse({ [key]: "override" }).success).toBe(false);
  });
  it("rejects credentials anywhere in extensions, arrays and non-object JSON", () => {
    for (const extraBody of [[], null, "text", { api_key: "private" }, { nested: [{ authorization: "private" }] }, { options: { password: "private" } }, JSON.parse('{"__proto__":{"unsafe":true}}')]) {
      expect(aiExtraBodySchema.safeParse(extraBody).success).toBe(false);
    }
  });
  it("bounds extension size and nesting without rejecting supported zero or false values", () => {
    expect(aiExtraBodySchema.safeParse({ long_option: "x".repeat(8192) }).success).toBe(false);
    expect(aiExtraBodySchema.safeParse({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } }).success).toBe(false);
    expect(aiExtraBodySchema.parse({ top_k: 0, enable_thinking: false })).toEqual({ top_k: 0, enable_thinking: false });
    expect(aiGenerationOptionsSchema.parse({}).extraBody).toEqual({});
  });
  it("normalizes base URLs and pasted completion endpoints without duplicating paths", () => {
    for (const url of ["https://provider.example/v1", "https://provider.example/v1/", "https://provider.example/v1/chat/completions/"]) {
      expect(aiChatEndpoint(url)).toBe("https://provider.example/v1/chat/completions");
    }
  });
  it("omits optional parameters for providers that reject sampling overrides", () => {
    expect(buildAiChatBody(provider, messages)).toEqual({ model: "vendor/model:free", messages, stream: false, max_tokens: 4096 });
  });
  it("honors explicit zero sampling values, the selected token dialect and JSON mode", () => {
    expect(buildAiChatBody({ ...provider, generationOptions: aiGenerationOptionsSchema.parse({ temperature: 0, topP: 0.9, tokenLimitParameter: "max_completion_tokens", responseFormat: "json_object" }) }, messages)).toEqual({ model: provider.model, messages, stream: false, max_completion_tokens: 4096, temperature: 0, top_p: 0.9, response_format: { type: "json_object" } });
  });
  it("uses the saved endpoint and credentials and accepts text content parts", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: [{ type: "text", text: "OK" }] } }], id: "test-id", usage: { prompt_tokens: 1, completion_tokens: 1 } }))) as typeof fetch;
    await expect(requestAiChatCompletion(provider, messages, fetcher)).resolves.toMatchObject({ content: "OK", id: "test-id", httpStatus: 200 });
    expect(fetcher).toHaveBeenCalledWith("https://provider.example/v1/chat/completions", expect.objectContaining({ redirect: "error", headers: { authorization: "Bearer test-secret", "content-type": "application/json" } }));
  });
  it.each([[401, false], [404, false], [422, false], [429, true], [503, true]])("classifies HTTP %s without leaking provider response bodies", async (status, retryable) => {
    const fetcher = vi.fn(async () => new Response("secret=upstream-key", { status })) as typeof fetch;
    const error = await requestAiChatCompletion(provider, messages, fetcher).catch((error: unknown) => error);
    expect(error).toMatchObject({ httpStatus: status, retryable });
    expect(String(error)).not.toContain("upstream-key");
  });
  it("times out even when headers arrived but response text is stalled", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (_url, init) => ({ ok: true, status: 200, json: () => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))) })) as unknown as typeof fetch;
    const result = requestAiChatCompletion({ ...provider, generationOptions: { ...provider.generationOptions, requestTimeoutMs: 5000 } }, messages, fetcher).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toMatchObject({ retryable: true, message: expect.stringContaining("超时") });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("identifies truncated responses as an actionable token configuration error", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "partial JSON" } }] }))) as typeof fetch;
    await expect(requestAiChatCompletion(provider, messages, fetcher)).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("Token 上限") });
  });
  it("accepts a usable answer when compatible gateways omit request metadata", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: null, usage: null, choices: [{ message: { content: "OK" } }] }))) as typeof fetch;
    await expect(requestAiChatCompletion(provider, messages, fetcher)).resolves.toMatchObject({ content: "OK" });
  });
  it("rejects malformed provider payloads without exposing parser input", async () => {
    const fetcher = vi.fn(async () => new Response("<html>secret-provider-key</html>")) as typeof fetch;
    await expect(requestAiChatCompletion(provider, messages, fetcher)).rejects.toBeInstanceOf(AiProviderResponseError);
  });
});

describe("provider protocols", () => {
  const input = [{ role: "system" as const, content: "Only JSON" }, ...messages];
  it("uses Responses output text, suppresses storage and ignores reasoning", async () => {
    const fetcher = vi.fn(async () => Response.json({ status: "completed", output: [
      { type: "reasoning", summary: [] },
      { type: "message", content: [{ type: "output_text", text: "OK" }] },
    ], usage: { input_tokens: 4, output_tokens: 2 } })) as typeof fetch;
    const generationOptions = aiGenerationOptionsSchema.parse({ protocol: "responses", responseFormat: "json_object", extraBody: { store: true } });
    expect(await requestAiChatCompletion({ ...provider, baseUrl: provider.baseUrl + "/responses/", generationOptions }, input, fetcher))
      .toMatchObject({ content: "OK", usage: { prompt_tokens: 4, completion_tokens: 2 } });
    const [url, init] = vi.mocked(fetcher).mock.calls[0]!;
    expect(url).toBe(provider.baseUrl + "/responses");
    expect(JSON.parse(String(init!.body))).toEqual({ model: provider.model, input, max_output_tokens: 4096, stream: false, store: false, text: { format: { type: "json_object" } } });
  });
  it("uses the Messages authentication, system field and only final text", async () => {
    const fetcher = vi.fn(async () => Response.json({ content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "OK" }], stop_reason: "end_turn" })) as typeof fetch;
    const generationOptions = aiGenerationOptionsSchema.parse({ protocol: "anthropic" });
    expect(await requestAiChatCompletion({ ...provider, generationOptions }, input, fetcher)).toMatchObject({ content: "OK" });
    const [url, init] = vi.mocked(fetcher).mock.calls[0]!;
    expect(url).toBe(provider.baseUrl + "/messages");
    expect(init!.headers).toEqual({ "content-type": "application/json", "x-api-key": provider.apiKey, "anthropic-version": "2023-06-01" });
    expect(JSON.parse(String(init!.body))).toEqual({ model: provider.model, messages, max_tokens: 4096, system: "Only JSON", stream: false });
  });
});
