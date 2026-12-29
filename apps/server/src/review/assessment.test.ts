import { expect, it } from "vitest";
import type { Reading } from "./evidence.js";
import { claimReferences, InvalidAssessment, referencePacket, validateReading } from "./assessment.js";
import { communicationOnly, imageContext } from "./image-context.js";
import { timeReasons } from "./explanation.js";
import { searchEvidence } from "./investigation.js";

const files: Reading[] = [
  { id: "a", version: 3, source: "github.com", fingerprint: "internal", weak: false, parts: [
    { at: "原文", text: "自述不能佐证" },
    { at: "GitHub 提交 abcdef", text: '{"title":"搜索模块改动","checks":0}' },
  ] },
  { id: "b", version: 2, source: "附件", fingerprint: "private", weak: false,
    parts: [{ at: "第 9 页", text: "经过回归，空输入时已出现提示" }] },
];
const packet = referencePacket(files);
const claims = claimReferences("搜索模块改动\n工作结果=空输入时已出现提示\n阻塞=\n下一步=");
const answer = {
  claimRef: "C2", supports: ["M1.1", "M2.1"], unknown: [], contradicts: [], bill: null,
  explanation: "搜索模块改动与回归记录相符", workload: "consistent", decision: "supported",
  nextStep: "", alternative: null,
};
it("links each side of a result-placement finding to the correct submitted field",()=>{
  const packet=referencePacket(files);
  const placement={status:"misplaced",taskRef:"C1",resultRef:"C2"};
  const parse=(change:object,decision="uncertain")=>validateReading(
    JSON.stringify({...answer,decision,placement:{...placement,...change}}),files,claims,packet,true);
  expect(parse({}).placement).toEqual(placement);
  for (const change of [{taskRef:"C2"},{resultRef:"C1"},{taskRef:"C42"},{resultRef:"T1"}])
    expect(()=>parse(change)).toThrow(InvalidAssessment);
  expect(()=>parse({},"supported")).toThrow(InvalidAssessment);
});
it("recognizes group instructions as communication and keeps broken OCR apart from execution evidence", () => {
  const parts = ["团队（7）","大家记得","在平台侧边栏","开启通知","谢谢伙伴们","ai","yong","dao","通","知","开","启","设置","项"]
    .map((text,i) => ({at: "截图 · 第 " + (i+1) + " 行", score:0.96, text}));
  const chat = { ...files[1]!, source: "附件正文或识别结果", parts, weak:true };
  expect(imageContext(chat)).toMatchObject({announcement:true, fragmented:true});
  expect(communicationOnly(chat,"通知设置开发","已上线")).toBe(true);
  expect(communicationOnly(chat,"向成员发布公告","群内通知了使用步骤")).toBe(false);
  expect(imageContext({...chat, parts:parts.slice(2,4)})).toBeUndefined();
  const tagged = referencePacket([chat]);
  expect(tagged.anchors.size).toBe(parts.length);
  const parse = (explanation:string) => validateReading(JSON.stringify({...answer,
    supports:["M1.2"], explanation}),[chat],claims,tagged,true);
  expect(()=>parse("图片显示平台侧栏和已开启的设置按钮")).toThrow(InvalidAssessment);
  expect(parse("消息提到入口，不能确认已开启通知").explanation).toContain("消息");
});

const verify = (fields: Record<string, unknown>) =>
  validateReading(JSON.stringify({ ...answer, ...fields }), files, claims, packet, true);

it("resolves short references only from the current immutable packet without asking for copied JSON", () => {
  expect(JSON.stringify(packet.materials)).not.toMatch(/internal|private|自述不能佐证/);
  expect(verify({})).toMatchObject({
    claim: "空输入时已出现提示", checks: [
      { at: "GitHub 提交 abcdef", id: "a", quote: files[0]!.parts[1]!.text },
      { at: "第 9 页", id: "b", quote: "经过回归，空输入时已出现提示" },
    ],
  });
  expect(verify({ supports: [], contradicts: ["M1.1"], unknown: ["M2.1"], decision: "uncertain" })
    .checks.map(c => c.status)).toEqual(["contradicts", "unknown"]);
});

it("renders internal claim and material labels in prose without touching locations or cited text", () => {
  const checked = verify({explanation:"C1中的操作和C2相符，M2.1中显示提示已出现",nextStep:"核对M1的变更"});
  expect(checked.explanation).toBe("工作描述中的操作和工作结果相符，第 2 份材料中显示提示已出现");
  expect(checked.nextStep).toBe("核对第 1 份材料的变更");
  expect(checked.checks[1]?.at).toBe("第 9 页");
});

it("keeps distinct references to the same source, including an unresolved section", () => {
  const group = [{ ...files[1]!, parts: [{at:"第 1 页", text:"订单搜索已完成"}, {at:"第 2 页", text:"验收进度未知"}] }];
  const indexed = referencePacket(group);
  const output = validateReading(JSON.stringify({ ...answer, bill:undefined, supports:["M1.1"], unknown:["M1.2"] }),
    group, claims, indexed, true);
  expect(output.checks).toMatchObject([{at:"第 1 页",status:"supports"},{at:"第 2 页",status:"unknown"}]);
  expect(output.bill).toBeNull();
});

