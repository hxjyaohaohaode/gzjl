import type { AiEffort } from "./ai-effort.js";
import { withChatEffort } from "./ai-effort.js";
import type { AiChatProvider } from "./ai-provider.js";

export type ChatMode = "brief" | "regular" | "analysis" | "extended";

export function chatMode(question: string): ChatMode {
  if (/逐条|逐笔|逐项|逐个|一条条|每一条|所有明细|全量|全文|长文|完整报告|深度分析|详细展开|所有人.*(?:对照|核查)|整段对话|全部对话|所有对话|每一天|逐日|全面复盘/.test(question) || question.length > 1400)
    return "extended";
  if (/审核|审批|工资|薪资|报销|金额|算错|重叠|谎报|造假|违规|异常|判断|合理|合适|对比|比较|复核|趋势|跨月|分析|返修|核对|核查|全部|所有人|风险|回顾|历史|变化|习惯|月报|周报|原因|详细|团队|策略/.test(question) || question.length > 240)
    return "analysis";
  if (/一句话|简短|简洁|精简|简述|什么意思|翻译|缩写|重写|换个说法|太长|简单说|如何使用|在哪[儿里]?|怎么打开|怎么设置|^你好|^在吗|^hello\b/i.test(question))
    return "brief";
  return "regular";
}

export const deepSeekFamily = (model: string) =>
  /(?:^|\/)deepseek-(?:v4(?:\.1)?-)?(?:flash|pro)(?:-\d{4})?$/i.test(model);

export function chatWindow(model: string, configured: number) {
  return deepSeekFamily(model) ? Math.min(1_000_000, configured) : configured;
}

/** Only chat takes this path. Reports, validation requests and the automatic
 * review engine retain their full declared budget and reasoning policy. */
export function chatProvider<T extends AiChatProvider>(provider: T, effort: AiEffort | undefined, mode?: ChatMode): T {
  if (effort || !mode || mode === "extended") return withChatEffort(provider, effort);
  const options = provider.generationOptions;
  if (options.protocol !== "openai_compatible" || !deepSeekFamily(provider.model)) return withChatEffort(provider);
  const extraBody = { ...options.extraBody };
  const explicitlyDisabled = extraBody.enable_thinking === false ||
    (typeof extraBody.thinking === "object" && extraBody.thinking && "type" in extraBody.thinking && extraBody.thinking.type === "disabled");
  // Keep reasoning for analysis while avoiding the cost of max on routine
  // turns. Explicit user choices always override automatic chat adaptation.
  if (mode === "analysis") {
    if (extraBody.reasoning_effort === "max" && !explicitlyDisabled) extraBody.reasoning_effort = "high";
    return { ...provider, generationOptions: { ...options, extraBody } };
  }
  delete extraBody.reasoning_effort;
  delete extraBody.enable_thinking;
  delete extraBody.reasoning;
  extraBody.thinking = { type: "disabled" };
  return {
    ...provider,
    maxOutputTokens: Math.min(provider.maxOutputTokens, mode === "brief" ? 4096 : 8192),
    generationOptions: { ...options, extraBody },
  };
}

export function actualChatEffort(provider: AiChatProvider) {
  const body = provider.generationOptions.extraBody;
  const thinking = body.thinking;
  if (body.enable_thinking === false ||
    (typeof thinking === "object" && thinking && "type" in thinking && thinking.type === "disabled")) return "off";
  return typeof body.reasoning_effort === "string" && ["low","medium","high","xhigh","max"].includes(body.reasoning_effort)
    ? body.reasoning_effort : undefined;
}
