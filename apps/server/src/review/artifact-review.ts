import { normalizeReviewText } from "@workbench/shared";
import type { Result } from "./assessment.js";
import { linkedClaim } from "./corroboration.js";
import type { Reading } from "./evidence.js";

type Part = Reading["parts"][number];
type Check = Result["checks"][number];
const trace = /(?:\b\d{1,2}:\d\d(?::\d\d)?\b|\b20\d\d[./-]\d{1,2}[./-]\d{1,2}\b|\b[a-f\d]{7,40}\b|\b(?:PASS|FAIL|ERROR|WARN|INFO|Traceback|assert|expected|received|diff|exit code|status code)\b|[\w/-]+\.(?:tsx?|jsx?|py|vue|sql|md|pdf|csv|xlsx)|[+-]{3}\s)/i;
const output = /(?:结果|成功|失败|异常|错误|完成|修订|排除|复现|通过|验证|预期|反馈|确认|测试|修改|结论|\b(?:passed|failed|success|error|test|built|expected|received|fixed|updated|output)\b)/i;
const change = /(?:修复|修改|调整|修订|变更|改动|优化|重构|迁移|执行|更新)[前后]|复现步骤|回归步骤|实际操作|原始行为|实际行为|操作记录|触发条件/u;
const observation = /(?:回归|断言|用例|实测|测试|检查|passed|failed|assertions?|tests?)/i;
function measured(text: string) {
  if (!observation.test(text) || !output.test(text)) return false;
  const counts = /(?:^|[^\d./-])(\d{1,6})\s*\/\s*(\d{1,6})(?![\d./-])/u.exec(text);
  if (counts && +counts[2]! > 0 && +counts[1]! <= +counts[2]!) return true;
  return /\d+\s*(?:项|条|个|组|例)?\s*(?:用例|断言|通过|失败|passed|failed)\D{0,12}\d+\s*(?:项|条|个|组|例)?\s*(?:失败|通过|failed|passed)|(?:实际值|实测值|预期值|返回码|状态码)\s*[：:=]\s*[\w.-]{2,}/iu.test(text);
}

// A bundle is a transport, never a single original. Never pair facts across
// files or take a screenshot's timestamp as the provenance of a text file.
function textGroups(r: Reading) {
  const groups = new Map<string,Part[]>();
  if (!r.weak || r.source !== "附件正文或识别结果") return groups;
  for (const p of r.parts) {
    if (p.score !== undefined || p.box || p.text.includes("[已隐去]")) continue;
    const key = /^文本第 \d+ 段/u.test(p.at) ? "text" :
      /^(压缩包第 \d+ 项(?: · zip · 压缩包第 \d+ 项)?)(?: · |$)/u.exec(p.at)?.[1];
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(p);
    groups.set(key,group);
  }
  return groups;
}

function locate(parts: Part[], id: string, readers: Result[][], claim: string, outcome: string) {
  const claimed = normalizeReviewText(claim + outcome);
  const originals = new Map(parts.map(p => [p.at,p.text]));
  const unique = (v:string) => normalizeReviewText(v).length >= 5 && !claimed.includes(normalizeReviewText(v));
  const usable = (c:Check) => c.id === id && c.status === "supports" &&
    originals.get(c.at)?.includes(c.quote) && unique(c.quote);
  const checks = readers.map(pass => pass.flatMap(r => r.checks.filter(usable)));
  const tasks = readers.map(pass => new Set(pass.flatMap(row => row.tasks?.filter(t =>
    t.status === "supports" && t.checks.some(usable)).map(t => t.ref) ?? [])));
  const commonTasks = [...tasks[0]!].filter(ref => tasks[1]!.has(ref));
  const byReading = checks.map((refs, i) => {
    if (!linkedClaim(claim, outcome || claim, refs.map(c => c.quote)) && !tasks[i]!.size) return false;
    return refs.some(a => refs.some(b => a.at !== b.at && a.quote !== b.quote &&
      ((trace.test(a.quote) && output.test(b.quote)) || (change.test(a.quote) && measured(b.quote)))));
  });
  const intersect = checks[0]!.some(c => checks[1]!.some(k => k.at === c.at && k.quote === c.quote));
  const compatible = !tasks.some(t => t.size) || !!commonTasks.length;
  const confirmed = byReading.every(Boolean) && compatible && intersect;
  // Only send existing locations, never the first reader's text or verdict.
  const candidates = parts.filter(p => unique(p.text));
  const operations = candidates.filter(p => trace.test(p.text) || change.test(p.text));
  const feedback = candidates.filter(p => measured(p.text) || (output.test(p.text) && trace.test(p.text)));
  const locations = operations.some(a => feedback.some(b => a.at !== b.at))
    ? [...new Set([...operations.slice(0,3),...feedback.slice(0,3),...candidates.filter(p =>
        observation.test(p.text) && (output.test(p.text) || /实测|一致|可用/.test(p.text))).slice(0,2)])] : [];
  return {confirmed, byReading, locations, commonTasks, checks};
}

