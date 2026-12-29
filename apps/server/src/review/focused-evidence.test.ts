import { expect, it, vi, afterEach } from "vitest";
import { claimReferences, referencePacket, validateReading, type Result } from "./assessment.js";
import { coverageRepair, decodeWorkResponse, workChecklist, workPrompt, repairInstruction } from "./work-protocol.js";
import { groupLogLines, focusEvidence } from "./focused-evidence.js";
import { receiptMatches } from "./delivery-evidence.js";
import { submittedBindings, tenantScope } from "./company-github.js";
import { analyzeChanges, type ChangeLocation } from "./github-files.js";
import type { Reading } from "./evidence.js";

const material: Reading = { id:"a", version:1, source:"附件正文或识别结果", weak:true, fingerprint:"one",
  parts:[{ at:"文本第 1 段", text:"课程入口可以访问" }, { at:"文本第 2 段", text:"运行结果 PASS，课程切换恢复成功" }] };
const packet = referencePacket([material]);
const claims = claimReferences("验证课程入口和切换");
const example = {
  claimRef:"C1", citations:[{ ref:"M1.1", status:"supports", tasks:["T1"] },
    { ref:"M1.2", status:"supports", tasks:["T1","T2"] }],
  tasks:[{ ref:"T1", status:"supports",reason:"已能打开" },{ ref:"T2", status:"supports",reason:"课程切换成功" }],
  decision:"supported", workload:"consistent", explanation:"材料记录入口可访问和切换结果", bill:null, gap:"none",
};
const parse = (value:unknown) => validateReading(decodeWorkResponse(JSON.stringify(value),packet,["T1","T2"]),
  [material],claims,packet,true,["T1","T2"]);

it("links each stated gap to a task actually examined in this packet", () => {
  const uncertain = { ...example, decision:"uncertain", gap:"duration", workload:"uncertain" };
  expect(parse({ ...uncertain, gapTaskRef:"T2" }).gapTaskRef).toBe("T2");
  expect(() => parse({ ...uncertain, gapTaskRef:"T3" })).toThrow();
  expect(parse({ ...example, gapTaskRef:null }).gapTaskRef).toBeNull();
});

it("resolves each excerpt once even across tasks; rejects ambiguous polarity, foreign references or an uncovered task", () => {
  const result = parse({...example, citations:[...example.citations, example.citations[1]]});
  expect(result.checks).toHaveLength(2);
  expect(result.tasks?.[1]?.checks[0]).toMatchObject({ at:"文本第 2 段",quote:material.parts[1]!.text });
  for (const edit of [
    { citations:[...example.citations,{...example.citations[0],status:"contradicts"}] },
    { citations:[example.citations[0]] }, { tasks:example.tasks.slice(0,1) },
    { citations:[{...example.citations[1],ref:"M4.1"}] }, { citations:[{...example.citations[1],tasks:["T3"]}] },
    { supports:["M1.1"] }, { decision:"override" }, { citations:[] },
  ]) expect(() => parse({...example,...edit})).toThrow();
  expect(workPrompt(false,true,"submitted")).toContain("本单未申报仓库交付");
  expect(repairInstruction(packet,["T1"],"引用不存在",true)).toContain("M1.1、M1.2");
  const grouped = [{...example.citations[0],ref:1},{...example.citations[1],ref:"2"}];
  expect(parse({...example,citations:{M1:grouped}}).checks).toHaveLength(2);
  expect(()=>parse({...example,citations:{M2:grouped}})).toThrow();
  expect(()=>parse({...example,citations:grouped})).toThrow();
  expect(()=>parse({...example,citations:{M1:[...grouped,{...grouped[0],ref:"999"}]}})).toThrow();
  expect(repairInstruction(packet,["T1"],"净时长",true)).toContain("alternative");
});

