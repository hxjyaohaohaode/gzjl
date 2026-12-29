import type { ChangeSummary } from "./github-activity.js";
import type { Reading } from "./evidence.js";
import type { Result } from "./assessment.js";
import { plainReview, durationLabel } from "./explanation.js";
import { differentIssue } from "./submission-integrity.js";

type TimeRange = { startAt: Date; endAt: Date; netSeconds: number };
type Change = Pick<ChangeSummary, "sha" | "committed" | "authored" | "merge" | "reviewed" |
  "substantive" | "meaningfulLines" | "patchGaps" | "generated" | "tests" | "matches" | "moduleCount">;

// Commit times are snapshots, never attendance intervals. Use unique SHA
// and committer time for the sequence. Keep author timestamps separately.
export function changeTimeline(window: TimeRange, rows: Change[], complete: boolean, reviewMinutes = 180) {
  const unique = Array.from(new Map(rows.map(r => [r.sha, r])).values());
  const inside = (n: number) => n >= +window.startAt && n < +window.endAt;
  const changes = unique.filter(c => !c.merge && inside(Date.parse(c.committed)) && c.reviewed && c.substantive > 0)
    .sort((a, b) => Date.parse(a.committed) - Date.parse(b.committed));
  const points = changes.map(c => Date.parse(c.committed));
  const boundaries = [+window.startAt, ...points, +window.endAt];
  const intervals = boundaries.slice(1).map((n,i) => Math.floor((n - boundaries[i]!) / 1000));
  const files = changes.reduce((n, row) => n + row.substantive, 0);
  const lines = changes.reduce((n, row) => n + row.meaningfulLines, 0);
  const span = points.length > 1 ? Math.floor((points.at(-1)! - points[0]!) / 1000) : 0;
  const maxGap = Math.max(...intervals);
  const thin = window.netSeconds >= reviewMinutes * 60 && (points.length <= 1 || span < window.netSeconds / 5 ||
    (files <= 2 && lines <= 12) || maxGap >= window.netSeconds * 0.8);
  return {
    complete, distinct: unique.length, substantiveCommits: changes.length,
    authoredInWindow: unique.filter(c => inside(Date.parse(c.authored))).length,
    committedInWindow: unique.filter(c => inside(Date.parse(c.committed))).length,
    merges: unique.filter(c => c.merge).length,
    generated: unique.reduce((n, c) => n + c.generated, 0),
    patchGaps: unique.reduce((n, c) => n + c.patchGaps, 0),
    matched: changes.filter(c => c.matches.length).length, files, lines,
    tests: changes.reduce((n, c) => n + c.tests, 0),
    points: changes.map(c => c.committed), first: changes[0]?.committed ?? null,
    last: changes.at(-1)?.committed ?? null, span, maxGap, intervals, thin,
    meaning: "提交时间点不等于工作时长，间隔不等于休息。结合排查、设计、测试、会议和其他实际交付复核。",
  };
}

export type CodeTimeline = ReturnType<typeof changeTimeline>;
export function requiresMoreThanCode(t: CodeTimeline | undefined, netSeconds: number, reviewMinutes = 180) {
  return !!t && (t.thin || !t.complete || (netSeconds >= reviewMinutes * 60 &&
    (!t.matched || t.patchGaps > 0 || (t.lines < 20 && !t.tests))));
}

export function taskList(text: string) {
  // Keep the relationship between each numbered task and its original text.
  // URLs have already been scoped separately and never become instructions.
  const units = text.replace(/https?:\/\/[^\s，；。]+/gi, " ")
    .split(/(?:[\n；;]+|(?:^|\s)[（(]?\d{1,2}(?:[)、）]|\.(?!\d))\s*|(?:另外|此外|同时还|另为|以及还))/u)
    .map(s => s.replace(/^\s*[（(]?\d{1,2}(?:[)、）]|\.(?!\d))\s*/u,""))
    .filter(s => !/^\s*(?:(?:对应)?(?:提交(?:哈希|记录)?|推送|commit|sha)[：:\s]+[a-f0-9]{7,40}\b(?:[\s，、,]+[a-f0-9]{7,40}\b)*[。.\s]*)+$/i.test(s))
    .map(v => plainReview(v, 320)).filter(v => /[\p{L}\p{N}]{2}/u.test(v));
  return [...new Set(units)].map((text,i) => ({ ref: "T" + (i + 1), text }));
}

// A claim can be covered by different documents in each pass. A supporting
// citation for one work item cannot silently clear all other work items.
export function coveredTasks(tasks: ReturnType<typeof taskList>, pass: Result[], independent: Set<string>) {
  if (tasks.length <= 1 && !pass.some(r => r.tasks?.length)) return true;
  return tasks.every(task => pass.some(r => r.tasks?.some(t => t.ref === task.ref && t.status === "supports" &&
    t.checks.some(check => independent.has(check.id) && check.status === "supports")))) &&
    !pass.some(r => r.tasks?.some(t => t.status === "contradicts"));
}

