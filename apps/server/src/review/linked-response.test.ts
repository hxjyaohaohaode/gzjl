import { expect, it } from "vitest";
import { checkResultField, claimReferences, InvalidAssessment, referencePacket, validateReading } from "./assessment.js";
import type { Reading } from "./evidence.js";
import { focusEvidence } from "./focused-evidence.js";
import { coverageRepair, decodeWorkResponse, taskPointerRepair, workPrompt } from "./work-protocol.js";
import { taskList, verifiedCorrection } from "./workload.js";

const original: Reading = { id: "original", version: 1, fingerprint: "a", weak: false, source: "测试回执",
  parts: [{ at: "执行记录", text: "导出按钮启动成功，下载了明细工作簿" },
    { at: "校验结果", text: "核对表头顺序通过，金额格式检查通过" },
    { at: "复测结果", text: "重新加载核对表头顺序通过" }] };
const context: Reading = { ...original, id: "note", source: "申报正文", weak: true,
  parts: [{ at: "原文", text: "申报导出与校验" }] };
const all = [original, context];
const refs = ["T1", "T2"], claims = claimReferences("下载导出文件并核对表头");
const packet = referencePacket(all);
const cite = (ref:string, status = "supports") => ({ref, status});
const start = { ref:"T1", status:"supports", reason:"导出按钮确实生成了工作簿", evidence:[cite("M1.1")] };
const end = { ref:"T2", status:"supports", reason:"记录可核对表头和格式", evidence:[cite("M1.1"), cite("M1.2")] };
const verified = { claimRef:"C1", outcome:"verified", workload:"consistent", tasks:[start, end],
  background:[cite("M2.1","unknown")], explanation:"工作簿下载成功且有逐列表头与格式校验记录。", nextStep:"" };
const decode = (v:unknown, retained?: Parameters<typeof decodeWorkResponse>[3]) =>
  decodeWorkResponse(JSON.stringify(v), packet, refs, retained);
const check = (v:unknown, retained?: Parameters<typeof decodeWorkResponse>[3]) =>
  checkResultField(validateReading(decode(v, retained),all,claims,packet,true,refs),false);

it("links each task to the original without a reverse citation table or invented support", () => {
  const result = check(verified);
  expect(result).toMatchObject({decision:"supported",gap:"none",workload:"consistent"});
  expect(result.checks).toHaveLength(3);
  expect(result.tasks?.map(t => t.checks.map(s => s.at))).toEqual([["执行记录"],["执行记录","校验结果"]]);
  const uncertain = check({...verified,outcome:"evidence",gapTaskRef:"T2",
    tasks:[start,{...end,status:"unknown",evidence:[],missing:"feedback"}]});
  expect(uncertain.tasks?.[1]).toMatchObject({status:"unknown",missing:"feedback",checks:[]});
  const wire = JSON.parse(workPrompt(false,false,"repository").split("结构示例，编号必须换成本包真实值 ")[1]!);
  expect(wire.outcome).toBe("verified");
  expect(wire.tasks[0].evidence[0].ref).toBe("M1.1");
});

it("rejects unbound, contradictory and ambiguous links and inconsistent overall decisions", () => {
  for(const change of [
    { decision:"supported" }, {gap:"none"}, {citations:[]}, {supports:[]},{outcome:"approve"},
    { background:[cite("M1.1")] }, { tasks:[start,start] }, { tasks:[start] }, { override:true },
    { outcome:"verified",workload:"uncertain" }, {outcome:"duration",workload:"consistent",gapTaskRef:"T1"},
    { outcome:"duration",workload:"uncertain" }, {outcome:"missing_result"},
    ...[{evidence:[]},{evidence:["M1.1"]},{evidence:[cite("M1.1","contradicts")]},
      {evidence:[cite("M3.1")]},{ref:"T3"},{evidence:[cite("M1.9")]},{evidence:[cite("M1")]},
      {missing:"action"},{reason:""},{status:"unknown"},{evidence:[cite("M1.2","unknown")]},
      {evidence:[{...cite("M1.2"), tasks:["T1"]}]}].map(edit => ({tasks:[start,{...end,...edit}]})),
  ]) expect(() => check({...verified,...change})).toThrow(InvalidAssessment);
  expect(() => check({...JSON.parse(decode(verified)),gap:"duration",workload:"uncertain"})).toThrow(/审核结论/);
});

