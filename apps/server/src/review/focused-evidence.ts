import type { Reading } from "./evidence.js";
import type { Result } from "./assessment.js";
import type { ChangeSummary } from "./github-activity.js";

// Coalesce nearby short log lines without mixing files, PDF pages, OCR
// coordinates or redactions. Keep the source line interval on every excerpt.
export function groupLogLines(parts: Reading["parts"]) {
  if (parts.length < 80) return parts;
  const out: Reading["parts"] = [];
  let row: { entry: string; start: number; end: number; text: string } | undefined;
  const flush = () => {
    if (row) out.push({ at: row.entry + " · 第 " + row.start + (row.end === row.start ? "" : "–" + row.end) +
      " 行", text:row.text });
    row = undefined;
  };
  for (const p of parts) {
    const match = /^(压缩包第 \d+ 项 · (?:zip · 压缩包第 \d+ 项 · )?\w+) · 第 (\d+) 行$/.exec(p.at);
    if (!match || p.box || p.score !== undefined || p.text.includes("[已隐去]")) {
      flush();
      out.push(p);
      continue;
    }
    const line = Number(match[2]);
    if (row && row.entry === match[1] && line > row.end && line - row.end < 4 && row.text.length + p.text.length < 175) {
      row.end = line;
      row.text += "\n" + p.text;
    } else {
      flush();
      row = { entry:match[1]!, start:line, end:line, text:p.text };
    }
  }
  flush();
  return out;
}

export function commitExcerpts(row: ChangeSummary, repo: string | undefined) {
  const at = "GitHub 提交 " + row.sha.slice(0,12);
  const checks = !row.checks ? "没有云端检查记录" : "检查通过 " + row.passed + "/" + row.checks;
  const eligibility = row.merge ? "合并，不能归作独立改动" : !row.committedInWindow ? "提交时间在窗口外" :
    row.strong || row.corroborated ? "已校验身份和时间" : "仅供背景，不单独证明交付";
  const parts = [
    { at, text: [repo, row.title, eligibility, "提交 " + row.committed, "编写 " + row.authored, checks].join(" · ") },
    { at:at+" · 变更统计", text:(row.branches.length ? "分支 " + row.branches.join("、") : "由原单提交编号直接定位") + "。核对 " + row.files + " 个文件，实质变化 " +
      row.substantive + " 个，测试文件 " + row.tests + " 个，生成文件 " + row.generated +
      " 个，缺失或不全的补丁 " + row.patchGaps + " 个。剔除格式和注释后 " + row.meaningfulLines +
      " 行变化。匹配词 " + (row.matches.join("、") || "无") },
  ];
  if (row.families?.length) {
    const summary = row.families.map(b => b.family + "通过 " + b.passed + "、失败 " + b.failed +
      (b.other ? "、其他状态 " + b.other : "")).join("。");
    parts.push({ at:at+" · 检查分组", text:"本版本 GitHub Actions 按任务名归类。" + summary +
      "。仅说明对应检查任务的状态，不能推出某个用例的结果，也不能将其他检查失败归到本项工作。" });
  }
  for (const [i,r] of (row.receipts??[]).entries()) {
    const state=r.status==="pass"?"通过":"未通过";
    const where=r.head===row.sha?"本提交":"直接后继提交 "+r.head.slice(0,12)+"，仅更新依赖锁文件";
    parts.push({at:at+" · 用例回执 "+(i+1),text:
      "变更清单第 "+r.file+" 项的第 "+r.declaration+" 个新增用例"+(r.topics.length?"（"+r.topics.join("、")+"）":"")+"，在"+where+"的运行 "+r.run+
      "、任务 "+r.job+" 中按完整用例名匹配到"+state+"记录。时间 "+r.at+
      (r.during?"，在申报时段内":"，在申报时段外，仅作后续背景")+
      (r.jobPassed?"。":"。该任务整体未通过。")+"该结果仅适用于此用例，不能证明全部测试或整段工时。"});
  }
  for (const d of row.dependencies ?? []) {
    parts.push({ at: at + " · 依赖版本 " + d.name,
      text: "package-lock.json 中 " + d.name + " 从 " + d.from + " 变为 " + d.to + "，仅核实版本变化，不证明审计或测试通过" });
  }
  for (const [i, change] of row.locations.entries()) {
    parts.push({ at: at + " · 文件 " + (i+1), text: [
      change.path, change.kind, change.complete ? "差异已读" : "差异不完整",
      change.hunks + " 处差异块，" + change.lines + " 行有效变化",
      change.addedTopics.length ? "新增内容涉及 " + change.addedTopics.join("、") : "",
      change.terms.some(t => !change.addedTopics.includes(t))
        ? "改动行与申报有关的术语（含移除）" + change.terms.filter(t => !change.addedTopics.includes(t)).join("、") : "",
      change.assertionsAdded || change.assertionsRemoved ? "断言行新增 " + change.assertionsAdded + "、移除 " +
        change.assertionsRemoved + "，仅证明用例变更" : "",
      change.resultMarkers ? "记录中有测试结果文字，需区分自述和实际检查" : "",
    ].filter(Boolean).join(" · ") });
  }
  return parts;
}

