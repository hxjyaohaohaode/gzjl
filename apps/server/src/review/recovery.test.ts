import { expect, it } from "vitest";
import { AiProviderResponseError } from "@workbench/shared";
import { InvalidAssessment, verifyScope, type Result } from "./assessment.js";
import { needsHumanTimeCheck } from "./adjudication.js";
import { recoveryPlan, ReviewCapacity } from "./recovery.js";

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
});
