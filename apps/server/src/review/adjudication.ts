import { communicationOnly } from "./image-context.js";
import type { Result } from "./assessment.js";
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
