import { expect, it } from "vitest";
import type { Result } from "./assessment.js";
import { focusArtifact, textProof } from "./artifact-review.js";
import type { Reading } from "./evidence.js";

const content = "排查订单导出错列，修复下载按钮";
const outcome = "订单导出后列顺序恢复，下载按钮回归通过";
const report: Reading = { id:"original", version:1, source:"附件正文或识别结果", weak:true, fingerprint:"h",
  parts:[
    {at:"文本第 1 段",text:"订单导出修复前：联表后名称和金额错列，下载按钮不可点"},
    {at:"文本第 2 段",text:"订单导出修复后：列顺序改按字段名映射，下载按钮恢复可点"},
    {at:"文本第 3 段",text:"PGlite 订单导出回归测试 88/88 通过，空值行与重复列均已对照"},
    {at:"文本第 4 段",text:"Edge 订单导出实测，下载按钮可用，文件表头与模板一致"},
  ] };
function pass(file:Reading, rows:number[], ref="T1"):Result {
  const checks=rows.map(i=>({ id:file.id, at:file.parts[i]!.at, quote:file.parts[i]!.text, status:"supports" as const }));
  return {decision:"supported",claim:content,workload:"consistent",gap:"none",nextStep:"",alternative:"",
    checks,explanation:"已核对下载文件和回归反馈",bill:null,tasks:[{ref,status:"supports",reason:"定位到导出记录",checks}]};
}
const left=pass(report,[0,1,2]), right=pass(report,[1,2,3]);
const verify=(file:Reading,l:Result,r:Result,subject=content)=>
  textProof([file],[l],[r],subject,outcome).ids;
it("prevents other files and tasks from inheriting the same archive's proof",()=>{
  const files={...report,parts:report.parts.map((p,i)=>({...p,at:"压缩包第 "+(i===3?2:1)+" 项 · txt · 第 "+(i+1)+" 行"}))};
  const a=pass(files,[0,1,2,3]), b=pass(files,[1,2,3]);
  const proof=textProof([files],[a],[b],content,outcome);
  expect(proof.ids).toEqual([report.id]);
  expect(proof.allows(a.checks[1]!,"T1")).toBe(true);
  expect(proof.allows(a.checks[1]!,"T2")).toBe(false);
  expect(proof.allows(a.checks[3]!)).toBe(false);
});
it("recognizes independently located Chinese before/after evidence plus measured feedback",()=>{
  expect(verify(report,left,right)).toEqual([report.id]);
  expect(verify(report,right,left)).toEqual([report.id]);
  expect(verify(report,left,pass(report,[0,1]))).toEqual([]);
  expect(verify(report,left,pass(report,[1,2],"T2"))).toEqual([]);
  expect(verify(report,left,right,report.parts.map(p=>p.text).join(""))).toEqual([]);
  expect(verify({...report,source:"本人提供的文字"},left,right)).toEqual([]);
});
it("keeps unrelated bundle entries, screenshots, summaries and contradicted checks out",()=>{
  for(const parts of [
    report.parts.map((p,i)=>({...p,at:"压缩包第 "+(i+1)+" 项 · txt · 第 1 行"})),
    report.parts.map(p=>({...p,score:0.99})),
    report.parts.map(p=>({...p,text:p.text.replace("88/88","全部")})),
    report.parts.map(p=>({...p,text:"订单导出功能，已修改，测试完成，结果通过"})),
  ]) {
    const f={...report,parts};
    expect(verify(f,pass(f,[0,1,2]),pass(f,[1,2,3]))).toEqual([]);
  }
  expect(verify(report,left,{...right,checks:[...right.checks,{...right.checks[0]!,status:"contradicts"}]})).toEqual([]);
});
it("reopens only the missing artifact reader for sparse pushes without passing along anyone's vote",()=>{
  const code:Reading = {...report,id:"commit",source:"github.com",weak:false};
  const first=pass(code,[0,1]);
  const combined={...right,checks:[...first.checks,...right.checks],
    tasks:[{...right.tasks![0]!,checks:[...first.checks,...right.checks]}]};
  const plan=(a:Result,b:Result,thin=true)=>focusArtifact([code,report],[a,b],content,outcome,thin);
  const next=plan(first,combined);
  expect(next?.reviewSlots).toEqual([0]);
  expect(plan(combined,first)?.reviewSlots).toEqual([1]);
  expect(next?.locations.map(v=>v.material)).toEqual([2,2,2,2]);
  expect(JSON.stringify(next)).not.toContain(right.explanation);
  expect(plan(first,combined,false)).toBeUndefined();
  expect(plan(left,right)).toBeUndefined();
  expect(plan(first,{...right,gap:"system"})).toBeUndefined();
  expect(plan(first,{...right,workload:"conflict"})).toBeUndefined();
  expect(plan(first,{...right,checks:[{...right.checks[0]!,status:"contradicts"}]})).toBeUndefined();
});
