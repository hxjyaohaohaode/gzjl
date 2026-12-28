import { readCompletionStream } from "./ai-stream.js";
import { z } from "zod";

export const maximumAiRequestTimeoutMs = 300_000;
const managedAiParameters = new Set([
  "model", "messages", "stream", "n", "temperature", "top_p", "response_format",
  "max_tokens", "max_completion_tokens", "max_output_tokens", "tools", "tool_choice",
  "functions", "function_call", "input", "prompt", "system", "instructions",
]);
const privateParameterName = /^(?:api[_-]?key|authorization|headers|password|secret|access[_-]?token|session[_-]?token|base[_-]?url|__proto__|constructor|prototype)$/i;

/** Provider-specific options are public configuration; credentials belong in
 * the separately encrypted API key, and the fact prompt remains authoritative. */
export const aiExtraBodySchema = z.preprocess((input, context) => {
  // Zod intentionally drops __proto__ while parsing records. Check the raw
  // JSON first so that an invalid extension is reported rather than hidden.
  const inspectKeys = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== "object" || depth > 6) return;
    for (const [key, item] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) context.addIssue({ code: "custom", message: "扩展参数不能包含原型属性。" });
      inspectKeys(item, depth + 1);
    }
  };
  inspectKeys(input, 0);
  return input;
}, z.record(z.string().min(1).max(64), z.json()).default({}).superRefine((body, context) => {
  if (Object.keys(body).length > 24 || JSON.stringify(body).length > 8_192) {
    context.addIssue({ code: "custom", message: "扩展参数最多 24 项，JSON 长度不能超过 8192 字符。" });
  }
  for (const key of Object.keys(body)) {
    if (managedAiParameters.has(key)) context.addIssue({ code: "custom", path: [key], message: `${key} 由上方表单或系统管理，请勿在扩展参数中重复填写。` });
  }
  const inspect = (value: unknown, path: Array<string | number>, depth: number): void => {
    if (depth > 6) {
      context.addIssue({ code: "custom", path, message: "扩展参数最多嵌套 6 层。" });
      return;
    }
    if (Array.isArray(value)) value.forEach((item, index) => inspect(item, [...path, index], depth + 1));
    else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (privateParameterName.test(key)) context.addIssue({ code: "custom", path: [...path, key], message: "密钥、凭据和连接地址不能放入扩展参数，请使用专用表单。" });
        inspect(item, [...path, key], depth + 1);
      }
    }
  };
  inspect(body, [], 0);
}));

export const aiProtocolSchema = z.enum(["openai_compatible", "responses", "anthropic"]);
export type AiProtocol = z.infer<typeof aiProtocolSchema>;
const paths: Record<AiProtocol, string> = {
  openai_compatible: "/chat/completions",
  responses: "/responses",
  anthropic: "/messages",
};

export function aiEndpointProtocol(url: string): AiProtocol | undefined {
  let normalized: string;
  try {
    normalized = new URL(url.trim()).pathname.replace(/\/+$/, "").toLowerCase();
  } catch {
    return undefined;
  }
  if (!normalized) return undefined;
  return aiProtocolSchema.options.find((key) => normalized.endsWith(paths[key]));
}

export function aiBasePath(url: string) {
  const normalized = url.trim().replace(/\/+$/, "");
  const protocol = aiEndpointProtocol(normalized);
  return protocol ? normalized.slice(0, -paths[protocol].length) : normalized;
}

export const aiGenerationOptionsSchema = z.object({
  protocol: aiProtocolSchema.default("openai_compatible"),
  requestTimeoutMs: z.number().int().min(5_000).max(maximumAiRequestTimeoutMs).default(60_000),
  maxAttempts: z.number().int().min(1).max(5).default(2),
  temperature: z.number().min(0).max(2).nullable().default(null),
  topP: z.number().min(0).max(1).nullable().default(null),
  tokenLimitParameter: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
  responseFormat: z.enum(["text", "json_object"]).default("text"),
  extraBody: aiExtraBodySchema,
});
export type AiGenerationOptions = z.infer<typeof aiGenerationOptionsSchema>;
export interface AiChatProvider {
  baseUrl: string;
  model: string;
  apiKey: string;
  maxOutputTokens: number;
  generationOptions: AiGenerationOptions;
}

