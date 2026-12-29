import { ExchangeUnavailable } from "./exchange.js";
import { AiProviderResponseError, reviewPolicySchema } from "@workbench/shared";
import { InvalidAssessment } from "./assessment.js";
import { MaterialUnavailable } from "./material-unavailable.js";
import { z } from "zod";

export class ReviewCapacity extends Error {}
export class ReviewWriteInterrupted extends Error {}

// Only labels from this allowlist may reach a notification. Neither a schema
// path nor an arbitrary property supplied by a model is a safe display value.
const reviewFields: Record<string,string> = {
  claimRef: "申报定位", placement: "结果归属", gap: "差异分类", decision: "审核结论",
  workload: "投入判断", explanation: "核实依据", nextStep: "补正建议", alternative: "其他合理解释",
  tasks: "分项核对", bill: "票据明细", supports: "支持证据", contradicts: "相反证据", unknown: "未核实项",
};

function fieldFailure(hint: string) {
  const labels = hint.match(/^字段不符合约定（(.+)）$/u)?.[1]?.split("、").map(path => {
    const key = path.split(".")[0]!;
    return Object.hasOwn(reviewFields, key) ? reviewFields[key] : undefined;
  }).filter(Boolean);
  return labels?.length ? "模型返回的" + [...new Set(labels)].join("、") + "缺失或格式有误" : undefined;
}

// Persist the backoff on the original case. After rapid retries, probe at a
// decreasing rate; a provider outage is not an employee dispute.
export function recoveryPlan(error: unknown, attempts: number, now: Date, policy = reviewPolicySchema.parse({})) {
  const count = Math.max(1, attempts);
  const schedule = policy.retrySeconds.split(",").map(Number);
  let delay = schedule[count - 1] ?? schedule.at(-1)!;
  let problem = "核验服务暂时中断";
  if (error instanceof ReviewWriteInterrupted) {
    problem = "已完成材料核对，但保存审批结果时中断，原单状态尚未变更";
  } else if (error instanceof ExchangeUnavailable) {
    problem = error.message;
  } else if (error instanceof ReviewCapacity) {
    problem = error.message;
    delay = Math.max(delay, policy.budgetWaitMinutes * 60);
  } else if (error instanceof InvalidAssessment) {
    // Validation hints belong to the next model request. They can contain
    // schema paths, internal references or instructions not meant for staff.
    problem = /未返回完整 JSON/.test(error.hint) ? "模型回复不完整或无法解析，尚未形成有效结论" :
      /未定位到具体工作/.test(error.hint) ? "核验意见没有指明具体是哪项工作，系统将对照原单逐项核对" :
      /审核结论|结论和投入/.test(error.hint) ? "模型对具体工作、投入和总评的判断不一致，系统将回读原件，不需要修改原单" :
      /归属|placement/.test(error.hint) ? "模型没有将当前任务和结果栏正确对应到原单，两栏将重新对照" :
      /没有说明差异|重述申请|照抄/.test(error.hint) ? "模型没有给出可核查的具体差异和补法，已拦截这段说明" :
      /主张编号/.test(error.hint) ? "模型标注的申报段落在原单中不存在" :
      /空缺的必填/.test(error.hint) ? "模型将已经填写的结果栏判为空，已拦截该结论" :
      /通知措辞/.test(error.hint) ? "模型把沟通记录当成了实际操作，正在重新核对原图" :
      /仓库交付/.test(error.hint) ? "模型要求了本单未申报的仓库材料，已拦截该要求" :
      /重复或超出|不同结论|混用/.test(error.hint) ? "模型对同一处证据给出了重复或不一致的标注，系统已拦截本轮结论" :
      /漏核材料/.test(error.hint) ? "有已读材料未被模型逐份核对，系统将重新核对遗漏部分" :
      /分项引用|背景引用/.test(error.hint) ? "模型没有正确区分任务依据与背景材料，系统将重新定位原文" :
      /工作编号|工作清单|任务清单|任务编号|工作分项|关联|复用/.test(error.hint) ? "部分工作项没有关联到对应的原件依据，本轮结论未采纳" :
      /不存在|不在本包|位置或原文/.test(error.hint) ? "模型引用的位置在本轮原件中找不到，本轮结论未采纳" :
      /片段|引用|任务清单|工作编号|漏核材料|refs/.test(error.hint) ? "模型的证据引用字段不符合原件定位要求，尚未形成结论" :
      /版本日期/.test(error.hint) ? "模型自行推断了提交日期，系统将按原始时间重新核对" :
      /时长|时间|净时/.test(error.hint) ? "模型描述的时长未通过原单复算，已拦截该结论" :
      fieldFailure(error.hint) ?? "模型回复未通过完整性校验，尚未形成有效结论";
    if (error.phase) problem = error.phase + "时，" + problem;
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
