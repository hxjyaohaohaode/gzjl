import { expect, it } from "vitest";
import { AiProviderResponseError } from "@workbench/shared";
import { InvalidAssessment, reviewPrompt, verifyScope, type Result } from "./assessment.js";
import { needsHumanTimeCheck } from "./adjudication.js";
import { recoveryPlan, ReviewCapacity, ReviewWriteInterrupted } from "./recovery.js";

it("backs off across outages, never echoes response bodies or spends through a hard budget", () => {
  const now = new Date(0);
  const error = new AiProviderResponseError("sensitive-body",504,true);
  for (const [i,delay] of [30,60,300,900,3600,10800,21600,43200,43200].entries()) {
    const plan = recoveryPlan(error,i+1,now);
    expect(plan.retryAt?.getTime()).toBe(delay*1000);
    expect(plan.reason).not.toContain("sensitive-body");
  }
  expect(recoveryPlan(new ReviewCapacity("预算已用尽"),1,now).retryAt?.getTime()).toBe(1800000);
  expect(recoveryPlan(new InvalidAssessment("引用缺失"),1,now).retryAt?.getTime()).toBe(300000);
});

it("separates persistence failures from material or provider faults without leaking database details", () => {
  const failed = recoveryPlan(new ReviewWriteInterrupted("sensitive sql"), 1, new Date(0));
  expect(failed.reason).toContain("保存审批结果");
  expect(failed.reason).toContain("员工无需补交");
  expect(failed.reason).not.toContain("sensitive");
  expect(failed.retryAt).not.toBeNull();
});

it("treats unusual timing as context while retaining hard conflicts", () => {
  expect(needsHumanTimeCheck({same:0,flags:["高于本人近期常见时长"]})).toBe(false);
  for (const flag of ["较长连续时段，未记空档","连续三天高负荷","滚动 24 小时累计较长","十四天内九天高负荷"])
    expect(needsHumanTimeCheck({same:0,flags:[flag]})).toBe(false);
  for (const flag of ["存在重复覆盖","时长与休息算式不符","未识别的新规则"])
    expect(needsHumanTimeCheck({same:0,flags:[flag]})).toBe(true);
});

it("never turns a screenshot-only task into a request for repository access", () => {
  const invented = { explanation:"缺少 GitHub 提交记录",nextStep:"请提供代码分支" } as Result;
  expect(()=>verifyScope(invented,"submitted")).toThrow(InvalidAssessment);
  expect(verifyScope(invented,"repository")).toBe(invented);
  const hidden = { explanation:"已核对截图", nextStep:"", alternative:"",
    tasks:[{reason:"请补充分支信息"}] } as Result;
  expect(() => verifyScope(hidden,"submitted")).toThrow(InvalidAssessment);
  expect(reviewPrompt(false, true, "submitted")).toContain("本单未申报仓库交付");
  expect(reviewPrompt(false, true, "repository")).not.toContain("本单未申报仓库交付");
});

it("keeps technical repair instructions out of user-facing retry notices", () => {
  for (const hint of ["T1 的 refs 未引用 M1.1","字段不符合约定（unknown.0）","本单未申报仓库交付，请补交分支"]) {
    const plan = recoveryPlan(new InvalidAssessment(hint), 1, new Date(0));
    expect(plan.reason).toContain("员工无需补交");
    expect(plan.reason).not.toMatch(/refs|M1\.1|unknown|请补交分支|T1/);
  }
});

it("reports the failing review stage and an allowed label, never the payload or arbitrary field", () => {
  const e = new InvalidAssessment("字段不符合约定（workload、bill.total、__proto__、private_key）");
  e.phase = "独立复核";
  const plan = recoveryPlan(e,1,new Date(0));
  expect(plan.reason).toMatch(/独立复核.*投入判断、票据明细.*员工无需补交/);
  expect(plan.reason).not.toMatch(/private|workload|proto|bill/);
  expect(plan.retryAt?.getTime()).toBe(300000);
  expect(recoveryPlan(new InvalidAssessment("归属错误"),1,new Date(0)).reason).toContain("结果栏");
});
