import { expect, it } from "vitest";
import { reviewPolicySchema } from "@workbench/shared";
import { changeTimeline, coveredTasks, requiresMoreThanCode, taskList, verifiedCorrection } from "./workload.js";
import { submittedGitMarkers } from "./submitted-references.js";
import { meetingContext, sourceScope } from "./investigation.js";
import { needsHumanTimeCheck } from "./adjudication.js";
import { textProof } from "./artifact-review.js";
import { InvalidAssessment, verifyNarrative, type Result } from "./assessment.js";
import { recoveryPlan, ReviewCapacity } from "./recovery.js";
import { checkpointKey } from "./checkpoints.js";

const period = { startAt: new Date("2026-12-01T17:00Z"), endAt: new Date("2026-12-01T23:00Z"), netSeconds: 21600 };
function delta(sha:string, hour:number, lines=1) {
  const at = new Date(+period.startAt + hour * 3600000).toISOString();
  return { sha, authored:at, committed:at, reviewed:true, merge:false, substantive:1, meaningfulLines:lines,
    patchGaps:0, generated:0, tests:0, matches:["搜索"], moduleCount:1 };
}
const answer:Result = {claim:"验证订单导出功能", explanation:"只看到订单页，未定位导出文件的核对记录",
  nextStep:"请在原单附导出的表头或核对结论", alternative:"可能未保存文件", gap:"evidence",
  checks:[], decision:"uncertain", workload:"uncertain", bill:null};
const base = {primary:[answer], counter:[answer], text:answer.claim, zone:"Asia/Shanghai", seconds:21600,
  round:1, maxRounds:2, parallel:false, overlaps:[], missing:false, systemBlocked:false, dispute:false};

it("compares event density and patch scope without converting Git activity to attendance",()=>{
  const r = changeTimeline(period, [delta("a", 1),delta("a", 1),delta("end",6),{...delta("merge",4),merge:true}],true);
  expect(r).toMatchObject({substantiveCommits:1, merges:1, files:1, lines:1, span:0, maxGap:18000, thin:true});
  expect(requiresMoreThanCode(r,21600)).toBe(true);
  expect(changeTimeline(period,[delta("1",0,200),delta("2",0.1,80)],true).thin).toBe(true);
  const spread=changeTimeline(period,[delta("1",0,30),delta("2",3,20),delta("3",5,90)],true);
  expect(spread.intervals).toEqual([0,10800,7200,3600]);
  expect(requiresMoreThanCode(spread,21600)).toBe(false);
  expect(requiresMoreThanCode({...spread,complete:false},21600)).toBe(true);
  expect(requiresMoreThanCode({...spread,matched:0},21600)).toBe(true);
  expect(changeTimeline(period,[delta("a",1)],true,400).thin).toBe(false);
});

it.each([
  ["https://github.com/company/private",true,"repository"],
  ["已推送course",false,"repository"],
  ["本地调试，没有新建分支",true,"submitted"],
  ["修复导出，截图见附件",true,"submitted"],
  ["会议纪要和讨论截图",false,"context"],
  ["已完成后端接口改动",false,"discovery"],
  ["文档 https://docs.qq.com/doc/mock",true,"submitted"],
  ["明天再推送course",false,"context"],
] as const)("selects only relevant, authorized sources for %s",(s,supplied,expected)=>{
  expect(sourceScope(s, supplied)).toBe(expected);
});
it("checks private notes locally without returning participants, text, or proof of attendance",()=>{
  expect(meetingContext([{minutes:"王某查看课程大纲，核对导出列顺序"},{minutes:"其他议程"},{minutes:" "}],"修订课程大纲","导出列顺序已对齐"))
    .toEqual({notes:2,related:1,resultMatches:1});
});
it("resolves affirmative short references without interpreting plans or broadcast notices as branches",()=>{
  expect(submittedGitMarkers("已推送course")).toEqual(["分支：course"]);
  expect(submittedGitMarkers("没有推送course，明天推送消息，推送email")).toEqual([]);
});

