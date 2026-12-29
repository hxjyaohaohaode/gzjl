import type { resolveNamedCommits } from "./github-activity.js";

type Versions = Awaited<ReturnType<typeof resolveNamedCommits>>;
export type CommitClock = ReturnType<typeof commitClock>;

// Derive calendar labels from the tenant's time zone, never the UTC date
// of a Git object or an inferred shift length. Never infer time worked.
export function commitClock(work: { startAt: Date; endAt: Date }, zone: string, named?: Versions) {
  if (!named?.rows.length || !(work.startAt < work.endAt)) return;
  const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year:"numeric", month:"2-digit",
    day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" });
  const known = new Map<string, number>();
  for (const v of named.rows) {
    if (!v.sha || !v.committed || !["in_window","outside","author_time_only"].includes(v.status)) continue;
    const instant = Date.parse(v.committed);
    if (!Number.isFinite(instant)) continue;
    known.set(v.sha, instant);
  }
  if (!known.size) return;
  const stamps = [...known.values()].sort((a,b) => a-b);
  const start = fmt.format(work.startAt), end = fmt.format(work.endAt);
  const days = [...new Set(stamps.map(n=>fmt.format(n).slice(0,10)))];
  const first = fmt.format(stamps[0]!), last = fmt.format(stamps.at(-1)!);
  const before = stamps.filter(t => t < +work.startAt).length;
  const after = stamps.filter(t => t >= +work.endAt).length;
  const within = stamps.length - before - after;
  const period = first === last ? first : first + " 至 " + (days.length === 1 ? last.slice(11) : last);
  const relation = after === stamps.length ? "均在申报时段结束后" : before === stamps.length ?
    "均在申报时段开始前" : within === stamps.length ? "均在申报时段内" :
    "其中时段内 " + within + " 个，时段前 " + before + " 个，时段后 " + after + " 个";
  return { zone, start, end, days, before, within, after, first, last,
    unresolved: named.omitted + named.rows.filter(v => !v.sha || !v.committed).length,
    description: "列出的版本中，核到本人 " + stamps.length + " 个不同提交，" + zone + " 时间 " + period +
      "，" + relation + "。提交时间不能单独确定工作时间。" };
}