export class AiProviderResponseError extends Error {
  constructor(message: string, readonly httpStatus: number | null = null, readonly retryable = false) {
    super(message);
    this.name = "AiProviderResponseError";
  }
}

export function aiChatEndpoint(baseUrl: string, protocol: AiProtocol = "openai_compatible"): string {
  return aiBasePath(baseUrl) + paths[protocol];
}

type Message = { role: "system" | "user"; content: string };
export function buildAiChatBody(provider: AiChatProvider, messages: Message[]) {
  const options = provider.generationOptions;
  const extra = { ...options.extraBody };
  // Never let optional parameters select a remote conversation, tools or storage.
  for (const key of ["conversation", "previous_response_id", "store", "background", "mcp_servers", "container"]) delete extra[key];
  const common = {
    ...extra,
    model: provider.model,
    stream: false,
    ...(options.temperature === null ? {} : { temperature: options.temperature }),
    ...(options.topP === null ? {} : { top_p: options.topP }),
  };
  if (options.protocol === "anthropic") {
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    return {
      ...common, max_tokens: provider.maxOutputTokens,
      ...(system ? { system } : {}),
      messages: messages.filter((m) => m.role !== "system"),
    };
  }
  if (options.protocol === "responses") {
    return {
      ...common, input: messages, max_output_tokens: provider.maxOutputTokens, store: false,
      ...(options.responseFormat === "json_object" ? { text: { format: { type: "json_object" } } } : {}),
    };
  }
  return {
    ...common, messages,
    [options.tokenLimitParameter]: provider.maxOutputTokens,
    ...(options.responseFormat === "json_object" ? { response_format: { type: "json_object" } } : {}),
  };
}

const optionalCount = z.number().int().nonnegative().max(2_147_483_647).optional().catch(undefined);
const reasonDetail = z.object({ reasoning_tokens: optionalCount }).optional().catch(undefined);
const cacheDetail = z.object({ cached_tokens: optionalCount }).optional().catch(undefined);

const completionSchema = z.object({
  id: z.string().nullish(),
  choices: z.array(z.object({
    finish_reason: z.string().nullable().optional(),
    message: z.object({ content: z.union([
      z.string(),
      z.array(z.object({ type: z.string(), text: z.string().optional() })),
    ]).nullable().optional() }),
  })).min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative().nullish(),
    completion_tokens: z.number().int().nonnegative().nullish(),
    completion_tokens_details: reasonDetail,
    prompt_tokens_details: cacheDetail,
    prompt_cache_hit_tokens: optionalCount,
    reasoning_tokens: optionalCount,
  }).nullish(),
});

const textPart = z.object({ type: z.string(), text: z.string().optional() });
const nativeResponseSchema = z.object({
  id: z.string().nullish(),
  status: z.string().optional(),
  stop_reason: z.string().nullish(),
  incomplete_details: z.object({ reason: z.string() }).nullish(),
  content: z.array(textPart).optional(),
  output: z.array(z.object({ type: z.string(), content: z.array(textPart).optional() })).optional(),
  usage: z.object({ input_tokens: z.number().int().nonnegative().nullish(), output_tokens: z.number().int().nonnegative().nullish(), output_tokens_details: reasonDetail, input_tokens_details: cacheDetail }).nullish(),
});