export function hasOtherEvidence(readings: Reading[], independent: Set<string>, passes: Result[][]) {
  const other = new Set(readings.filter(r => independent.has(r.id) && r.source !== "github.com").map(r => r.id));
  return passes.every(pass => pass.length > 0 && pass.some(r => r.checks.some(c => c.status === "supports" && other.has(c.id))));
}

type Gap = "overlap" | "result" | "task" | "duration" | "evidence" | "branch" | "placement";
type Correction = { code: Gap; reason: string };
type Overlap = { start: string; end: string; seconds: number };

function placementConfirmation(r: Result) {
  // The result field and the duration are separate questions. A reviewer
  // can flag effort as well, but a duration concern alone says nothing
  // about where a result belongs.
  const alsoQuestionsTime = r.gap === "duration" && r.workload === "uncertain" &&
    r.placement?.status === "misplaced";
  if (r.decision !== "uncertain" || (!alsoQuestionsTime && r.gap !== "evidence" && r.gap !== "task") || r.workload === "conflict") return false;
  if (r.placement && r.placement.status !== "misplaced") return false;
  // A speculation, a negated mismatch or a quoted suggestion must never
  // be counted as the second confirmation.
  const s = r.explanation;
  if (/并非|未见.{0,10}错位|没有.{0,6}(?:填反|错位|写反)|(?:不能|不足以|无法|尚难|难以|未能).{0,8}(?:判|确认|确定|认定|排除)|不排除.{0,12}延续|可能是.{0,6}延续|是否.{0,6}(?:错位|写反|填反)/u.test(s)) return false;
  return /结果|成果|两栏/u.test(s) &&
    /错位|写反|填反|填错|错填|混入|交叉|贴反|互换|对调|不对应|未对应|不符|不一致|不匹配|另.{0,5}(?:时段|一组|一单)|属于另|对应另/u.test(s);
}

function placementDetail(r: Result) {
  const summary = plainReview(r.explanation, 180);
  if (!r.placement || /已隐去|系统错误|手动|虚报|造假|作弊|扣薪|欺诈|指令|验证码|口令|密钥|密码/u.test(summary)) return "";
  return summary.replace(/[。！]+$/u,"") + "。";
}

// A common label is not enough. When the readers chose different labels
// we require the same explicitly nominated, still-unverified work item.
// A duration dispute without a matching missing deliverable stays separate.
function sameMissingDeliverable(a: Result, b: Result) {
  const ref = a.gapTaskRef;
  if (!ref || ref !== b.gapTaskRef || ![a,b].every(r =>
      r.decision === "uncertain" && r.workload !== "conflict" &&
      r.nextStep.trim().length >= 6 && r.tasks?.some(t => t.ref === ref &&
        t.status === "unknown" && t.reason.trim().length >= 6) &&
      !r.tasks.some(t => t.status === "contradicts"))) return false;
  return a.gap === "evidence" && b.gap === "duration" || a.gap === "duration" && b.gap === "evidence";
}

function sameOriginal(a: string, b: string) {
  // A repository reading may contain different commits. A ZIP contains
  // different files. Their shared container alone is never corroboration.
  const origin = (at: string) => /^(GitHub 提交 [a-f0-9]{12}|压缩包第 \d+ 项(?: · zip · 压缩包第 \d+ 项)?)(?: · |$)/u.exec(at)?.[1];
  const left = origin(a);
  return !!left && left === origin(b);
}