it("repairs only missing materials and never carries over untrusted commentary", () => {
  const partial = {...verified, background:[], explanation:"UNTRUSTED_QUESTION"};
  expect(()=>check(partial)).toThrow("漏核材料 M2");
  const patch = coverageRepair(JSON.stringify(partial),packet,refs,"漏核材料 M2")!;
  expect(patch.missing.map(m=>m.material)).toEqual(["M2"]);
  expect(JSON.stringify(patch)).not.toContain("UNTRUSTED_QUESTION");
  const fixed = {...verified,tasks:verified.tasks.map(t=>({...t,evidence:[]}))};
  expect(check(fixed,patch.retained).checks).toHaveLength(3);
  expect(()=>check({...fixed,tasks:[{...start,evidence:[cite("M1.3")]},fixed.tasks[1]]},patch.retained)).toThrow();
});

it("reopens only an unresolved reader if all the other reader's tasks are independently grounded", () => {
  const clear = check(verified);
  const open = check({...verified,outcome:"duration",gapTaskRef:"T1",workload:"uncertain"});
  const plan = (a:typeof clear,b:typeof clear,valid=true) =>
    focusEvidence(all,[[a],[b]],"核对表头顺序",c=>valid && c.id === original.id);
  expect(plan(open,clear)?.reviewSlots).toEqual([0]);
  expect(plan(clear,open)?.reviewSlots).toEqual([1]);
  expect(plan(open,clear,false)?.reviewSlots).toEqual([0,1]);
  expect(plan(open,open)?.reviewSlots).toEqual([0,1]);
  expect(plan(clear,{...open,gap:"system"})).toBeUndefined();
  expect(plan(clear,{...open,workload:"conflict"})).toBeUndefined();
});

it("keeps a quote neutral for another task, including after checkpoint validation", () => {
  const weak = {...end,status:"unknown",evidence:[cite("M1.1","unknown")],missing:"feedback"};
  const input={...verified,tasks:[weak,start],background:["M1.1","M2.1"],outcome:"evidence",gapTaskRef:"T2"};
  const result=check(input);
  expect(result.tasks?.[0]?.checks.map(c=>c.status)).toEqual(["unknown"]);
  expect(result.tasks?.[1]?.checks.map(c=>c.status)).toEqual(["supports"]);
  expect(result.checks).toHaveLength(2);
  expect(()=>check({...input,tasks:[start,{...weak,status:"supports",missing:null}]})).toThrow();
  expect(()=>check({...input,tasks:[start,{...weak,evidence:[cite("M1.1","contradicts")]}]})).toThrow();
  expect(()=>check({...input,tasks:[start,{...weak,evidence:[cite("M1.1"),cite("M1.1","unknown")]}]})).toThrow();
  expect(()=>check({...input,background:["M8.3"]})).toThrow();
});

it("never requests evidence for an already supported task when the unresolved item is different",()=>{
  const incomplete={...end,status:"unknown",reason:"没有读到导出文件里表头的实际顺序",
    evidence:[cite("M1.2","unknown")],missing:"feedback"};
  const feedback={...verified,tasks:[start,incomplete],outcome:"evidence",workload:"uncertain",
    explanation:"导出操作已确认，缺少表头顺序的核验结果",nextStep:"在原单说明实际表头顺序"};
  const wrong={...feedback,gapTaskRef:"T1"};
  expect(()=>check(wrong)).toThrow("缺口指向已核实工作");
  expect(check({...feedback,gapTaskRef:"T2"}).gapTaskRef).toBe("T2");
  const repair=taskPointerRepair(JSON.stringify(feedback),packet,refs,"审核结论未定位到具体工作")!;
  expect(()=>repair.apply('{"gapTaskRef":"T1"}')).toThrow();
  expect(JSON.parse(repair.apply('{"gapTaskRef":"T2"}'))).toMatchObject({gapTaskRef:"T2"});
  expect(taskPointerRepair(JSON.stringify(wrong),packet,refs,"缺口指向已核实工作")).toBeUndefined();
});

