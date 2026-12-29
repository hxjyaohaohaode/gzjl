import { expect, it, vi } from "vitest";
import { branchHints, submittedCommits, submittedGitMarkers } from "./submitted-references.js";
import { sourceScope } from "./investigation.js";
import { resolveNamedCommits, type CommitIndex } from "./github-activity.js";
import { analyzeChanges } from "./github-files.js";
import { previousIssue, reciprocalResults, differentIssue } from "./submission-integrity.js";
import { taskList, verifiedCorrection } from "./workload.js";
import { InvalidAssessment, verifyNarrative, type Result } from "./assessment.js";
import { readerFailure } from "./evidence.js";

it("distinguishes explicit version lists, branch names, URLs, denials and plans", () => {
  const note = "已推送 f2e60e010。提交：2748697e6、54c1aceb2、E9A1878F9。推送 f2e60e010";
  expect(submittedCommits(note)).toEqual(["f2e60e010","2748697e6","54c1aceb2","e9a1878f9"]);
  expect(branchHints(note)).toEqual([]);
  expect(submittedGitMarkers("推送 c6b1f51cf")).toEqual([]);
  expect(submittedCommits("送 b0e028671、b03147f25、f13a6c52d。推送 7d9849d05")).toHaveLength(4);
  expect(sourceScope("推送 c6b1f51cf",true)).toBe("repository");
  expect(submittedGitMarkers("分支：abcde1234")).toEqual(["分支：abcde1234"]);
  for (const skip of ["仅提交 20261228","尚未推送 abcdef012","明天提交：cf123ab","推送 f2e60e010 分支",
    "会议纪要：abc12ef90","计划推送 b0e028671、b03147f25", "https://example.org/commit/abc123de","推送 deadbeef-fix",
    "未提交 abcde1234，另已保存文档","仅文档，不需要提交 f2e60e010","推送 f2e60e01099876543210123456789001234567890123456789"])
    expect(submittedCommits(skip),skip).toEqual([]);
  expect(taskList("1. 更新组件 4.1.2\n提交：c6b1f51cf、54c1aceb2。\n2. 检查页面")).toEqual([
    {ref:"T1",text:"更新组件 4.1.2"},{ref:"T2",text:"检查页面"}]);
});

it("binds a named SHA to the account, distinguishes later work and never counts a version twice",async () => {
  const actor = { id: 42, login: "alice" };
  const win = { membershipId:"m",organizationId:"o",startAt:new Date("2026-01-02T02:00Z"),endAt:new Date("2026-01-02T04:00Z") };
  const index:CommitIndex = { complete:true,branchCount:1,headsRead:1,commits:[] };
  const get = vi.fn(async (path:string) => {
    const ref = path.slice(8);
    const when = (ref.startsWith("a") ? win.startAt : win.endAt).toISOString();
    return { sha:(ref.startsWith("f") ? "0" : ref[0]!).repeat(40), author:{ ...actor,id:ref.startsWith("c") ? 23 : 42 },
      commit:{ message:"fix: test a@b.com",author:{ date:when },committer:{date:when} },files:[] };
  });
  const result = await resolveNamedCommits(get,actor,win,index,["aaaaaaa","aaaaaaaa","bbbbbbb","ccccccc","fffffff","../main","AAAAAAA"],"修订");
  expect(result.rows.map(r=>r.status)).toEqual(["in_window","in_window","outside","identity_unconfirmed","unresolved"]);
  expect(result.rows[2]?.committed).toBe(win.endAt.toISOString());
  expect(result.rows[3]?.title).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("a@b.com");
  expect(index.commits.map(c=>c.sha)).toEqual(["a".repeat(40)]);
  expect(get).toHaveBeenCalledTimes(5);
  await expect(resolveNamedCommits(async()=>{throw new TypeError("network");},actor,win,index,["bbbbbbb"],"test")).rejects.toThrow("network");
});

it("checks a named dependency against the complete diff without counting generated work or sharing source",()=>{
  const file = { filename:"client/package-lock.json",status:"modified",additions:1,deletions:2,
    patch:'     "node_modules/domutils": {\n-      "version": "4.0.2",\n-      "resolved": "private url",\n+      "version": "4.1.2",' };
  const detail = analyzeChanges([file],"更新 domutils");
  expect(detail).toMatchObject({ generated:1, substantive:0,meaningfulLines:0,dependencies:[{name:"domutils",from:"4.0.2",to:"4.1.2"}] });
  expect(JSON.stringify(detail)).not.toContain("private url");
  expect(analyzeChanges([file],"修改首页样式").dependencies).toEqual([]);
  expect(analyzeChanges([{...file,additions:2}],"更新 domutils").dependencies).toEqual([]);
});

const judgement:Result = { claim:"排查窗口", decision:"uncertain",gap:"evidence",workload:"uncertain",checks:[],bill:null,
  explanation:"测试已记录，结果栏写的是另一时段的导出任务，与本单对象不符。",nextStep:"请核对本单结果栏的测试结果",alternative:"可能是跨时段延续" };
