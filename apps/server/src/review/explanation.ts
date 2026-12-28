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
  const explanation = result.explanation && plainReview(result.explanation, 420);
  const fallback = issue
    ? "「" + claim + "」在" + plainReview(issue.at, 68) + (issue.status === "contradicts" ? "存在需核实的差异" : "缺少对应记录")
    : "核对了「" + claim + "」";
  return {
    claim, explanation: explanation || fallback,
    alternative: plainReview(result.alternative),
    nextStep: result.nextStep ? plainReview(result.nextStep, 120) : undefined,
  };
}

export function durationLabel(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = seconds % 60;
  return [hours && hours + " 小时", minutes && minutes + " 分钟", rest && rest + " 秒"].filter(Boolean).join(" ") || "0 秒";
}

export function timeReasons(t: { flags: string[]; continuous: number; rolling: number; days: { seconds: number }[];
  baselineDays: number | null }, thresholds: { continuousHours: number; dailyHours: number }) {
  return t.flags.map(flag => {
    if (flag === "较长连续时段，未记空档") return "连续工作 " + durationLabel(t.continuous) +
      "，达到 " + thresholds.continuousHours + " 小时核对线，请确认中间是否有休息";
    if (flag === "滚动 24 小时累计较长") return "滚动 24 小时内累计 " + durationLabel(t.rolling) +
      "，达到 " + thresholds.dailyHours + " 小时核对线";
    if (flag === "自然日累计较长") return "自然日累计最长 " +
      durationLabel(Math.max(0, ...t.days.map(d => d.seconds))) + "，达到 " + thresholds.dailyHours + " 小时核对线";
    if (flag.includes("本人") && t.baselineDays) return flag + "（参考本人近 " + t.baselineDays + " 天）";
    return flag;
  });
}

export function reviewSummary(input: {
  subject: string; outcome: string; findings: Finding[]; unread: string[]; gaps: string[];
  github?: undefined | { count: number; inspected: number; complete: boolean; commits: { files: number; checks: number; passed?: number }[] };
  seconds?: number | undefined; approved: boolean; independent: number;
}) {
  const { github, findings, subject, outcome } = input;
  const selected = findings.find(r => r.checks.some(c => c.status !== "supports") ||
    r.workload === "conflict" || r.workload === "uncertain") ?? findings[0];
  const note = selected && describeFinding(selected);
  const parts: string[] = [];
  if (note) parts.push(note.explanation);
  if (github) {
    const files = github.commits.reduce((total, c) => total + c.files, 0);
    const checks = github.commits.reduce((total, c) => total + c.checks, 0);
    const passed = github.commits.reduce((total, c) => total + (c.passed ?? 0), 0);
    parts.push("时段内查到本人 " + github.count + " 次提交，已读 " + github.inspected +
      " 次，累计 " + files + " 处文件变更" + (!github.complete ? "，仅覆盖部分记录" :
        github.count && !checks ? "，仓库未提供 CI 结果" : checks ? "，CI 已通过 " + passed + "/" + checks + " 项" : ""));
  }
  if (input.unread.length) parts.push(input.unread.join("。"));
  if (input.seconds !== undefined && !input.approved) {
    if (!outcome.trim()) parts.push("「" + plainReview(subject, 48) + "」的工作结果栏为空");
    else if (subject.trim() === outcome.trim()) parts.push("两栏填写了相同内容，已对照当次交付核验");
    if (!input.independent && !input.unread.length) {
      const why = input.gaps.find(g => /识别文字|截图行|代码改动|已读取的网页|无独立来源/.test(g));
      parts.push(why || "缺少独立材料，现有记录不足以确认「" + plainReview(subject, 48) + "」的实际产出");
    }
  }
  if (!input.approved) {
    const specific = input.gaps.find(g => /小时|连续|跨日|覆盖|相邻|相同附件|同一|超出|本人近|本轮任务|本单另有/.test(g));
    if (specific) parts.push(specific);
    if (input.unread.length) parts.push(input.unread.some(line => /尚未授权|仓库授权|配置|未接入|管理员|组织授权/.test(line))
      ? "请管理员先检查该来源的只读授权，原单已保留" : "请核对该项的访问权限，或在原单补充可读取的导出件");
    else if (note?.nextStep) parts.push(note.nextStep);
    else if (!specific && input.gaps.length && (!parts.length || input.independent)) parts.push(input.gaps[0]!);
  }
  return [...new Set(parts.map(s => s.trim().replace(/[。]+$/, "")).filter(Boolean))].join("。").slice(0, 740);
}