it("rechecks missing sources without copying model prose, inventing coverage or accepting a changed vote", () => {
  const weak = { ...material, id:"b", source:"本人提供的文字" };
  const other = { ...weak, id:"c", source:"平台合并通知回执" };
  const all = [material,weak,other], p = referencePacket(all), keys = ["T1","T2"];
  const raw = JSON.stringify({ ...example, explanation:"UNTRUSTED_OUTPUT", citations:{ M1:example.citations } });
  const validate = (canonical:string) => validateReading(canonical,all,claims,p,true,keys);
  expect(() => validate(decodeWorkResponse(raw,p,keys))).toThrow("漏核材料 M2、M3");
  const patch = coverageRepair(raw,p,keys,"漏核材料 M2、M3")!;
  expect(JSON.stringify(patch)).not.toContain("UNTRUSTED_OUTPUT");
  expect(workChecklist(patch.missing,keys).requiredSources.map(m=>m.material)).toEqual(["M2","M3"]);
  const fixed = (citations:unknown) => validate(decodeWorkResponse(JSON.stringify({...example,citations}),p,keys,patch.retained));
  const M2 = [{ ref:"M2.1", status:"unknown", tasks:[] }], M3 = [{ ref:"M3.1", status:"unknown", tasks:[] }];
  expect(fixed({M2,M3}).checks.map(c => c.id)).toEqual(["a","a","b","c"]);
  expect(() => fixed({M2})).toThrow("漏核材料 M3");
  expect(() => fixed({M2:M3,M3})).toThrow("所属材料");
  expect(() => fixed({M1:[{...M2[0],ref:"M1.1"}],M2,M3})).toThrow("不得修改");
  expect(() => fixed({M2,M3:[{...M3[0],ref:"M3.100"}]})).toThrow();
  expect(coverageRepair(raw,p,keys,"时长错误")).toBeUndefined();
});

it("reopens new original locations only once and never tries to erase an explicit contradiction", () => {
  const uncertain:Result = { ...parse(example), checks:parse(example).checks.slice(0,1), decision:"uncertain",
    gap:"evidence", nextStep:"核对课程切换结果" };
  const plan = focusEvidence([material],[[uncertain],[uncertain]],"课程切换");
  expect(plan?.locations).toEqual([{material:1,at:"文本第 2 段"}]);
  for (const other of [{...uncertain,gap:"dispute" as const},{...uncertain,workload:"conflict" as const},
    {...uncertain,checks:[{...uncertain.checks[0]!,status:"contradicts" as const}]}])
    expect(focusEvidence([material],[[uncertain],[other]],"课程切换")).toBeUndefined();
  expect(focusEvidence([material],[[parse(example)],[parse(example)]],"课程切换")).toBeUndefined();
  const unbound = { ...parse(example), checks:parse(example).checks.slice(0,1) };
  expect(focusEvidence([material],[[unbound],[unbound]],"课程切换",()=>false)?.tasks).toEqual(["T1","T2"]);
  expect(focusEvidence([material],[[unbound],[unbound]],"课程切换",()=>true)).toBeUndefined();
});

it("looks beyond a repetitive log for output in a second sample",()=>{
  const unclear={...parse(example),checks:[],decision:"uncertain" as const,gap:"evidence" as const};
  const original={...material,parts:[
    ...Array.from({length:20},(_,i)=>({at:"压缩包第 1 项 · log · 第 "+(i+1)+" 行",text:"15:25:00 ERROR 课程切换失败，请重试"})),
    {at:"压缩包第 2 项 · zip · 压缩包第 1 项 · md · 第 2 行",text:"切换后表头校验通过"},
  ]};
  expect(focusEvidence([original],[[unclear],[unclear]],"课程切换失败")?.locations.map(l=>l.at)).toContain(original.parts.at(-1)!.at);
});

it("coalesces adjacent short log records without dropping data or mixing files, OCR or redactions", () => {
  const log = Array.from({length:120},(_,i)=>({at:"压缩包第 "+(i<60 ? 1 : 2)+" 项 · log · 第 "+(i+1)+" 行",text:"test "+i}));
  const items = [...log,{at:"压缩包第 3 项 · 页 1",text:"报告正文"},{at:"截图 · 第 3 行",score:0.92,text:"截图"}];
  const grouped = groupLogLines(items);
  expect(grouped.length).toBeLessThan(20);
  expect(grouped.flatMap(p => p.text.split("\n"))).toEqual(items.map(p => p.text));
  expect(grouped.some(p => p.text.includes("test 59\ntest 60"))).toBe(false);
  expect(grouped.slice(-2)).toEqual(items.slice(-2));
});

