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
  const { github, findings, approved, gaps } = input;
  const conflict = findings.find(r => r.checks.some(c => c.status === "contradicts") || r.workload === "conflict");
  const selected = conflict ?? findings.find(r => r.nextStep?.trim() && r.explanation && !input.subject.includes(r.explanation)) ??
    findings.find(r => r.workload === "uncertain" || r.checks.some(c => c.status === "unknown")) ?? findings[0];
  const note = selected && describeFinding(selected);
  const parts: string[] = [];
  const add = (line?: string) => {
    const value = line?.trim().replace(/[。]+$/, "");
    if (!value || parts.some(p => p.includes(value)) || value === input.subject.trim() ||
      value === input.outcome.trim() || /(?:text|原文|image)\s*·\s*(?:支持|未核实|相符|仍需核对)/i.test(value)) return;
    parts.push(value);
  };
  if (!approved) {
    // Lead with the actual reason for withholding a decision, even when all
    // model passages support the delivery but they do not establish the effort.
    const gap = gaps.find(g => /重复覆盖|算式不符|同一段|重复计入|相同附件/.test(g)) ??
      gaps.find(g => /不足以单独说明|没有同时说明|部分工作还未核实|实际交付|两轮|本单只有链接|任务未/.test(g));
    if (conflict || note?.nextStep || selected?.workload === "uncertain") add(note?.explanation);
    if (!note?.explanation || !parts.length || !gap?.startsWith("部分工作还未核实")) add(gap);
    if (!input.independent && !input.unread.length && !gap)
      add(gaps.find(g => /已读文本|已读取网页|截图|已查到|缺少独立材料/.test(g)) ??
        "缺少独立材料，当前只有本人填写的描述，未找到可对应本次交付的记录");
    if (input.unread.length) add(input.unread.slice(0,2).join("。"));
    if (!gap && !input.unread.length && input.independent)
      add(gaps.find(g => g !== note?.explanation && !/分钟核对线|小时核对线/.test(g)));
  }
  if (note && !/^核对了「/.test(note.explanation) &&
    (approved || !parts.length || selected?.workload !== "consistent" || !!note.nextStep)) add(note.explanation);
  if (github && (github.count || !github.complete)) {
    const files = github.commits.reduce((total, c) => total + c.files, 0);
    const checks = github.commits.reduce((total, c) => total + c.checks, 0);
    const passed = github.commits.reduce((total, c) => total + (c.passed ?? 0), 0);
    add("申报时段内定位本人 " + github.count + " 次提交，核查 " + github.inspected +
      " 次，涉及 " + files + " 处文件变更" + (!github.complete ? "，仅覆盖部分记录" :
        github.count && !checks ? "，仓库未提供 CI 结果" : checks ? "，CI 已通过 " + passed + "/" + checks + " 项" : ""));
  }
  if (!approved) {
    if (input.unread.length) add(input.unread.some(line => /尚未授权|仓库授权|配置|未接入|管理员|组织授权/.test(line))
      ? "请管理员检查该来源的只读授权，原单已保留" :
      note?.nextStep || "请核对原单该项的访问范围，或补充相关段落的可读导出件");
    else if (note?.nextStep) add(note.nextStep);
    else if (gaps.some(g => g.includes("不足以单独说明"))) add("请核对排查、设计或测试过程是否能解释该时段。提交间隔不代表休息");
    else if (!parts.length) add(gaps[0]);
  }
  return parts.join("。").slice(0, 740);
}
