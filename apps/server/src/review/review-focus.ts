import { z } from "zod";
import { durationLabel, plainReview } from "./explanation.js";

// A short, read-only guide for a still-pending manual decision. The original
// assessment remains available as recorded. Never reclassify an old decision.
const pair = z.array(z.object({
  pass: z.enum(["primary","countercheck"]), gap: z.enum(["task","evidence","duration"]),
  workload: z.enum(["uncertain","consistent"]),
  checks: z.array(z.object({status:z.enum(["unknown","supports"])})).min(1),
  tasks: z.array(z.object({ref:z.string(),status:z.enum(["unknown","supports"])})).optional(),
})).length(2);
const subjects = z.array(z.object({ref:z.string(),text:z.string()}));
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const matchedResults = z.object({
  timeline:z.object({resultPlacement:z.object({start:clock,otherStart:clock})}),
  submission:z.object({工作内容:z.string().trim().min(1),工作结果:z.string().trim().min(1)}),
});
const timing = z.object({
  context: z.object({start:z.iso.datetime(),end:z.iso.datetime(),timezone:z.string()}),
  seconds: z.int().positive(),
  investigation: z.object({github:z.object({complete:z.literal(true),pace:z.object({
    thin:z.literal(true), points:z.array(z.iso.datetime({offset:true})).min(1).max(500),
    substantiveCommits:z.int().positive(), files:z.int().positive(),
  })})}),
});
const shared = z.object({
  receipt:z.object({count:z.int().min(2)}), repeated:z.literal(false),
  investigation:z.object({releases:z.object({observed:z.array(z.string()),partial:z.boolean()}).optional()}),
});

export function reviewFocus(facts: Record<string,unknown>, findings: unknown) {
  const placement = matchedResults.safeParse(facts);
  if (placement.success && !facts.serviceIncident && facts.reviewFinishedAt) {
    const { start,otherStart } = placement.data.timeline.resultPlacement;
    if (start !== otherStart) return {
      verified: "核验时，本人 " + start + " 这一单的结果与 " + otherStart + " 那一单的工作内容相符，另一单的结果也对应本单。",
      question: "请先核对 " + start + " 和 " + otherStart + " 两单的工作结果是否填反。",
      action: "对照两单的工作内容与工作结果。若确为延续工作，核实衔接即可。若填反，只需在对应原单调整结果栏，无需重复提交材料。",
    };
  }
  if (facts.serviceIncident || facts.repeated || !facts.reviewFinishedAt ||
      facts.read !== facts.expected || !facts.read) return;
  const votes = pair.safeParse(findings);
  if (!votes.success || new Set(votes.data.map(v => v.pass)).size !== 2) return;
  const timeline = facts.timeline as { same?: number; overlaps?: unknown[]; flags?: string[] } | undefined;
  if (timeline?.same || timeline?.overlaps?.length || timeline?.flags?.includes("时长与休息算式不符")) return;
  if (votes.data.every(v => v.gap === "duration" && v.workload === "uncertain")) {
    const data = timing.safeParse(facts);
    if (!data.success) return;
    const {context,seconds,investigation} = data.data;
    const {points,substantiveCommits,files} = investigation.github.pace;
    const times = points.map(p => Date.parse(p)).sort((a,b) => a-b);
    const start = Date.parse(context.start), end = Date.parse(context.end);
    if (times.length !== substantiveCommits || times.some(t => t < start || t >= end) ||
        end-start < seconds*1000) return;
    let local: Intl.DateTimeFormat;
    try {
      local = new Intl.DateTimeFormat("zh-CN", { timeZone:context.timezone,month:"2-digit",
        day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23" });
    } catch { return; }
    const bounds = [start,...new Set(times),end];
    const windows = bounds.slice(1).map((to,i) => ({from:bounds[i]!,to}));
    const gap = windows.sort((a,b) => (b.to-b.from)-(a.to-a.from))[0]!;
    const span = Math.floor((times.at(-1)!-times[0]!)/1000);
    return {
      verified:"本单净报 " + durationLabel(seconds) + "。已核实 " + substantiveCommits +
        " 次本人改动、" + files + " 处文件变更" + (span ? "，首末提交相隔 " + durationLabel(span) : "") + "。",
      question:"提交记录没有覆盖完整过程。提交间隔可能包含本地开发和验证，不能据此扣减工时。",
      action:"先在已有材料中核对 " + local.format(gap.from) + " 至 " + local.format(gap.to) +
        " 的一处排查或验证记录，确认当时做了什么、得到什么结果。",
    };
  }
  if (votes.data.some(v => v.gap === "duration")) return;
  const matched = shared.safeParse(facts);
  if (!matched.success) return;
  // Prefer a remaining item identified in both passes. Do not conflate a
  // shared notification with proof of a different task on the same form.
  const items = subjects.safeParse(facts.tasks);
  const unknown = items.success && items.data.find(item => votes.data.every(v =>
    v.tasks?.some(t => t.ref === item.ref && t.status === "unknown")));
  const task = unknown && plainReview(unknown.text, 42);
  const subject = task ? "「" + task + "」" : "";
  const releases = matched.data.investigation.releases;
  const count = releases?.observed.length;
  return {
    verified:"同一封邮件内的 " + matched.data.receipt.count + " 条通知已匹配，共用截图无需重传。" +
      (count ? "申报时段内另查到 " + (releases?.partial ? "至少 " : "") + count + " 次项目发布成功回执。" : ""),
    question:count ? "发布记录没有标注操作者或具体功能，尚需核实" + (subject || "本人本轮完成的改动") + "。"
      : "邮件能确认通知已发出，但还无法从这封邮件确认" + (subject || "本轮申报的工作结果") + "。",
    action:count ? "请核对一项已上线功能的实际操作反馈及其与本人的关联，无需再证明服务上线。"
      : "请先在原截图或原单说明中核对一处具体操作和对应反馈，无需补交整套材料。",
  };
}