const taskFiles = [{ ...files[1]!, parts: [
  { at: "第 1 页", text: "搜索表单已显示空值提示" },
  { at: "第 2 页", text: "回归范围暂未覆盖导出功能" },
] }];
const taskPacket = referencePacket(taskFiles);
const evaluateTasks = (tasks: unknown[], fields: Record<string, unknown> = {}) =>
  validateReading(JSON.stringify({ ...answer, supports: ["M1.1"], tasks, ...fields }),
    taskFiles, claims, taskPacket, true, ["T1", "T2"]);
const search = { ref: "T1", status: "supports", refs: ["M1.1"], reason: "有空值反馈" };
const exportTask = { ref: "T2", status: "unknown", refs: ["M1.2"], reason: "没有导出结果" };

it("retains valid task-only context without manufacturing a new supporting citation", () => {
  const result = evaluateTasks([{ ...search, refs: ["M1.1", "M1.2"] }, exportTask],
    { decision: "uncertain", workload: "uncertain" });
  expect(result.checks.map(c => c.status)).toEqual(["supports", "unknown"]);
  expect(result.tasks?.[0]?.checks.map(c => c.status)).toEqual(["supports", "unknown"]);
  expect(result.tasks?.[1]?.checks).toEqual([{ ...taskPacket.anchors.get("M1.2"), status: "unknown" }]);
});

it("does not use extra context to prove or contradict a claim, replace coverage or invent a source", () => {
  for (const status of ["supports", "contradicts"])
    expect(() => evaluateTasks([search, { ...exportTask, status }])).toThrow(InvalidAssessment);
  for (const ref of ["M1.3","M2.1","M1","T1","C1"])
    expect(() => evaluateTasks([search, { ...exportTask, refs: [ref] }])).toThrow(InvalidAssessment);
  expect(() => evaluateTasks([search])).toThrow(InvalidAssessment);
  expect(() => evaluateTasks([search, exportTask], { supports: [] })).toThrow(/漏核材料/);
  expect(() => evaluateTasks([search, exportTask], { unknown: ["M1"] })).toThrow(/完整片段编号/);
  expect(() => evaluateTasks([search, { ...exportTask, status: "supports" }],
    { unknown: ["M1.2"] })).toThrow(InvalidAssessment);
  expect(() => evaluateTasks([search, exportTask], { contradicts: ["M1.1"] })).toThrow(InvalidAssessment);
});

it.each([
  { supports: ["M1.1", "M9.1"] }, { supports: ["M1.1"] }, { supports: ["M1.1", "M1.1"] },
  { contradicts: ["M1.1"] }, { claimRef: "C9" }, { workload: undefined },
  { supports: [{ ref: "M1.1", decision: "supported" }] }, { explanation: "" },
  { explanation: "具体核对依据、结论和未确认之处" }, { adminOverride: true },
])("refuses missing, repeated, cross-packet, fabricated or malformed evidence %j", fields => {
  expect(() => verify(fields)).toThrow(InvalidAssessment);
});

it("never quotes redactions, splits surrogate pairs or accepts a one-character corroboration", () => {
  const text = "字".repeat(178) + "🧪" + "某" + "[已隐去]" + "甲";
  const group = [{ ...files[1]!, parts: [{ at: "p1", text }] }];
  const indexed = referencePacket(group);
  const values = [...indexed.anchors.values()].map(x => x.quote);
  expect(values.join("")).toBe(text.replace("[已隐去]", ""));
  expect(values.every(v => !/[\uD800-\uDFFF]/u.test(v))).toBe(true);
  expect(() => validateReading(JSON.stringify({ ...answer, supports: ["M1." + values.length] }),
    group, claims, indexed, true)).toThrow(InvalidAssessment);
});

it("finds late text in authorized documents without treating the search as new evidence", () => {
  const page = "内容".repeat(15000) + "验收结论已归档";
  const source = { ...files[1]!, parts: [{ at: "第 18 页", text: page }] };
  const hits = searchEvidence([files[0]!, source], "验收结论");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ material: 2, part: 1, at: "第 18 页" });
  expect(hits[0]!.excerpt.length).toBeLessThan(250);
  expect(searchEvidence([source], "不存在")).toEqual([]);
});

it("explains exact durations without rounding an excess up or inventing a break", () => {
  const reasons = timeReasons({ flags: ["较长连续时段，未记空档", "自然日累计较长", "滚动 24 小时累计较长"],
    continuous: 21601, days:[{seconds:50400}], rolling:51963, baselineDays:28 }, {dailyHours:14,continuousHours:6});
  expect(reasons[0]).toContain("6 小时 1 秒");
  expect(reasons[1]).toContain("最长 14 小时");
  expect(reasons[2]).toContain("14 小时 26 分钟 3 秒");
});