const critical = /(?:权限|失败|未通过|冲突|撤销|异常|不一致|error|failed|mismatch|timeout)/i;
const outcome = /(?:反馈|已完成|验证|通过|测试结果|检查通过|断言|基准|预期|实际|已保存|提交成功|未发布|待验证|成功|工作量|PASS|expect|assert|result|status|test|success|output|duration|latency|trace)/i;
const contextLine = /(?:20\d\d[年./-]\d{1,2}|[0-2]?\d:\d\d|[a-f0-9]{9,40}|\.tsx?|\.py|\.sql|\.vue|复现|回归|日志)/i;
const traceLine = /(?:\b(?:PASS|FAIL|ERROR|WARN|INFO|Traceback|assert|expected|received|diff|exit code|status code)\b|\b\d\d?:\d\d:\d\d\b|\.test\.|\b[a-f\d]{9,40}\b)/i;
function words(text: string) {
  return [...new Set(text.toLowerCase().match(/[a-z][a-z0-9_-]{2,40}|[\u4e00-\u9fff]{2,4}/gu) ?? [])].slice(0,96);
}

// Identify previously uncited places to re-open. A search hit is a locator,
// never a vote. Do not use prior model explanations as system instructions.
export function focusEvidence(readings: Reading[], passes: Result[][], subject: string,
  verified?: (check: Result["checks"][number]) => boolean) {
  if (passes.length !== 2 || passes.some(pass => !pass.length)) return;
  const decisions = passes.flat();
  if (decisions.some(r => r.gap === "dispute" || r.gap === "system" || r.decision === "missing_result" || r.workload === "conflict" ||
      r.checks.some(check => check.status === "contradicts") || r.tasks?.some(t => t.status === "contradicts"))) return;
  // Two positive opinions can still rely on the same self-report. Reopen
  // uncited primary material for that specific task without changing its vote.
  const needsSource = (t: NonNullable<Result["tasks"]>[number]) => t.status === "unknown" ||
    (!!verified && t.status === "supports" && !t.checks.some(c => c.status === "supports" && verified(c)));
  const uncertain = decisions.filter(r => r.decision === "uncertain" || r.workload === "uncertain" ||
    r.tasks?.some(needsSource));
  if (!uncertain.length) return;
  const terms = words(subject + " " + uncertain.map(v => v.nextStep).join(" "));
  const seen = new Set(decisions.flatMap(v => v.checks.map(check => check.id + ":" + check.at)));
  const refs = new Set(uncertain.flatMap(r => r.tasks?.filter(needsSource).map(t => t.ref) ?? []));
  for (const r of uncertain) if (r.gapTaskRef) refs.add(r.gapTaskRef);
  const hits = readings.flatMap((r,i) => {
    if (r.source === "申报正文" || r.source === "本人提供的文字") return [];
    const ranked = r.parts.flatMap((p,j) => {
      if (seen.has(r.id + ":" + p.at) || p.text.length < 5 || (p.score ?? 1) < 0.75) return [];
      const body = p.text.toLowerCase();
      const matched = terms.reduce((count,term) => count + Number(body.includes(term)),0);
      const score = Math.min(4,matched) * 2 + 3 * Number(critical.test(body)) + 3 * Number(outcome.test(body)) +
        Number(contextLine.test(body)) + 2 * Number(body.includes("断言行") || body.includes("改动行与申报")) +
        3 * Number(traceLine.test(body) && (matched || outcome.test(body)));
      return score >= 3 ? [{ material:i+1, part:j+1, at:p.at, score }] : [];
    }).sort((a,b) => b.score-a.score || a.part-b.part);
    // A verbose log should not crowd out another exported sample, a failure
    // screenshot or a later report. Retain the best hit per file first.
    const byFile = new Map<string,typeof ranked[number]>();
    for (const hit of ranked) {
      const origin = /^(压缩包第 \d+ 项(?: · zip · 压缩包第 \d+ 项)?)/.exec(hit.at)?.[1];
      if (origin && !byFile.has(origin)) byFile.set(origin,hit);
    }
    return [...new Set([...byFile.values(),...ranked])].slice(0,8);
  }).sort((a,b) => b.score-a.score || a.material-b.material).slice(0,16);
  if (!hits.length) return;
  // A complete, independently grounded reading already examined all the
  // originals. Do not pay to repeat it or let a new vote displace it. When
  // independence is unclear (e.g. OCR), both readers must still re-check.
  const reviewSlots = passes.flatMap((pass,i) => verified && pass.length === 1 && pass.every(r =>
    r.decision === "supported" && r.workload === "consistent" && (!r.gap || r.gap === "none") &&
    r.tasks?.length && r.tasks.every(t => t.status === "supports" && !needsSource(t)) &&
    r.checks.every(c => c.status === "supports" || c.status === "unknown")) ? [] : [i]);
  return { tasks:[...refs], locations:hits.map(({material,at}) => ({ material, at })), reviewSlots,
    instructions:"逐项回查未引用的原件位置。每项都要找能直接核对该任务的原件。本人自述或汇总不能独立作证。查到对应改动时将其具体片段关联到该任务，找不到就指出缺哪步。定位提示本身不是证据。区分实现、执行和上线，未申报的阶段不要求验收。" };
}
