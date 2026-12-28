import type { Result } from "./assessment.js";
import { linkedClaim } from "./corroboration.js";
import type { Reading } from "./evidence.js";

// Frequency, adjacent segments and an unusual schedule call for a second
// reading. An actual overlap or sustained high load still requires a person.
export function needsHumanTimeCheck(t: { flags: string[]; same: number }) {
  const contextual = new Set(["当日记录频次明显高于本人常态", "补填间隔明显高于本人常态", "高于本人近期常见时长"]);
  return !!t.same || t.flags.some(f => !contextual.has(f));
}

// OCR confidence is recognition quality, never proof of hours. Require a
// single original image with distinct, concordant, located lines in BOTH
// readings. Neither the form itself nor a model-written summary can qualify.
export function confirmedImages(
  readings: Reading[], primary: Result[], counter: Result[], content: string, outcome: string,
) {
  if (!primary.length || !counter.length || !outcome.trim()) return [];
  return readings.filter(r => {
    const lines = r.parts.filter(p => p.at.startsWith("截图 · 第 ") && (p.score ?? 0) >= 0.9);
    if (lines.length < 2 || lines.length < 0.6 * r.parts.length) return false;
    const checked = [primary, counter].map(pass => pass.flatMap(result =>
      result.checks.filter(c => c.id === r.id && c.status === "supports" && c.quote.trim().length >= 4 &&
        lines.some(p => p.at === c.at && p.text.includes(c.quote)))));
    return checked.every(refs => new Set(refs.map(c => c.at)).size >= 2 &&
      new Set(refs.map(c => c.quote)).size >= 2 &&
      linkedClaim(content, outcome, refs.map(c => c.quote))) &&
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
