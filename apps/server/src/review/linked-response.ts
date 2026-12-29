import { z } from "zod";
import { InvalidAssessment, missingFact } from "./assessment.js";

// The author of a finding owns the relationship to each of its sources.
// This wire format has no second, independently editable reverse index.
const relation = z.enum(["supports", "unknown", "contradicts"]);
const excerpt = z.strictObject({
  ref: z.string().trim().max(32).regex(/^M[1-9]\d*\.[1-9]\d*$/),
  status: relation,
});
const item = z.strictObject({
  ref: z.string().regex(/^T[1-9]\d*$/),
  status: relation,
  reason: z.string().trim().min(2).max(450),
  missing: z.preprocess(v => v === "" ? null : v, missingFact.nullish()),
  evidence: z.array(excerpt).max(128),
});
const outcome = z.enum(["verified", "duration", "task", "evidence", "system", "dispute", "missing_result"]);
const bundle = z.object({
  outcome,
  tasks: z.array(item).max(100),
  // A bare background anchor is context only. It may never verify a task.
  background: z.array(z.union([excerpt, excerpt.shape.ref.transform(ref =>
    ({ ref, status: "unknown" as const }))])).max(128).nullish(),
});

type Citation = z.infer<typeof excerpt> & { tasks: string[] };

// Only translate explicit structured statements. The original strict validator
// resolves every claim, excerpt, task, source and placement against this packet.
// No paraphrase, ordinal or previous review may supply a missing relationship.
export function linkedResponse(input: unknown): unknown {
  if (!input || typeof input !== "object" || !("outcome" in input)) return input;
  if (["citations", "supports", "unknown", "contradicts", "decision", "gap"].some(key => Object.hasOwn(input, key)))
    throw new InvalidAssessment("新旧格式混用。只写 outcome、逐项 evidence 和 background");
  const parsed = bundle.safeParse(input);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path;
    if (path?.[0] === "outcome") throw new InvalidAssessment("审核结论格式有误，请只选一个 outcome");
    if (path?.[0] === "background") throw new InvalidAssessment("背景引用须为含 ref 和 status 的对象数组");
    const where = typeof path?.[1] === "number" ? "第 " + (path[1] + 1) + " 项的" : "";
    throw new InvalidAssessment(where + "分项引用格式有误。分项只写 ref、status、reason、可选的 missing 和 evidence 对象数组");
  }
  const { outcome: result, tasks, background } = parsed.data;
  const byRef = new Map<string, Citation>();
  const add = (source: z.infer<typeof excerpt>, key?: string) => {
    const current = byRef.get(source.ref);
    if (current && current.status !== source.status)
      throw new InvalidAssessment("同一片段同时支持和反驳，须重新核对原件，不得合并相反意见");
    if (current && !key) throw new InvalidAssessment("分项证据不应重复列入背景引用");
    if (!current) byRef.set(source.ref, { ...source, tasks: key ? [key] : [] });
    else if (key && !current.tasks.includes(key)) current.tasks.push(key);
  };
  // A quote may prove one operation and be inconclusive for a second.
  // Keep neutral links scoped to the latter. In particular, never let the
  // union of all positive anchors turn the second operation into a success.
  const neutral = new Map<string, Set<string>>();
  for (const row of tasks) for (const source of row.evidence) {
    if (source.status !== "unknown") add(source, row.ref);
    else {
      const refs = neutral.get(row.ref) ?? new Set<string>();
      refs.add(source.ref);
      neutral.set(row.ref, refs);
    }
  }
  for (const row of tasks) for (const ref of neutral.get(row.ref) ?? []) {
    const current = byRef.get(ref);
    if (current?.tasks.includes(row.ref) && current.status !== "unknown")
      throw new InvalidAssessment("同一工作对同一片段给出不同结论，请重新核对");
    if (!current || current.status === "unknown") add({ref,status:"unknown"}, row.ref);
  }
  for (const source of background ?? []) {
    if (source.status === "unknown" && byRef.has(source.ref)) continue;
    add(source);
  }
  const rows = tasks.map(row => {
    const context = [...(neutral.get(row.ref) ?? [])].filter(ref => byRef.get(ref)?.status !== "unknown");
    return {ref:row.ref,status:row.status,reason:row.reason,missing:row.missing,
      ...(context.length ? { context } : {})};
  });
  if (!byRef.size || byRef.size > 128) throw new InvalidAssessment("请按材料核对引用，使用 1 至 128 个不同的真实片段");
  const rest = { ...input } as Record<string, unknown>;
  delete rest.outcome;
  delete rest.background;
  const decision = result === "verified" ? "supported" : result === "missing_result" ? result : "uncertain";
  const gap = result === "verified" || result === "missing_result" ? "none" : result;
  return { ...rest, decision, gap, tasks: rows, citations: [...byRef.values()] };
}
