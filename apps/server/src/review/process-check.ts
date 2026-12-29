import type { Result } from "./assessment.js";
import type { ChangeSummary } from "./github-activity.js";
import { receiptSupports } from "./github-test-receipts.js";

// These are locators in an already authorized reading, not synthetic proof.
// Never join a change in one commit to an unrelated test elsewhere in the repo.
export type ProcessTrace = { implementation: string[]; assertions: string[]; runs: string[] };
type TraceSource = Pick<ChangeSummary, "sha" | "reviewed" | "committedInWindow" | "merge" |
  "strong" | "corroborated" | "patchGaps" | "locations" | "receipts">;

type Candidate = TraceSource & Pick<ChangeSummary, "checks" | "files" | "generated" | "inspected" |
  "substantive" | "matches">;

// A matching log can corroborate work described in another language. It
// cannot promote a failed check, prove an entire suite, or establish hours.
export function corroborateTests<T extends Candidate>(row: T): T {
  if (row.corroborated || row.strong || !row.reviewed || row.merge || !row.committedInWindow ||
      row.patchGaps || row.checks || row.substantive < 2 || row.inspected + row.generated !== row.files) return row;
  const receipts = row.receipts ?? [];
  for (const receipt of receipts) {
    if (!receiptSupports(receipts, receipt)) continue;
    const test = row.locations.find(f => f.ordinal === receipt.file && f.kind === "测试" &&
      f.complete && f.assertionsAdded > 0);
    if (!test) continue;
    const topics = new Set(test.addedTopics.filter(t => receipt.topics.includes(t)));
    if (topics.size < 2) continue;
    for (const file of row.locations) {
      if (file.kind !== "实现或资源" || !file.complete || !file.lines) continue;
      const shared = file.addedTopics.filter(t => test.addedTopics.includes(t));
      if (shared.length < 2 || !shared.some(t => topics.has(t))) continue;
      return { ...row, corroborated: true,
        matches: [...new Set([...shared, ...topics, ...row.matches])].slice(0,16) };
    }
  }
  return row;
}

export function processTraces(rows: TraceSource[]): ProcessTrace[] {
  return rows.flatMap(row => {
    if (!row.reviewed || row.merge || !row.committedInWindow || row.patchGaps ||
        !(row.strong || row.corroborated)) return [];
    const receipts = row.receipts ?? [];
    if (!receipts.length) return [];
    const changes: { at: string; topics: string[] }[] = [];
    const tests = new Map<number, { at: string; topics: string[] }>();
    for (const [i, file] of row.locations.entries()) {
      if (!file.complete || !file.lines) continue;
      const at = "GitHub 提交 " + row.sha.slice(0, 12) + " · 文件 " + (i + 1);
      const item = { at, topics: [...file.addedTopics, ...file.terms] };
      if (file.kind === "实现或资源" && item.topics.length) changes.push(item);
      if (file.kind === "测试" && file.assertionsAdded > 0) tests.set(file.ordinal, item);
    }
    if (!changes.length) return [];
    return receipts.flatMap((receipt, i) => {
      const test = tests.get(receipt.file);
      if (!test || !receiptSupports(receipts, receipt)) return [];
      const implementation = changes.filter(f => f.topics.some(t => test.topics.includes(t)))
        .slice(0,8).map(f => f.at);
      if (!implementation.length) return [];
      return [{ implementation, assertions: [test.at], runs: ["GitHub 提交 " + row.sha.slice(0, 12) + " · 用例回执 " + (i + 1)] }];
    });
  }).slice(0,8);
}

type Check = Result["checks"][number];
export function tracedTask(result: Result, source: string, trace: ProcessTrace, target?: string | null) {
  return result.tasks?.find(task => {
    if (task.status !== "supports" || (target && task.ref !== target)) return false;
    const places = new Set(task.checks.filter(c => c.id === source && c.status === "supports").map(c => c.at));
    return [trace.implementation, trace.assertions, trace.runs].every(list => list.some(at => places.has(at)));
  })?.ref;
}

// A short, otherwise clear case can have one outstanding question about
// effort. Revisit it only if that reader did not jointly consider the
// implementation, an added assertion and the result of a matched test.
export function pendingProcess(
  pair: [Result, Result], source: string, traces: ProcessTrace[], refs: string[],
  eligible: (ref: string, check: Check) => boolean,
) {
  if (!refs.length || !traces.length || pair.some(r => r.placement || r.workload === "conflict" ||
      r.decision === "missing_result" || r.checks.some(c => c.status === "contradicts") ||
      refs.some(ref => !r.tasks?.some(t => t.ref === ref && t.status === "supports" &&
        t.checks.some(c => c.id === source && c.status === "supports" && eligible(t.ref, c)))))) return;
  const positive = (r: Result) => r.decision === "supported" && r.workload === "consistent" &&
    (!r.gap || r.gap === "none");
  const slot = pair.findIndex(r => r.workload === "uncertain" && r.gap === "duration");
  if (slot < 0 || !positive(pair[1 - slot]!)) return;
  const unresolved = pair[slot]!;
  const target = unresolved.gapTaskRef;
  if ((target && !refs.includes(target)) || traces.some(trace => tracedTask(unresolved, source, trace, target))) return;
  return { slot, traces, target };
}

export const processPrompt = "\n仅对投入依据做独立补查，仍须完整核对原件、全部任务及每份材料。"
  + "processCheck 列出同一变更下的实现、测试断言、实际用例回执位置。按文件内容和功能判断三者是否确实属于同一项工作。"
  + "若相关，请把三处摘录分别关联到同一任务，并单独引用其他任务的依据。写清已核实的步骤和仍缺的环节。"
  + "回执不能证明整个申报时段。不要把同秒提交视为短时工作，也不要把没有申报的全套检查、上线或安全审计验收作为必要条件。"
  + "若仅有时长仍缺乏合理解释，outcome 选 duration，workload 选 uncertain，指出缺少依据的具体环节。";
