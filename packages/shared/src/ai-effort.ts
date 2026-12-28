import { z } from "zod";
import { AiProviderResponseError, type AiChatProvider } from "./ai-provider.js";

export const aiEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type AiEffort = z.infer<typeof aiEffortSchema>;
type Model = Pick<AiChatProvider, "model" | "generationOptions">;
const standard: AiEffort[] = ["low", "medium", "high"];

// Protocol alone doesn't guarantee effort support. Unknown aliases (including
// arbitrary compatible endpoints) retain the exact organization defaults.
export function chatEfforts(provider: Model): AiEffort[] {
  const { protocol, extraBody } = provider.generationOptions;
  const name = provider.model.toLowerCase().split("/").at(-1)!.replace(/-\d{4}-\d\d-\d\d$|-\d{8}$/, "");
  const thinking = extraBody.thinking;
  if (extraBody.enable_thinking === false || (thinking && typeof thinking === "object" && "type" in thinking && thinking.type === "disabled")) return [];
  if (/^deepseek-v4(?:\.1)?-(flash|pro)(?:-\d{4})?$/.test(name) && protocol !== "responses") return ["low", "high", "max"];
  if (protocol === "anthropic") {
    if (/^claude-(opus-4-[78]|sonnet-5-[56]|fable-5-1)$/.test(name)) return [...standard, "xhigh", "max"];
    if (/^claude-(opus|sonnet)-4-6$/.test(name)) return [...standard, "max"];
    if (name === "claude-opus-4-5") return standard;
    return [];
  }
  if (protocol === "openai_compatible") {
    if (name === "qwen4-max") return ["low", "high", "xhigh"];
    if (name === "glm-5.4") return ["low", "high", "max"];
    if (/^minimax-m(4|3\.1-flash)$/.test(name)) return [...standard, "xhigh", "max"];
  }
  if (/^(o3(?:-mini)?|o4-mini|gpt-5(?:-mini|-nano|\.1)?)$/.test(name)) return standard;
  if (/^gpt-(5\.(2|4(?:-mini|-nano)?|5)|6(?:\.[123])?-(astra|sol))$/.test(name)) return [...standard, "xhigh"];
  return [];
}

export function withChatEffort<T extends Model>(provider: T, effort?: AiEffort): T {
  if (effort === undefined) {
    const { protocol, extraBody } = provider.generationOptions;
    // V4 enables hidden reasoning even on a one-line question. Leave explicit
    // organization choices and other protocols intact. Reviews do not use this helper.
    if (protocol !== "openai_compatible" || !/(?:^|\/)deepseek-v4-(flash|pro)$/i.test(provider.model)
      || ["thinking", "enable_thinking", "reasoning_effort", "reasoning"].some((key) => key in extraBody)) return provider;
    return { ...provider, generationOptions: { ...provider.generationOptions, extraBody: { ...extraBody, thinking: { type: "disabled" } } } };
  }
  if (!chatEfforts(provider).includes(effort)) {
    throw new AiProviderResponseError("当前模型不支持所选思考强度，请使用组织默认值。");
  }
  const options = provider.generationOptions;
  const extraBody = { ...options.extraBody };
  if (options.protocol === "openai_compatible") {
    extraBody.reasoning_effort = effort;
  } else {
    const key = options.protocol === "responses" ? "reasoning" : "output_config";
    const nested = extraBody[key];
    extraBody[key] = { ...(nested && typeof nested === "object" && !Array.isArray(nested) ? nested : {}), effort };
  }
  return { ...provider, generationOptions: { ...options, extraBody } };
}
