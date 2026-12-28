import { maskEvidence } from "./github-files.js";

export type ReadLog = { source: string; status: string; reason?: string | undefined; locations?: string[] };
type Finding = {
  claim: string;
  explanation?: string | undefined;
  nextStep?: string | undefined;
  alternative: string;
  checks: { at: string; status: string }[];
  workload?: string | undefined;
};

// Plain text only. Never carry URLs, credentials, raw file excerpts or
// instructions from an untrusted document into a notification.
export function plainReview(value: string, limit = 180) {
  return maskEvidence(value).replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

export function readingIssue(log: ReadLog[], expected: number) {
  const unread = log.flatMap((entry, i) => entry.status === "未读"
    ? ["第 " + (i + 1) + " 项（" + entry.source + "）" + (entry.reason || "没有返回正文")] : []);
  if (expected > log.length) unread.push("还有 " + (expected - log.length) + " 项未读取");
  return unread;
}

export function describeFinding(result: Finding) {
  const issue = result.checks.find(c => c.status !== "supports");
  const claim = plainReview(result.claim, 72);
  const explanation = result.explanation && plainReview(result.explanation);
  const fallback = issue
    ? "「" + claim + "」在" + plainReview(issue.at, 68) + (issue.status === "contradicts" ? "存在需核实的差异" : "缺少对应记录")
    : "核对了「" + claim + "」";
  return {
    claim, explanation: explanation || fallback,
    alternative: plainReview(result.alternative),
    nextStep: result.nextStep ? plainReview(result.nextStep, 120) : undefined,
  };
}

export function reviewSummary(input: {
  subject: string; outcome: string; findings: Finding[]; unread: string[]; gaps: string[];
  github?: undefined | { count: number; inspected: number; complete: boolean; commits: { files: number; checks: number }[] };
  seconds?: number | undefined; approved: boolean; independent: number;
}) {
  const { github, findings, subject, outcome } = input;
  const selected = findings.find(r => r.checks.some(c => c.status !== "supports") ||
    r.workload === "conflict" || r.workload === "uncertain") ?? findings[0];
  const note = selected && describeFinding(selected);
  const parts: string[] = [];
  if (github) {
    const files = github.commits.reduce((total, c) => total + c.files, 0);
    parts.push("时段内查到本人 " + github.count + " 次提交，已读 " + github.inspected +
      " 次，累计 " + files + " 处文件变更" + (!github.complete ? "，仅覆盖部分记录" :
        github.count && github.commits.every(c => !c.checks) ? "，仓库未提供 CI 结果" : ""));
  }
  if (input.unread.length) parts.push(input.unread.join("。"));
  if (input.seconds !== undefined && !input.approved) {
    if (!outcome.trim()) parts.push("「" + plainReview(subject, 48) + "」的工作结果栏为空");
    else if (subject.trim() === outcome.trim()) parts.push("两栏填写了相同内容，已对照当次交付核验");
    if (!input.independent && !input.unread.length) parts.push("缺少独立材料，现有记录不足以确认「" + plainReview(subject, 48) + "」的实际产出");
  }
  if (note) parts.push(note.explanation);
  if (!input.approved) {
    const specific = input.gaps.find(g => /小时|跨日|重叠|相邻|相同附件|同一|超出/.test(g));
    if (specific) parts.push(specific);
    if (input.unread.length) parts.push("请核对该项的访问权限，或在原单补充可读取的导出件");
    else if (note?.nextStep) parts.push(note.nextStep);
    else if (!specific && input.gaps.length && (!parts.length || input.independent)) parts.push(input.gaps[0]!);
  }
  return [...new Set(parts.map(s => s.trim().replace(/[。]+$/, "")).filter(Boolean))].join("。").slice(0, 740);
}