function parseAnswer(raw: unknown, protocol: AiProtocol, status: number) {
  const truncated = () => new AiProviderResponseError("输出已达到 Token 上限，请提高最大输出 Token 后重试。", status);
  const incompatible = () => new AiProviderResponseError("供应商响应格式不兼容，请核对接口协议和地址。", status);
  if (protocol === "openai_compatible") {
    const parsed = completionSchema.safeParse(raw);
    if (!parsed.success) throw incompatible();
    const choice = parsed.data.choices[0]!;
    if (choice.finish_reason === "length") throw truncated();
    const value = choice.message.content;
    const content = typeof value === "string" ? value : value?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    const usage = parsed.data.usage;
    return { content, usage, id: parsed.data.id,
      reasoning: usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens,
      cached: usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens };
  }
  const parsed = nativeResponseSchema.safeParse(raw);
  if (!parsed.success) throw incompatible();
  const data = parsed.data;
  if (data.stop_reason === "max_tokens" || data.incomplete_details?.reason === "max_output_tokens") throw truncated();
  if (data.status && data.status !== "completed") throw incompatible();
  const parts = protocol === "anthropic" ? data.content : data.output?.filter((item) => item.type === "message").flatMap((item) => item.content ?? []);
  if (!parts) throw incompatible();
  const content = parts.filter((part) => part.type === (protocol === "anthropic" ? "text" : "output_text")).map((part) => part.text).join("");
  return { content, id: data.id, reasoning: data.usage?.output_tokens_details?.reasoning_tokens, cached: data.usage?.input_tokens_details?.cached_tokens, usage: { prompt_tokens: data.usage?.input_tokens, completion_tokens: data.usage?.output_tokens } };
}

/** Shared by the health check and Worker; timeout covers the response body too. */
export async function requestAiChatCompletion(
  provider: AiChatProvider,
  messages: Array<{ role: "system" | "user"; content: string }>,
  providerFetch: typeof fetch = fetch,
  publish?: (accumulated: string) => Promise<void>,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), provider.generationOptions.requestTimeoutMs);
  try {
    const { protocol } = provider.generationOptions;
    const headers: Record<string, string> = protocol === "anthropic"
      ? { "x-api-key": provider.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }
      : { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" };
    const response = await providerFetch(aiChatEndpoint(provider.baseUrl, protocol), {
      method: "POST",
      redirect: "error",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        ...buildAiChatBody(provider, messages),
        ...(publish ? { stream: true, ...(protocol === "openai_compatible" ? {stream_options: {include_usage: true}} : {}) } : {}),
      }),
    });
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel();
      const hint = status === 401 || status === 403 ? "，请检查 API Key 与模型权限。"
        : status === 404 ? "，请检查 Base URL 和模型标识。"
          : status === 400 || status === 422 ? "，请检查模型支持的 Token 参数、温度和响应格式。"
            : status === 429 ? "，供应商额度不足或请求过于频繁。" : "。";
      throw new AiProviderResponseError(`供应商返回 HTTP ${status}${hint}`, status, status === 408 || status === 429 || status >= 500);
    }
    const raw = publish && response.headers.get("content-type")?.includes("text/event-stream")
      ? await readCompletionStream(response, protocol, publish, provider.maxOutputTokens)
      : await response.json();
    const { content, id, usage, reasoning, cached } = parseAnswer(raw, protocol, response.status);
    if (!content?.trim()) throw new AiProviderResponseError("供应商未返回可用内容，请检查模型和输出 Token 配置。", response.status);
    // Only retain counts, never provider reasoning text. A breakdown is a
    // subset of the receipt, so it must not be added to its parent total.
    return { content, id: id?.slice(0, 255), usage, httpStatus: response.status,
      ...(reasoning != null && reasoning <= (usage?.completion_tokens ?? -1) ? { reasoningTokens: reasoning } : {}),
      ...(cached != null && cached <= (usage?.prompt_tokens ?? -1) ? { cachedInputTokens: cached } : {}),
    };
  } catch (error) {
    if (controller.signal.aborted) throw new AiProviderResponseError("连接超时，请检查 Base URL、网络或提高请求超时。", null, true);
    if (error instanceof AiProviderResponseError) throw error;
    if (error instanceof SyntaxError) throw new AiProviderResponseError("供应商返回了无法解析的 JSON 响应。");
    throw new AiProviderResponseError("无法连接 AI 供应商，请检查地址、网络和供应商状态。", null, true);
  } finally {
    clearTimeout(timeout);
  }
}