const base = {primary:[judgement],counter:[judgement],text:judgement.claim,zone:"Asia/Shanghai",seconds:3600,
  round:2,maxRounds:2,previous:"result",parallel:false,overlaps:[],missing:false,systemBlocked:false,dispute:false};

it("requires reciprocal matching, independent confirmations and a distinct correction",()=>{
  const a = "维护学习模块的课程导出与结业时间核对页面";
  const b = "数据库预编译语句复用：对重复出现的参数化 SQL 缓存命名预编译语句";
  const one = {content:a,result:"补充："+b}, two = {content:b,result:"已检查"+a};
  expect(reciprocalResults(one,two)).toBe(true);
  expect(reciprocalResults(one,{content:b,result:"已完成"})).toBe(false);
  expect(reciprocalResults({...one,result:b+"。"+a},two)).toBe(false);
  const pair = { ...base,placement:{start:"12:00",otherStart:"16:00"} };
  expect(verifiedCorrection(pair)?.reason).toMatch(/12:00.*16:00.*贴反/);
  for (const change of [{counter:[]},{previous:"placement"},{systemBlocked:true},{dispute:true},
    {counter:[{...judgement,explanation:"未看见记录"}]}])
    expect(verifiedCorrection({...pair,...change})).toBeNull();
});

it("requires two grounded statements about the result field, without overriding a plausible continuation",()=>{
  const observed:Result={...judgement,placement:{status:"misplaced",taskRef:"C1",resultRef:"C2"},
    checks:[{id:"repo",at:"commit",quote:"test",status:"supports"}]};
  const pair={...base,placement:{start:"12:00",otherStart:"16:00"},primary:[observed],counter:[observed],
    independent:new Set(["repo"])};
  expect(verifiedCorrection(pair)?.reason).toContain("导出任务");
  const distinct = "结果栏填的是预览检查。与申报的导出工作不是同一组结果，也不是跨时段延续。";
  const measured = (explanation:string) => verifiedCorrection({...pair,counter:[{...observed,explanation}]});
  expect(measured(distinct)?.code).toBe("placement");
  for (const wording of ["结果栏与本次工作不是同一组结果。","结果栏与申报不是同一组结果，是跨时段延续。",
    "如果"+distinct,"可能"+distinct,distinct+"是否需要核对？",distinct+"仍需确认归属。"])
    expect(measured(wording)).toBeNull();
  const effort = { ...observed, gap: "duration" as const,
    explanation:"预览项有实际文件变更，但结果栏对应另一组工作，未对应本次交付。" };
  expect(verifiedCorrection({...pair,counter:[effort]})?.code).toBe("placement");
  expect(verifiedCorrection({...pair,primary:[effort],counter:[effort]})).toBeNull();
  expect(verifiedCorrection({...pair,parallel:true,counter:[effort]})).toBeNull();
  expect(verifiedCorrection({...pair,counter:[{...effort,placement:null}]})).toBeNull();
  const provisional = (explanation: string) => ({ ...observed, explanation });
  const first = provisional("原单结果栏写的是另一组预览改动，与本单数据库查询不对应。无法据此确认工作规模与实际投入。");
  const second = provisional("两项改动已有依据，但工作结果补入的却是另一组内容。因此仍不能认定本单工作与投入完全相符。");
  expect(verifiedCorrection({...pair,primary:[first],counter:[second]})?.code).toBe("placement");
  for(const hedge of ["无法确认。","不能确定结果归属。","未能确认两栏是否写反。","不能排除是同一工作延续。",
    "无法确认时长和结果归属。","实际投入无法判断。","有可能是另一单的延续。","无法据此判断是否是跨时段衔接。"])
    expect(verifiedCorrection({...pair,counter:[provisional(first.explanation + hedge)]})).toBeNull();
  for(const changed of [{taskRef:"C3"},{resultRef:"C4"}])
    expect(verifiedCorrection({...pair,counter:[{...observed,placement:{...observed.placement!,...changed}}]})).toBeNull();
  for(const change of [{checks:[]},{placement:{...observed.placement!,status:"continuation" as const}},
    {explanation:"工作结果没有填反，确实属于另一时段的延续。"},{explanation:"无法排除结果错位。"},
    {placement:undefined},{decision:"supported" as const}])
    expect(verifiedCorrection({...pair,counter:[{...observed,...change}]})).toBeNull();
});

