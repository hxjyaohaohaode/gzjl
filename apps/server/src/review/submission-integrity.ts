import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { reviewCases as cases, workSessionProjectLinks as links, workSessions } from "@workbench/db/schema";

type Case = typeof cases.$inferSelect;
type Work = typeof workSessions.$inferSelect;
type Store = Pick<Database, "select">;
type Facts = {
  origin?: string; correction?: string; previousCorrection?: string; automation?: boolean;
  appealedAt?: string; upheldAt?: string; priorReturn?: unknown; prompt?: string;
  submission?: { 工作结果?: string };
};

// Older versions did not always store correction. Only recover a category
// from a matching, superseded, first-round snapshot, never from prose alone.
export function previousIssue(origin: string | undefined, prior: Pick<Case,"decision"|"round"|"state"|"facts"|"reason">) {
  const f = prior.facts as Facts;
  if (prior.round !== 1 || prior.state !== "superseded" || f.origin !== "initial" ||
      f.appealedAt || f.upheldAt || f.priorReturn || f.correction) return;
  if (origin === "resubmission" && !f.automation && prior.decision === "manual") return "withdrawn";
  if (origin === "amendment" && prior.decision === "returned" && f.automation === true &&
      f.prompt === "review-v9-materials" && f.submission?.工作结果 === "" &&
      prior.reason?.endsWith("请在原单补上本轮进展、排查结果或尚未完成的原因，原有材料会保留。"))
    return "result";
}

export async function correctionHistory(db: Store, c: Case) {
  const f = c.facts as Facts;
  if (f.previousCorrection || c.round !== 2 || !["resubmission","amendment"].includes(f.origin ?? ""))
    return f.previousCorrection;
  const prior = await db.select({ decision: cases.decision, round: cases.round, state: cases.state,
    facts: cases.facts, reason: cases.reason }).from(cases).where(and(eq(cases.organizationId,c.organizationId),
    eq(cases.kind,c.kind), eq(cases.entityId,c.entityId), eq(cases.membershipId,c.membershipId),
    eq(cases.round,1), sql`${cases.version} < ${c.version}`)).limit(2);
  return prior.length === 1 ? previousIssue(f.origin,prior[0]!) : undefined;
}

export function differentIssue(previous: string | undefined, next: string | undefined) {
  if (!previous || !next || previous === next) return false;
  // Switching between time and evidence must not reset a dispute.
  return !(["duration","evidence"].includes(previous) && ["duration","evidence"].includes(next));
}

// Compare distinctive shared passages in both directions. All matching is
// local. Other applications, content and employee IDs stay out of the prompt.
function phrases(text: string) {
  const result = new Set<string>();
  for (const part of text.normalize("NFKC").toLowerCase().replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b[a-f0-9]{7,40}\b/gi, " ").split(/[\n。;；]/u)) {
    const s = part.replace(/[^\p{L}\p{N}]+/gu, "");
    for (let i = 0; i + 16 <= s.length && result.size < 4096; i++) {
      const key = s.slice(i,i+16);
      if (new Set(key).size >= 9 && /[\p{L}]/u.test(key)) result.add(key);
    }
  }
  return result;
}
const overlap = (a:Set<string>, b:Set<string>) => [...a].some(value => b.has(value));

export function reciprocalResults(a: { content:string; result:string }, b: { content:string; result:string }) {
  const first = phrases(a.content), second = phrases(b.content);
  const x = phrases(a.result), y = phrases(b.result);
  return overlap(first,y) && overlap(second,x) && !overlap(first,x) && !overlap(second,y) && !overlap(first,second);
}

export async function checkResultPlacement(db: Store, item: Work, zone: string) {
  if (!item.result.trim() || item.parallelWork) return;
  const own = await db.select({ id: links.projectId }).from(links).where(eq(links.workSessionId,item.id));
  if (!own.length) return;
  const sameDay = sql`(${workSessions.startAt} at time zone ${zone})::date = (${item.startAt.toISOString()}::timestamptz at time zone ${zone})::date`;
  // Use the submitted copy even after the first case is returned. Never
  // inspect the employee's editable draft or a superseded version.
  const candidates = await db.select({ id: cases.id, version: cases.version, date: workSessions.startAt,
    content: sql<string>`${cases.facts}#>>'{submission,工作内容}'`,
    result: sql<string>`${cases.facts}#>>'{submission,工作结果}'` })
    .from(cases).innerJoin(workSessions,and(eq(workSessions.id,cases.entityId),eq(cases.kind,"work_session")))
    .where(and(
      eq(cases.organizationId,item.organizationId),eq(cases.membershipId,item.membershipId),
      eq(workSessions.organizationId,item.organizationId),eq(workSessions.membershipId,item.membershipId),
      ne(workSessions.id,item.id),eq(workSessions.recordKind,"fact"),isNull(workSessions.deletedAt),
      eq(workSessions.parallelWork,false), sameDay,
      inArray(workSessions.id,db.select({ id: links.workSessionId }).from(links).where(inArray(links.projectId,own.map(x => x.id)))),
      sql`(${workSessions.endAt} <= ${item.startAt.toISOString()}::timestamptz or ${workSessions.startAt} >= ${item.endAt.toISOString()}::timestamptz)`,
      sql`((${cases.state} in ('manual','queued','running') and ${workSessions.approvalStatus}='pending_review'
        and ${workSessions.submissionStatus}='submitted' and ${workSessions.version}=${cases.version})
        or (${cases.state}='returned' and ${workSessions.approvalStatus}='returned'
        and ${workSessions.version}::text=${cases.facts}->>'resolvedVersion'))`,
    )).limit(33);
  if (candidates.length > 32) return;
  const matches = candidates.filter(row => row.content && row.result && reciprocalResults(item,row));
  if (matches.length !== 1) return;
  const other = matches[0]!;
  const clock = new Intl.DateTimeFormat("zh-CN",{ timeZone:zone, hour:"2-digit", minute:"2-digit", hourCycle:"h23" });
  return { id:other.id, version:other.version, otherStart:clock.format(other.date), start:clock.format(item.startAt) };
}