it("extracts actual changed assertion signals without leaking literals or confusing them with a test run", () => {
  const locations:ChangeLocation[] = [];
  const result = analyzeChanges([{filename:"src/order.test.ts",status:"modified",additions:2,deletions:1,
    patch:"@@ -1 +1,2 @@\n-expect(old)\n+expect(NEVER_FORWARD)\n+check(order)"}],"order",locations);
  expect(locations).toMatchObject([{complete:true,hunks:1,terms:["order"],assertionsAdded:1,assertionsRemoved:1,resultMarkers:false}]);
  expect(JSON.stringify([locations,result])).not.toContain("NEVER_FORWARD");
});

it("recognizes only the same batch with two distinct clocks and deadlines, even when the date OCR breaks", () => {
  const rows = [12,14].map((hour,i)=>({ id:String(i),notice:String(i),batch:"same",zone:"Asia/Shanghai",at:new Date(0),
    start:new Date("2026-11-05T"+hour+":00:00+08:00"),deadline:new Date("2026-11-07T09:4"+i+":00+08:00") }));
  const image = (text:string):Reading => ({...material,parts:["时序工作智能",text].map((v,i)=>({
    at:"截图 · 第 "+i+" 行",text:v,score:0.92 }))});
  const actual = image("12:00 补正至11月7日09:40 14:00 补正至11月7日09:41");
  expect(receiptMatches(actual,rows)).toBe(true);
  const fragmented = "12:00 补證室11月07目09:40 14:00 补置室11胃7目 09:41";
  expect(receiptMatches(image(fragmented),rows)).toBe(true);
  for (const invalid of ["09:41","11胃","12:00","07目"]) {
    expect(receiptMatches(image(fragmented.replace(invalid,"00")),rows)).toBe(false);
  }
  expect(receiptMatches(image("补正至11月7日09:40 14:00 补正至11月7日09:41"),rows)).toBe(false);
  expect(receiptMatches(actual,[rows[0]!,{...rows[1]!,batch:"other"}])).toBe(false);
  expect(receiptMatches(actual,[rows[0]!,rows[0]!])).toBe(false);
  expect(receiptMatches(image("12:00 14:00 补正至11月7日09:40"),rows)).toBe(false);
});

afterEach(()=>vi.unstubAllEnvs());
it("never uses a public project as a default, an OCR suggestion or a replacement for an opted-out binding", () => {
  const org = "00000000-0000-4000-8000-000000000001", member="00000000-0000-4000-8000-000000000002";
  const identity = { org,repo:"team/business",repositoryId:90,installation:"81" };
  vi.stubEnv("REVIEW_GITHUB_TENANT",JSON.stringify(identity));
  vi.stubEnv("REVIEW_GITHUB_INSTALLATIONS",JSON.stringify([{org,installation:"81"}]));
  vi.stubEnv("REVIEW_GITHUB_BINDINGS",JSON.stringify([{...identity,project:org,accounts:{[member]:"alex"},accountIds:{[member]:42}}]));
  vi.stubEnv("REVIEW_GITHUB_PUBLIC_LINKS",JSON.stringify([{repositoryId:22,repo:"team/public",identityRepositoryId:90}]));
  const explicit = submittedBindings(org,null,"TEAM/PUBLIC");
  expect(explicit).toMatchObject([{repo:"team/public",accountIds:{[member]:42},repositoryId:22}]);
  expect(tenantScope(explicit[0]!,org)).toBe(true);
  expect(submittedBindings(org,null).map(b=>b.repo)).toEqual(["team/business"]);
  expect(submittedBindings(org,[], "team/public")).toEqual([]);
  expect(submittedBindings(org,null,"team/other")).toEqual([]);
  expect(submittedBindings(member,null,"team/public")).toEqual([]);
});
