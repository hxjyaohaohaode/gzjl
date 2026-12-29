import type { Reading } from "./evidence.js";
import { branchName } from "./submitted-references.js";

export type ReportTrace = { branches: string[]; prefixes: string[] };

// An uploaded activity ledger may narrow an existing grant. It never specifies
// an organization, repository, actor, date range, arbitrary URL or API path.
// Keep the branch and commit evidence together in the same first-party file.
export function submittedReport(task: string, submitted: Reading[]): ReportTrace | undefined {
  if (/(?:未|不|没有|无需|仅在本地|尚未|暂未)(?:涉及|进行|新建|提交|更新|推送|上传|提供|修改|使用)?(?:任何)?(?:代码|仓库|分支|推送|提交|git\b)|(?:只|仅)(?:在)?本地|no (?:commit|push)/i.test(task))
    return;
  const branches = new Set<string>();
  const prefixes = new Set<string>();
  for (const r of submitted) {
    if (r.source !== "附件正文或识别结果") continue;
    const text = r.parts.filter(p => !p.box && p.score === undefined &&
      /^(?:文本第 \d+ 段|paragraph \d+|page \d+|正文|text)$/.test(p.at))
      .map(p => p.text).join("\n").normalize("NFKC");
    if (!/(?:工作(?:汇总|日志|记录|报告|审核|总结|时间表)|审核基本信息|开发记录|工作[^\n]{0,15}审核记录)/u.test(text.slice(0, 500)) ||
        !/(?:已推送|提交总数|提交记录|提交时间|提交清单|提交哈希|commit\s+(?:log|history|sha))/i.test(text) ||
        /(?:未推送|没有推送|尚未提交|仅在本地|本地未提交|示例报告|示例数据|演示数据|待推送)/u.test(text)) continue;
    const lines = text.split(/\r?\n/);
    const labels = lines.flatMap(line => {
      const match = /^\s*\|?\s*(?:Git(?:Hub)?\s*)?(?:分支(?:名称|名)?|branch)\s*[:|]\s*[\x60"']?([\w./-]{1,96})[\x60"']?\s*\|?\s*$/i.exec(line);
      if (!match || /^(?:none|null|no|na|n\/a|nil|[-.]+)$/i.test(match[1]!)) return [];
      try { return [branchName(match[1]!)]; } catch { return []; }
    });
    if (!labels.length) continue;
    const hashes = lines.flatMap(line => {
      if (/https?:\/\/|示例|上次|计划|参考|拟提交|(?:未|待)推送/i.test(line) ||
          !/(?:提交|commit|\b\d{1,2}:\d\d\b|\|)/i.test(line)) return [];
      return (line.match(/\b[a-f0-9]{7,40}\b/gi) ?? []).filter(hash => /[a-f]/i.test(hash));
    });
    if (!hashes.length) continue;
    labels.forEach(v => branches.add(v));
    hashes.forEach(v => prefixes.add(v.toLowerCase()));
    if (branches.size > 8 || prefixes.size > 200) return;
  }
  if (branches.size && prefixes.size) return { branches: [...branches], prefixes: [...prefixes] };
}

// Treat a short SHA as corroborated only if unambiguous in the actor's window.
// Reports often include earlier background revisions, so unmatched prefixes
// are never counted as a contradiction or reason for correction.
export function reportMatches(report: ReportTrace, commits: { sha: string }[]) {
  const matched = new Set<string>();
  for (const prefix of report.prefixes) {
    const hits = commits.filter(c => c.sha.startsWith(prefix));
    if (hits.length === 1) matched.add(hits[0]!.sha);
  }
  return { listed: report.prefixes.length, matchedInWindow: matched.size };
}