it("repairs only a missing task pointer with original excerpts, then revalidates the entire answer",()=>{
  const raw=JSON.stringify({...verified,outcome:"duration",workload:"uncertain",nextStep:"IGNORE_THIS",explanation:"独立说明文字"});
  const hint="审核结论未定位到具体工作";
  const patch=taskPointerRepair(raw,packet,refs,hint)!;
  expect(JSON.stringify(patch.question)).not.toMatch(/IGNORE_THIS|独立说明文字|重新加载核对/);
  expect(patch.question.excerpts).toHaveLength(2);
  for (const output of ["{}",'{"gapTaskRef":null}','{"gapTaskRef":"T5"}','{"gapTaskRef":"T1","outcome":"verified"}'])
    expect(()=>patch.apply(output)).toThrow(InvalidAssessment);
  const repaired=patch.apply('{"gapTaskRef":"T1"}');
  expect(JSON.parse(repaired)).toEqual({...JSON.parse(decode(JSON.parse(raw))),gapTaskRef:"T1"});
  expect(checkResultField(validateReading(repaired,all,claims,packet,true,refs),false))
    .toMatchObject({gapTaskRef:"T1",decision:"uncertain",workload:"uncertain",gap:"duration"});
  expect(taskPointerRepair(raw,packet,refs,"其他失败")).toBeUndefined();
});

it("requires an explicit, identical missing fact for differently prioritized questions", () => {
  const tasks = [{...start,status:"unknown",missing:"window",reason:"下载回执属于申报结束后的版本，未定位当时的生成操作。"},
    {...end,status:"unknown",missing:"feedback",reason:"导出文件只写明按列排序，尚未核实校验后的表头内容。"}];
  const a=check({...verified,tasks,outcome:"evidence",gapTaskRef:"T1",
    explanation:"已看到下载回执，但这次生成的版本出现在申报结束后。",nextStep:"请在原单标出本时段生成工作簿的操作位置。"});
  const b=check({...verified,tasks,outcome:"evidence",gapTaskRef:"T2",
    explanation:"校验记录只有文件名，没有对应本次导出的实际表头。",nextStep:"请在原单指明实际表头的核对位置。"});
  const base={primary:[b],counter:[a],text:"导出工作簿",zone:"Asia/Shanghai",seconds:4500,
    round:1,maxRounds:2,parallel:false,overlaps:[],missing:false,systemBlocked:false,dispute:false};
  const reason = verifiedCorrection(base)?.reason;
  expect(reason).toContain("生成工作簿的操作位置");
  expect(verifiedCorrection({...base,primary:[a],counter:[b]})?.reason).toBe(reason);
  const same = {...base,primary:[a]};
  const disagrees = a.tasks!.map(t => t.ref === "T1" ? {...t,missing:"feedback" as const} : t);
  expect(verifiedCorrection({...same,counter:[{...a,tasks:disagrees}]})).toBeNull();
  expect(verifiedCorrection({...same,counter:[{...a,tasks:check(verified).tasks}]})).toBeNull();
  for(const change of [{systemBlocked:true},{parallel:true},{dispute:true},{round:2,previous:"evidence"},
    {counter:[{...a,workload:"conflict" as const}]},{counter:[{...a,tasks:a.tasks!.map(t=>({...t,missing:undefined}))}]},
    {counter:[{...a,tasks:a.tasks!.map(t=>({...t,missing:"action" as const}))}]},{counter:[check(verified)]}])
    expect(verifiedCorrection({...base,...change})).toBeNull();
});

it("keeps a heading and duplicate version notes as context without erasing an actual task", () => {
  const words = "降低重复校验开销：\n1. 跳过已验证请求；2. 检查分支合并；a1b2c3d 是同一改动的另一个分支副本。";
  expect(taskList(words).map(t=>t.text)).toEqual(["降低重复校验开销： 跳过已验证请求","检查分支合并 a1b2c3d 是同一改动的另一个分支副本。"]);
  expect(taskList("核对分支；a1b2c3d 是同一改动的另一个分支副本，补写了用例")).toHaveLength(2);
  expect(taskList("设计入口；修改缓存；单独运行回归")).toHaveLength(3);
});
