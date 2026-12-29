import { z } from "zod";
import { maskEvidence, shaSchema, type RepositoryReader } from "./github-files.js";
import { branchName } from "./submitted-references.js";
import { MaterialUnavailable } from "./material-unavailable.js";

type Window = { startAt: Date; endAt: Date };
type Actor = { login: string; id: number };
const event = z.object({
  id: z.number().int().positive(),
  ref: z.string(),
  actor: z.object({ id: z.number().int().positive(), login: z.string(), type: z.literal("User") }),
  timestamp: z.iso.datetime({ offset: true }),
  activity_type: z.enum(["branch_creation", "push", "force_push"]),
  after: shaSchema,
});
type Push = { eventId: number; at: string; operation: z.infer<typeof event>["activity_type"]; sha: string };
export type BranchHistory = { repo: string; branch: string; events: Push[]; partial: boolean };

// Select the exact submitted reference. A similarly named branch, a current
// HEAD, a PR merge or a push by a colleague cannot stand in for this event.
// The token belongs to the already validated installation and repository.
export async function readBranchHistory(get: RepositoryReader, repo: string, ref: string, actor: Actor, work: Window) {
  const branch = branchName(ref);
  const target = "refs/heads/" + branch;
  const query = new URLSearchParams({ ref: target, actor: actor.login, per_page: "100", direction: "desc" });
  const items = z.array(z.unknown()).max(100).parse(await get("activity?" + query));
  const seen = new Map<number, Push>();
  for (const raw of items) {
    const parsed = event.safeParse(raw);
    if (!parsed.success) continue;
    const row = parsed.data;
    if (row.ref !== target || row.actor.id !== actor.id ||
        row.actor.login.toLowerCase() !== actor.login.toLowerCase() || /^0+$/.test(row.after)) continue;
    const time = Date.parse(row.timestamp);
    if (!(time >= +work.startAt && time < +work.endAt)) continue;
    const push = { eventId:row.id, operation:row.activity_type, at:new Date(time).toISOString(), sha:row.after };
    const prior = seen.get(row.id);
    if (prior && (prior.sha !== push.sha || prior.at !== push.at || prior.operation !== push.operation))
      throw new MaterialUnavailable("分支活动记录前后不一致，暂未采用");
    seen.set(row.id,push);
  }
  const events = [...seen.values()].sort((a,b) => a.at.localeCompare(b.at) || a.eventId-b.eventId);
  if (!events.length) return;
  return { repo, branch, events, partial: items.length === 100 } satisfies BranchHistory;
}

export function historySummary(history: BranchHistory) {
  const events = history.events;
  const selected = events.length > 12 ? [...events.slice(0,6),...events.slice(-6)] : events;
  return {
    branch: maskEvidence(history.branch), source:"GitHub 分支活动",
    note:"本人在申报时段内实际推送或建分支的时点。推送人不一定是作者，改动归属、内容和投入另查，不能把推送次数当作工时。",
    observed:events.length, partial:history.partial || selected.length < events.length,
    events:selected.map(e => ({ at:e.at, operation:e.operation, version:e.sha.slice(0,12) })),
  };
}

// Merge only authenticated in-window commit heads into this repository's
// index. The normal commit reader still verifies author, timestamp and diff.
export async function linkBranchHistory(
  histories: BranchHistory[], repo: string,
  index: { commits: { sha:string; branches:string[]; committedInWindow:boolean }[] },
  resolve: (refs:string[]) => Promise<{ omitted:number; rows:{ status:string }[] }>,
) {
  const selected = histories.filter(h => h.repo === repo);
  if (!selected.length) return;
  const events = selected.flatMap(h => h.events);
  const known = new Set(index.commits.map(c => c.sha));
  const missing = [...new Set(events.map(e => e.sha).filter(sha => !known.has(sha)))];
  const extra = missing.length ? await resolve(missing) : undefined;
  const matched = new Set<string>();
  for (const history of selected) for (const e of history.events) {
    const c = index.commits.find(v => v.sha === e.sha && v.committedInWindow);
    if (!c) continue;
    const label = maskEvidence(history.branch).slice(0,96);
    if (!c.branches.includes(label)) c.branches.push(label);
    matched.add(e.sha);
  }
  return {
    pushes:events.length, matched:matched.size,
    partial:selected.some(h => h.partial) || !!extra?.omitted ||
      !!extra?.rows.some(r => r.status === "unresolved"),
  };
}