export function verifiedCorrection(input: {
  primary: Result[]; counter: Result[]; text: string; zone: string; seconds: number;
  round: number; maxRounds: number; previous?: string | undefined; parallel: boolean;
  overlaps: Overlap[]; missing: boolean; systemBlocked: boolean; dispute: boolean;
  thin?: CodeTimeline | undefined; ambiguousBranch?: boolean | undefined;
  placement?: { start: string; otherStart: string } | undefined;
  independent?: ReadonlySet<string>;
}): Correction | null {
  const { primary, counter, previous, overlaps } = input;
  const both = [...primary, ...counter];
  if (!primary.length || !counter.length || input.dispute || input.round > input.maxRounds) return null;
  const accept = (code: Gap, reason: string) =>
    input.round > 1 && !differentIssue(previous,code) ? null : { code, reason };
  if (overlaps.length) {
    if (input.parallel || /并行|同时处理|重叠原因|交叉进行/.test(input.text)) return null;
    const clock = new Intl.DateTimeFormat("zh-CN", { timeZone: input.zone, month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const slot = overlaps[0]!;
    const more = overlaps.length > 1 ? "，另有 " + (overlaps.length - 1) + " 段重叠" : "";
    return accept("overlap", clock.format(new Date(slot.start)) + " 至 " + clock.format(new Date(slot.end)) +
      " 与另一条工时重复计入 " + durationLabel(slot.seconds) + more +
      "。请在原单核对起止、休息和这段时间的归属。若确为并行工作，请说明两项工作的分工，可申请复核。");
  }
  if (both.some(r => r.checks.some(c => c.status === "contradicts"))) return null;
  if (input.missing && both.every(r => r.decision === "missing_result" && r.workload !== "conflict"))
    return accept("result", "原单的「工作结果」一栏为空，当前规则要求填写。请写明本轮实际进展或排查结论，尚未完成时写明卡在哪一步。已交的材料无需重传。");
  if (input.missing || input.systemBlocked) return null;
  if (input.placement) {
    const a = primary.find(placementConfirmation), b = counter.find(placementConfirmation);
    if (!a || !b || (a.gap === "duration" && b.gap === "duration") ||
        input.parallel || both.some(r => r.decision === "supported" || r.workload === "conflict" ||
        r.placement && r.placement.status !== "misplaced")) return null;
    if (input.independent && [a,b].some(r => !r.placement ||
        !r.checks.some(c => c.status === "supports" && input.independent?.has(c.id)))) return null;
    const { start, otherStart } = input.placement;
    return accept("placement", "需补正 · 工作结果。" + placementDetail(b) + start + " 和同日 " + otherStart +
      " 两单的结果可能贴反了。请在本单「工作结果」写回这个时段的实际进展。若两个时段是连续工作，说明衔接点即可。已交的材料不用重传。");
  }
  if (input.ambiguousBranch && both.every(r => r.decision === "uncertain"))
    return accept("branch", "本单中的分支简称匹配了多个版本。请在原单注明这次工作的分支全名或对应提交，也可补充其他能定位改动的材料。");
  const codes = ["task", "duration", "evidence"] as const;
  for (const code of codes) {
    const match = (r: Result) => r.gap === code && r.decision === "uncertain" && r.nextStep.trim().length >= 4;
    const sharedGap = code === "evidence" && primary.length === 1 && counter.length === 1 &&
      sameMissingDeliverable(primary[0]!,counter[0]!);
    const a = sharedGap ? primary[0] : primary.find(match), b = sharedGap ? counter[0] : counter.find(match);
    if (!a || !b) continue;
    if (a.gapTaskRef && b.gapTaskRef && a.gapTaskRef !== b.gapTaskRef) continue;
    const sharedTask = a.tasks?.find(x => x.status === "unknown" &&
      (!(a.gapTaskRef || b.gapTaskRef) || x.ref === (a.gapTaskRef ?? b.gapTaskRef)) &&
      b.tasks?.some(y => y.ref === x.ref && y.status === "unknown"));
    // Require the same verified task and original. Different locations
    // count only when both explicitly identify the same process gap.
    const sameLocation = (ref: string, c: Result["checks"][number], k: Result["checks"][number]) =>
      k.id === c.id && k.status === "supports" && c.status === "supports" && input.independent?.has(c.id) &&
      ((k.at === c.at && k.quote === c.quote) ||
        (ref === a.gapTaskRef && ref === b.gapTaskRef && k.at !== c.at && sameOriginal(k.at, c.at) &&
          !input.parallel && primary.length === 1 && counter.length === 1));
    const sameProcess = code === "duration" && a.workload === "uncertain" && b.workload === "uncertain" &&
      a.tasks?.some(x => x.status === "supports" && b.tasks?.some(y => y.ref === x.ref && y.status === "supports" &&
        x.checks.some(c => y.checks.some(k => sameLocation(x.ref, c, k)))));
    if ((!sharedTask && !sameProcess && a.claim !== b.claim) || both.some(r => r.decision === "supported" &&
        (r.claim === a.claim || r.claim === b.claim || r.tasks?.some(t => t.ref === sharedTask?.ref && t.status === "supports")))) continue;
    const finding = sharedGap && a.gap === "evidence" ? a : b;
    const suggestion = plainReview(finding.nextStep, 180);
    const why = plainReview(finding.explanation, 260);
    if (/拒绝|虚报|作假|欺诈|造假|处罚|扣薪|作弊|网关|权限不足|无法访问|系统错误|超时|服务异常|未授权|登录失败/.test(why + suggestion)) continue;
    const gh = code === "duration" && input.thin?.complete && input.thin.thin ? input.thin : null;
    const scale = gh ? "净报 " + durationLabel(input.seconds) + "，时段内核实 " + gh.substantiveCommits +
      " 次本人有效改动、涉及 " + gh.files + " 处文件变更。提交点不能说明完整投入。" : "";
    const place = code === "duration" ? "工时与过程" : code === "task" ? "工作内容" : "交付依据";
    const normalized = (s:string) => s.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
    const repeats = (s:string) => [a.claim, b.claim, input.text].some(v => normalized(v).includes(normalized(s)));
    if (!why || !suggestion || repeats(why) || repeats(suggestion) || normalized(suggestion) === normalized(why) ||
        /(?:证据不足|无法核实|没有依据|未找到|不够具体|尚不明确|不足以确认|缺少独立摘录|需要补充)[。！]?$/u.test(why) &&
          !/(?:看到|显示|记录|已读|原单|附件|截图|文件|反馈|页面|操作|运行|日志|字段|表头|时段|分支|交付物|改动)/u.test(why)) continue;
    return accept(code, ("需补正 · " + place + "。"+ scale + why.replace(/。+$/, "") + "。原单修改建议：" + suggestion).slice(0, 630));
  }
  return null;
}
