import { ExchangeUnavailable } from "./exchange.js";
import { AiProviderResponseError, reviewPolicySchema } from "@workbench/shared";
import { InvalidAssessment } from "./assessment.js";
import { MaterialUnavailable } from "./material-unavailable.js";
import { z } from "zod";

export class ReviewCapacity extends Error {}

// Persist the backoff on the original case. After rapid retries, probe at a
// decreasing rate; a provider outage is not an employee dispute.
export function recoveryPlan(error: unknown, attempts: number, now: Date, policy = reviewPolicySchema.parse({})) {
  const count = Math.max(1, attempts);
  const schedule = policy.retrySeconds.split(",").map(Number);
  let delay = schedule[count - 1] ?? schedule.at(-1)!;
  let problem = "核验服务暂时中断";
  if (error instanceof ExchangeUnavailable) {
    problem = error.message;
  } else if (error instanceof ReviewCapacity) {
    problem = error.message;
    delay = Math.max(delay, policy.budgetWaitMinutes * 60);
  } else if (error instanceof InvalidAssessment) {
    problem = "本轮及修复回包都未通过校验，" + error.hint;
    delay = Math.max(delay, policy.invalidWaitMinutes * 60);
  } else if (error instanceof AiProviderResponseError) {
    const status = error.httpStatus;
    problem = status === 504 ? "模型网关超时（HTTP 504）" :
      status && status >= 400 ? "模型接口暂不可用（HTTP " + status + "）" :
      error.retryable ? "模型连接超时或中断" : "模型未返回完整的核验内容";
    if (!error.retryable) delay = Math.max(delay, policy.configWaitMinutes * 60);
  } else if (error instanceof MaterialUnavailable) {
    return { reason: error.message, retryAt: null };
  } else if (error instanceof z.ZodError || error instanceof SyntaxError) {
    problem = "核验数据格式不完整";
  } else if (error instanceof Error && ["ReviewConflict", "ApprovalConflictError", "ApprovalNotFoundError", "ReimbursementConflictError"].includes(error.name)) {
    return { reason: "处理期间原单、授权或结算状态发生变化，请核对当前版本。", retryAt: null };
  } else if (error instanceof Error && error.name === "TimeoutError") {
    problem = "读取材料超时";
  }
  return {
    reason: problem + "。系统将自动重试，原单已保留，员工无需补交。",
    retryAt: new Date(+now + delay * 1000),
  };
}