it("separates a common unresolved deliverable from two different concerns", () => {
  const gap: Result = { ...judgement, gapTaskRef:"T2",
    tasks:[{ref:"T2",status:"unknown",reason:"未发现本次导出操作的对应反馈",checks:[]}],
    explanation:"记录里有预览操作，未核实导出后的文件是否可读。", nextStep:"请在原单指明导出后读取文件的反馈。" };
  const second: Result = { ...gap, claim:"另一个工作描述", gap:"duration" };
  const input={ ...base, primary:[gap], counter:[second] };
  expect(verifiedCorrection(input)?.code).toBe("evidence");
  expect(verifiedCorrection({...input,primary:[second],counter:[gap]})?.reason).toContain("读取文件");
  for(const change of [{gapTaskRef:null},{gapTaskRef:"T1"},{tasks:[]},{gap:"dispute" as const},
    {decision:"supported" as const},{workload:"conflict" as const}])
    expect(verifiedCorrection({...input,counter:[{...second,...change}]})).toBeNull();
  for(const change of [{systemBlocked:true},{previous:"duration"},{previous:"evidence"},{round:3}])
    expect(verifiedCorrection({...input,...change})).toBeNull();
});

it("recovers only documented empty-field returns and voluntary withdrawals, preserving dispute limits",()=>{
  const prior = { state:"superseded",round:1,decision:"returned",reason:"请在原单补上本轮进展、排查结果或尚未完成的原因，原有材料会保留。",
    facts:{origin:"initial",automation:true,prompt:"review-v9-materials",submission:{工作结果:""}} };
  expect(previousIssue("amendment",prior)).toBe("result");
  for (const changes of [{automation:false},{appealedAt:"2026"},{submission:{工作结果:"具体结果"}},{priorReturn:{}}])
    expect(previousIssue("amendment",{...prior,facts:{...prior.facts,...changes}})).toBeUndefined();
  const first = previousIssue("resubmission",{...prior,decision:"manual",facts:{origin:"initial"}});
  expect(first).toBe("withdrawn");
  expect(verifiedCorrection({...base,previous:first})?.code).toBe("evidence");
  expect(verifiedCorrection({...base,previous:undefined})).toBeNull();
  expect(differentIssue("duration","evidence")).toBe(false);
  expect(differentIssue("evidence","duration")).toBe(false);
});

it("accepts a shared time question across two differently worded claims only with the same independent fact",()=>{
  const check={id:"file",at:"测试记录",quote:"2026-01-01 15:10 已输出并核实表头",status:"supports" as const};
  const r={...judgement,gap:"duration" as const,checks:[check],explanation:"已核实导出表头，本次长时间调试过程尚未定位",
    tasks:[{ref:"T1",status:"supports" as const,checks:[check],reason:"表头已输出"}]};
  const input={...base,primary:[r],counter:[{...r,claim:"导出表头"}]};
  expect(verifiedCorrection(input)).toBeNull();
  expect(verifiedCorrection({...input,independent:new Set(["file"])})?.code).toBe("duration");
});

it("accepts different locations only in the same independent original for the same unresolved time question",()=>{
  const one = (at:string,claim:string):Result => {
    const check={id:"material",at,quote:claim,status:"supports" as const};
    return {...judgement, claim, gap:"duration", gapTaskRef:"T1", checks:[check],
      explanation:"测试任务只记录了导出结果，准备和复测过程仍缺少对应的记录。",
      nextStep:"请在原单说明准备、复测的顺序及反馈。",
      tasks:[{ref:"T1",status:"supports",checks:[check],reason:"导出结果已确认"}]};
  };
  for(const [left,right] of [
    ["GitHub 提交 123456789abc","GitHub 提交 123456789abd"],
    ["压缩包第 2 项 · zip · 压缩包第 1 项","压缩包第 2 项 · zip · 压缩包第 3 项"],
  ] as const) {
    const a=one(left+" · 文件 1","导出记录"), b=one(left+" · 文件 2","表头核对");
    const input={...base,primary:[a],counter:[b],independent:new Set(["material"])};
    expect(verifiedCorrection(input)?.code).toBe("duration");
    expect(verifiedCorrection({...input,counter:[one(right+" · 文件 2",b.claim)]})).toBeNull();
    expect(verifiedCorrection({...input,counter:[{...b,gapTaskRef:"T2"}]})).toBeNull();
    expect(verifiedCorrection({...input,independent:new Set<string>()})).toBeNull();
    expect(verifiedCorrection({...input,parallel:true})).toBeNull();
  }
});

it("keeps exact anchored settings, blocks invented settings and contradictory totals in all prose fields",()=>{
  const original = "限流窗口 60 秒";
  const item = {...judgement,explanation:original+"的参数已正确更新，页面结果未定位"};
  expect(verifyNarrative(item,true,7200,original)).toBe(item);
  expect(()=>verifyNarrative(item,true,7200,"限流窗口 30 秒")).toThrow(InvalidAssessment);
  expect(()=>verifyNarrative({...item,alternative:"当天合计 48932 秒"},true,7200,original)).toThrow(InvalidAssessment);
  expect(()=>verifyNarrative({...item,explanation:"申报 60 秒，"+item.explanation},true,7200,original)).toThrow(InvalidAssessment);
  expect(readerFailure("trace /private/source\nValueError: unsupported member\n")).toContain("压缩");
  expect(readerFailure("ValueError: unknown private-data")).toBe("文件无法完整读取");
});
