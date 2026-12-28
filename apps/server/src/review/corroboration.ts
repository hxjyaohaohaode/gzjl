import { submittedUrls, submittedGitMarkers, gitMarker } from "./submitted-references.js";
import { and, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { workSessions } from "@workbench/db/schema";

import { normalizeReviewText as normalized } from "@workbench/shared";
export { contentGaps } from "@workbench/shared";

export function linkedClaim(content: string, result: string, quotes: string[]) {
  const proof = quotes.map(normalized);
  const overlaps = (v: string) => {
    const text = normalized(v);
    for (let i = 0; i + 3 <= text.length; i++)
      if (proof.some((q) => q.includes(text.slice(i, i + 3)))) return true;
    return false;
  };
  return overlaps(content) && overlaps(result);
}

// Compare equivalent work only. Each peer has one vote, regardless of their
// reporting frequency. No author identifiers or free text leave the query.
export function anonymousReference(rows: { typical: number; samples: number }[]) {
  const contributors = rows.filter((r) => r.samples >= 3 && Number.isFinite(r.typical) && r.typical > 0);
  if (contributors.length < 5) return null;
  const v = contributors.map((r) => r.typical).sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return {
    people: v.length,
    samples: contributors.reduce((s, r) => s + r.samples, 0),
    medianSeconds: Math.round((v[mid]! + v[Math.floor((v.length - 1) / 2)]!) / 2),
  };
}

export async function comparableWork(db: Database, item: typeof workSessions.$inferSelect) {
  if (!item.primaryProjectNodeId || !item.workTypeId) return null;
  const rows = await db
    .select({
      typical: sql<number>`percentile_cont(0.5) within group (order by ${workSessions.netSeconds})`.mapWith(
        Number,
      ),
      samples: sql<number>`count(*)`.mapWith(Number),
    })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.organizationId, item.organizationId),
        eq(workSessions.primaryProjectNodeId, item.primaryProjectNodeId),
        eq(workSessions.workTypeId, item.workTypeId),
        eq(workSessions.parallelWork, item.parallelWork),
        ne(workSessions.membershipId, item.membershipId),
        eq(workSessions.recordKind, "fact"),
        eq(workSessions.submissionStatus, "submitted"),
        inArray(workSessions.approvalStatus, ["approved", "locked"]),
        isNull(workSessions.deletedAt),
        gt(workSessions.startAt, new Date(+item.startAt - 90 * 86400000)),
        lt(workSessions.endAt, item.startAt),
      ),
    )
    .groupBy(workSessions.membershipId)
    .having(sql`count(*) >= 3`);
  return anonymousReference(rows);
}

// A pinned inline commit is reproducible and version-bound even when no
// attachment row exists. A mutable page, shortened reference, self-description
// or incomplete GitHub result must not acquire the same authority.
type Narrative = Pick<typeof workSessions.$inferSelect, "content" | "result" | "blockers" | "nextStep">;
export function pinnedCommit(work: Narrative) {
  const links = submittedUrls([work.content, work.result].join("\n"));
  const link = links[0];
  return links.length === 1 &&
    link &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[a-f\d]{40}\/?$/i.test(link)
    ? link
    : null;
}

// Only a branch confirmed by the repository adapter receives a pinned head.
export function branchSnapshot(work: Narrative, head?: string) {
  if (!head || !/^[a-f\d]{40}$/i.test(head)) return null;
  const text = [work.content, work.result].join("\n");
  const markers = submittedGitMarkers(text);
  const links = submittedUrls(text);
  if (markers.length + links.length !== 1) return null;
  const ref = links[0] ?? gitMarker(markers[0]!);
  if (!ref || !/^(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+)?\/tree\/.+/i.test(ref)) return null;
  return JSON.stringify([ref, head]);
}
