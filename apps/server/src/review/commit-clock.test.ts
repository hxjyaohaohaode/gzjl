import { expect, it } from "vitest";
import { commitClock } from "./commit-clock.js";
import { checkFamilies } from "./github-activity.js";
import { claimReferences, InvalidAssessment, verifyNarrative, type Result } from "./assessment.js";
import { reviewFocus } from "./review-focus.js";
import { recoveryPlan } from "./recovery.js";
import { needsPlacementCheck } from "./work-protocol.js";

const shift = { startAt:new Date("2026-03-08T01:52:38Z"), endAt:new Date("2026-03-08T08:52:38Z") };
const version = (sha:string, committed:string) => ({ sha,ref:sha.slice(0,10),status:"outside" as const,committed });
const a = version("a".repeat(40),"2026-03-08T14:43:55Z");
const b = version("b".repeat(40),"2026-03-08T14:43:51Z");
const clock = commitClock(shift,"Asia/Shanghai",{ rows:[a,b,a,{ref:"deadbeef",status:"identity_unconfirmed"}], omitted:1 });
const vote:Result = { claim:"对照两处实现", explanation:"后续改动与排查方向相关，缺少申报时段内的排查步骤。",
  nextStep:"在本单写明定位时观察到的差异",alternative:"本地工作可能统一推送",decision:"uncertain",gap:"evidence",
  workload:"uncertain",bill:null,checks:[] };

it("dates delayed same-evening commits in the tenant zone and reports only distinct verified Git objects",()=>{
  expect(clock).toMatchObject({ first:"2026-03-08 22:43:51",last:"2026-03-08 22:43:55",within:0,
    before:0,after:2,days:["2026-03-08"],unresolved:2 });
  expect(clock?.description).toContain("2 个不同提交");
  expect(clock?.description).not.toMatch(/次日|推定|虚报/);
  expect(commitClock(shift,"Asia/Shanghai",{rows:[{ref:"badcafe",status:"unresolved"}],omitted:0})).toBeUndefined();
});
it("checks the half-open interval and displays the next local date when UTC has not yet rolled over",()=>{
  const rows = [version("1",shift.startAt.toISOString()),version("2",shift.endAt.toISOString()),
    version("3","2026-03-08T16:01:00Z"),version("4","2026-03-08T01:52:37.999Z")];
  const x = commitClock(shift,"Asia/Shanghai",{rows,omitted:0});
  expect(x).toMatchObject({ within:1,after:2,before:1,days:["2026-03-08","2026-03-09"] });
  expect(x?.description).toContain("2026-03-09 00:01:00");
});
it("uses the local calendar across New Year and a DST transition",()=>{
  const year = commitClock(shift,"Asia/Shanghai",{rows:[version("1","2026-12-31T16:01:00Z")],omitted:0});
  expect(year?.days).toEqual(["2027-01-01"]);
  const spring = commitClock(shift,"America/New_York",{rows:[version("a","2026-03-08T06:59:59Z"),
    version("b","2026-03-08T07:00:00Z")],omitted:0});
  expect(spring?.first).toBe("2026-03-08 01:59:59");
  expect(spring?.last).toBe("2026-03-08 03:00:00");
});
it("does not publish model-inferred Git dates in reasons, alternatives, suggestions or subtasks",()=>{
  const wrong = "提交集中在本人次日 03/08 晚间，与调研的时段不符";
  for (const item of [{explanation:wrong},{alternative:wrong},{nextStep:wrong},
    {tasks:[{ref:"T1",reason:wrong,status:"unknown" as const,checks:[]}]},
    {explanation:"申报时段在3月9日，提交更早"},{explanation:"远端提交时刻为 20:30"}]) {
    expect(()=>verifyNarrative({...vote,...item},true,18000,"",clock)).toThrow(InvalidAssessment);
  }
  expect(verifyNarrative(vote,true,18000,"",clock)).toBe(vote);
  expect(()=>verifyNarrative({...vote,alternative:"发票日期是次日"},false)).not.toThrow();
  expect(()=>verifyNarrative({...vote,alternative:"本次提交通过 7/8 项检查"},true,18000,"",clock)).not.toThrow();
  const x = recoveryPlan(new InvalidAssessment("版本日期不一致"),1,new Date(0));
  expect(x.retryAt).not.toBeNull();
  expect(x.reason).toContain("员工无需补交");
});
it("keeps pasted multiline results in their source fields even with embedded field labels",()=>{
  const rows=claimReferences([{ field:"申报",text:"处理账号审核\n工作结果=仍属于申报" },
    {field:"工作结果",text:"1. 接口并发通过\r\n2. 补充版本号\n下一步=仍然是结果"}]);
  expect(rows.map(v=>v.field)).toEqual(["申报","申报","工作结果","工作结果","工作结果"]);
  expect(rows.map(v=>v.ref)).toEqual(["C1","C2","C3","C4","C5"]);
});
it("presents the two matched time slots without exposing peer content or changing the verdict",()=>{
  expect(needsPlacementCheck("查到本单的三个改动",undefined)).toBe(false);
  expect(needsPlacementCheck("查到本单的三个改动",{start:"13:30",otherStart:"17:50"})).toBe(true);
  expect(needsPlacementCheck("两栏不同，但存在跨时段延续",{start:"13:30",otherStart:"17:50"})).toBe(false);
  const f = {submission:{工作内容:"定位数据库问题",工作结果:"静态检查处理完成"},reviewFinishedAt:"2026-03-08",
    timeline:{resultPlacement:{start:"13:30",otherStart:"17:50"}},read:1,expected:3};
  const focus = reviewFocus(f,[]);
  expect(focus?.question).toMatch(/13:30.*17:50.*填反/);
  expect(JSON.stringify(focus)).not.toContain("数据库");
  expect(reviewFocus({...f,serviceIncident:true},[])).toBeUndefined();
  expect(reviewFocus({...f,timeline:{resultPlacement:{start:"13:30",otherStart:"25:00"}}},[])).toBeUndefined();
});
it("separates job groups from aggregate results without sending the name or attributing a suite to a test",()=>{
  const job = { name:"Platform API · internal",head_sha:a.sha,app:{slug:"github-actions"},conclusion:"success" };
  const groups=checkFamilies({total_count:5,check_runs:[job,{...job,name:"Browser / 3",conclusion:"failure"},
    {...job,name:"Browser / 4",conclusion:"skipped"},{...job,head_sha:b.sha},{...job,app:{slug:"other"}}]},a.sha);
  expect(groups).toEqual([{family:"接口",passed:1,failed:0,other:0},{family:"浏览器",passed:0,failed:1,other:1}]);
  expect(JSON.stringify(groups)).not.toContain("internal");
});
