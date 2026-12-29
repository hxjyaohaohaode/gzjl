import { communicationOnly } from "./image-context.js";
import type { Result } from "./assessment.js";
import { normalizeReviewText } from "@workbench/shared";
import { linkedClaim } from "./corroboration.js";
import type { Reading } from "./evidence.js";

// Frequency, adjacent segments and an unusual schedule call for a second
// reading. Only actual collisions, invalid arithmetic, repeats or unknown rules block approval.
export function needsHumanTimeCheck(t: { flags: string[]; same: number }) {
  const contextual = new Set(["当日记录频次明显高于本人常态", "补填间隔明显高于本人常态", "高于本人近期常见时长",
    "较长连续时段，未记空档", "自然日累计较长", "滚动 24 小时累计较长", "连续三天高负荷",
    "七天内五天高负荷", "十四天内九天高负荷"]);
  return !!t.same || t.flags.some(f => !contextual.has(f) && !/^(连续|七天内|十四天内) \d+ 天高负荷$/.test(f));
}

// OCR confidence is recognition quality, never proof of hours. Require a
// single original image with distinct, concordant, located lines in BOTH
// readings. Neither the form itself nor a model-written summary can qualify.
export function confirmedImages(
  readings: Reading[], primary: Result[], counter: Result[], content: string, outcome: string,
) {
  if (!primary.length || !counter.length) return [];
  return readings.filter(r => {
    if (communicationOnly(r, content, outcome)) return false;
    const lines = r.parts.filter(p => p.at.startsWith("截图 · 第 ") && (p.score ?? 0) >= 0.9);
    if (lines.length < 2 || lines.length < 0.6 * r.parts.length) return false;
    const checked = [primary, counter].map(pass => pass.flatMap(result =>
      result.checks.filter(c => c.id === r.id && c.status === "supports" && c.quote.trim().length >= 4 &&
        lines.some(p => p.at === c.at && p.text.includes(c.quote)))));
    return checked.every(refs => new Set(refs.map(c => c.at)).size >= 2 &&
      new Set(refs.map(c => c.quote)).size >= 2 &&
      (linkedClaim(content, outcome || content, refs.map(c => c.quote)) ||
        (content.length >= 4 && [primary,counter].every(pass => pass.some(v => v.tasks?.some(task =>
          task.status === "supports" && task.checks.some(c => c.id === r.id))))))) &&
      checked[0]!.some(a => checked[1]!.some(b => a.at === b.at && a.quote === b.quote));
  }).map(r => r.id);
}

export function missingRequiredResult(primary: Result[], counter: Result[]) {
  // Unknown coverage of a change cannot make an empty required field full.
  // Never turn a conflicting account into an administrative correction.
  return primary.length > 0 && counter.length > 0 && [...primary, ...counter].every(r =>
    r.decision === "missing_result" && r.workload !== "conflict" &&
    !r.checks.some(v => v.status === "contradicts"));
}

// A pasted statement is never independent. An uploaded transcript or log
// needs different located passages in both readings and observable output.
export function confirmedTextFiles(readings: Reading[], primary: Result[], counter: Result[],
  content: string, outcome: string) {
  if (!primary.length || !counter.length) return [];
  const claimed = normalizeReviewText(content + outcome);
  return readings.filter(r => {
    if (!r.weak || r.source !== "附件正文或识别结果" ||
        !r.parts.every(p => p.at.startsWith("文本第 ") || p.at.startsWith("压缩包第 "))) return false;
    // A bundle may mix screenshots and logs. Do not let a screenshot
    // timestamp stand in for the provenance of a separate text entry.
    const raw = r.parts.filter(p => p.score === undefined && !p.box);
    const lines = raw.map(p => p.text).join("\n");
    const actual = normalizeReviewText(lines);
    if (claimed.includes(actual)) return false;
    const trace = /(?:\b\d{1,2}:\d\d(?::\d\d)?\b|\b20\d\d[./-]\d{1,2}[./-]\d{1,2}\b|\b[a-f\d]{7,40}\b|\b(?:PASS|FAIL|ERROR|WARN|INFO|Traceback|assert|expected|received|diff|exit code|status code)\b|[\w/-]+\.(?:tsx?|jsx?|py|vue|sql|md|pdf|csv|xlsx)|[+-]{3}\s)/i;
    const output = /(?:结果|成功|失败|异常|错误|完成|修订|排除|复现|通过|验证|预期|反馈|确认|测试|修改|结论|\b(?:passed|failed|success|error|test|built|expected|received|fixed|updated|output)\b)/i;
    if (!trace.test(lines) || !output.test(lines)) return false;
    const checks = [primary, counter].map(pass => pass.flatMap(row => row.checks.filter(c =>
      c.id === r.id && c.status === "supports" && normalizeReviewText(c.quote).length >= 5 &&
      raw.some(p => p.at === c.at && p.text.includes(c.quote)))));
    return checks.every(refs => new Set(refs.map(c => c.quote)).size >= 2 &&
      refs.some(c => trace.test(c.quote) && !claimed.includes(normalizeReviewText(c.quote))) &&
      refs.some(c => output.test(c.quote)) &&
      (linkedClaim(content, outcome || content, refs.map(c => c.quote)) ||
        [primary, counter].every(pass => pass.some(row => row.tasks?.some(t =>
          t.status === "supports" && t.checks.some(c => c.id === r.id)))))) &&
      checks[0]!.some(c => checks[1]!.some(k => k.quote === c.quote && k.at === c.at));
  }).map(r => r.id);
}