const opposed = (r:Result) => r.workload === "conflict" || r.gap === "dispute" || r.gap === "system" ||
  r.checks.some(c => c.status === "contradicts") || r.tasks?.some(t => t.status === "contradicts");

// Qualify the original excerpts, not every sibling of a matched log inside
// an archive. Keep the full, unfiltered record for audit and conflict checks.
export function textProof(readings:Reading[], primary:Result[], counter:Result[], claim:string, outcome:string) {
  const entries = new Map<string,Map<string,Set<string>>>();
  const key = (c:Check) => JSON.stringify([c.at,c.quote]);
  if (primary.length && counter.length && ![...primary,...counter].some(opposed)) {
    for (const r of readings) for (const parts of textGroups(r).values()) {
      const proof = locate(parts,r.id,[primary,counter],claim,outcome);
      if (!proof.confirmed) continue;
      const allowed = entries.get(r.id) ?? new Map<string,Set<string>>();
      const refs = new Set(proof.commonTasks);
      for (const c of proof.checks.flat()) allowed.set(key(c),refs);
      entries.set(r.id,allowed);
    }
  }
  return {
    ids:[...entries.keys()],
    allows(c:Check, task?:string) {
      if (c.status !== "supports" || !entries.has(c.id)) return true;
      const refs = entries.get(c.id)?.get(key(c));
      return !!refs && (!task || refs.has(task));
    },
  };
}

// Two positive verdicts can still omit the actual operations in a report.
// Reopen at most the deficient reader(s) once, within the normal budget.
// A locator is not proof. The full response must pass every normal gate.
export function focusArtifact(readings:Reading[], pair:[Result,Result], claim:string, outcome:string, thin:boolean) {
  if (pair.some(r => opposed(r) || r.decision !== "supported" || r.workload !== "consistent" ||
      (r.gap && r.gap !== "none") || r.tasks?.some(t => t.status !== "supports"))) return;
  if (readings.some(r => !r.weak && (!thin || r.source !== "github.com") &&
      pair.every(row => row.checks.some(c => c.id === r.id && c.status === "supports")))) return;
  const review = pair.map(r => [r]);
  const choices = readings.flatMap((r,i) => [...textGroups(r).values()].map(parts => ({
    material:i+1, ...locate(parts,r.id,review,claim,outcome),
  })));
  if (choices.some(c => c.confirmed)) return;
  const related = choices.filter(c => c.locations.length).sort((a,b) =>
    Number(b.byReading.some(Boolean))-Number(a.byReading.some(Boolean))).slice(0,2);
  if (!related.length) return;
  const reviewSlots = [0,1].filter(slot => related.some(c => !c.byReading[slot] || c.byReading.every(Boolean)));
  return { tasks: [...new Set(pair.flatMap(r => r.tasks?.map(t => t.ref) ?? []))], reviewSlots,
    locations:related.flatMap(c => c.locations.map(p => ({material:c.material,at:p.at}))),
    instructions:"回查附件中的操作、修改前后差异与实际反馈，分别引用对应原文并关联具体工作。区分本地验证、云端检查和自述。只认原件，定位提示不作证据。若仅有计划、汇总或数字，说明哪一环仍未核实。" };
}