it("asks once for a specific gap, and never treats permissions, disputes or an appeal as an employee omission",()=>{
  expect(verifiedCorrection(base)?.reason).toContain("导出的表头");
  expect(verifiedCorrection(base)?.reason).not.toContain(answer.claim);
  for (const explanation of [answer.claim + "。","本次申报目前证据不足","本次申报缺少独立摘录"])
    expect(verifiedCorrection({...base,counter:[{...answer,explanation}]})).toBeNull();
  for (const update of [{round:2,previous:"evidence"},{round:3},{counter:[]},{dispute:true},{systemBlocked:true},
    {counter:[{...answer,gap:"duration" as const}]}]) expect(verifiedCorrection({...base,...update})).toBeNull();
  const overlaps = [{start:"2026-12-01T12:00:00Z",end:"2026-12-01T12:40:00Z",seconds:2400}];
  expect(verifiedCorrection({...base,overlaps})?.reason).toMatch(/20:00:00.*20:40:00.*40 分钟/);
  expect(verifiedCorrection({...base,overlaps,parallel:true})).toBeNull();
  expect(needsHumanTimeCheck({same:0,flags:["连续 4 天高负荷","自然日累计较长"]})).toBe(false);
});
it("forbids narrative arithmetic and empty fixes without altering submitted material",()=>{
  expect(()=>verifyNarrative({...answer,explanation:"共156分6秒，与系统记录的48932秒相符"},true)).toThrow(InvalidAssessment);
  expect(()=>verifyNarrative({...answer,nextStep:"请补充相关材料"},true)).toThrow(InvalidAssessment);
  expect(verifyNarrative(answer,true)).toBe(answer);
  for (const explanation of ["本单 156 分 6 秒，与当天 48,932 秒一致","总计 48932 秒","单报三小时","约两个半小时","text · 支持，text · 支持",answer.claim+"。"])
    expect(() => verifyNarrative({...answer,explanation},true,9366)).toThrow(InvalidAssessment);
  const valid = {...answer,explanation:"本单 2 小时 36 分 6 秒，仅看到订单页，未核实表头"};
  expect(verifyNarrative(valid,true,9366)).toBe(valid);
});
it("checks separate tasks; an unverified line or a second claim cannot borrow the first proof",()=>{
  const tasks=taskList("调整搜索组件；修订课程文档");
  const check={id:"one",at:"1",quote:"搜索提示",status:"supports" as const};
  const result={...answer, tasks:[{ref:"T1",status:"supports" as const,checks:[check],reason:"已验证搜索"}]};
  expect(coveredTasks(tasks,[result],new Set(["one"]))).toBe(false);
  expect(coveredTasks(tasks,[{...result,tasks:[...result.tasks,{ref:"T2",status:"supports",reason:"修订记录",
    checks:[{...check,id:"two"}]}]}],new Set(["one"]))).toBe(false);
});
it("validates two separate artifact facts instead of counting a pasted text twice",()=>{
  const parts=[{at:"文本第 1 段",text:"2026-12-01 15:42:54 INFO 订单导出开始 调用报告生成器 检查筛选和排序"},
    {at:"文本第 2 段",text:"PASS 订单导出完成 文件名 orders.csv 列顺序验证通过，二次导出结果一致"}];
  const file={id:"f",version:1,weak:true,source:"附件正文或识别结果",fingerprint:"hash",parts};
  const a={...answer,checks:parts.map(p=>({id:"f",at:p.at,quote:p.text,status:"supports" as const}))};
  const check=(item:typeof file)=>textProof([item],[a],[a],"订单导出","列顺序验证通过").ids;
  expect(check(file)).toEqual(["f"]);
  expect(check({...file,source:"本人提供的文字"})).toEqual([]);
  expect(check({...file,parts:parts.slice(0,1)})).toEqual([]);
});
it("uses configurable backoff floors and invalidates changed model, policy, scope and evidence",()=>{
  const p=reviewPolicySchema.parse({retrySeconds:"45,120",invalidWaitMinutes:8,budgetWaitMinutes:37});
  const now=new Date(0);
  expect(recoveryPlan(new Error(),1,now,p).retryAt?.getTime()).toBe(45000);
  expect(recoveryPlan(new Error(),40,now,p).retryAt?.getTime()).toBe(120000);
  expect(recoveryPlan(new InvalidAssessment("引用"),1,now,p).retryAt?.getTime()).toBe(480000);
  expect(recoveryPlan(new ReviewCapacity("额度"),2,now,p).retryAt?.getTime()).toBe(2220000);
  const row={organizationId:"org",membershipId:"m",kind:"work_session" as const,entityId:"x",version:1,generation:2,evidenceKey:"hash"};
  const key=(x:typeof row,model=1,content="same")=>checkpointKey(x,model,"model","system",content,1);
  expect(new Set([key(row),key({...row,version:2}),key({...row,organizationId:"z"}),key({...row,generation:3}),
    key({...row,evidenceKey:"other"}),key(row,2),key(row,1,"changed")]).size).toBe(7);
});
