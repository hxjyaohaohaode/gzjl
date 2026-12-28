import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  approvalRequests as request,
  reimbursementRequests as expense,
  reviewCases as c,
  reviewPolicies,
  workSessionProjectLinks as links,
  workSessions as work,
} from "@workbench/db/schema";
import { reviewPolicySchema } from "@workbench/shared";
import { enqueue, type ReviewCase, type Store } from "./lifecycle.js";

// Recover only unprocessed submissions. An appeal, a human hand-off or an
// actual model verdict must never turn back into an automatic decision.
export async function reconcilePending(db: Store, now: Date) {
  const policies = await db.select().from(reviewPolicies)
    .where(sql`not exists (select 1 from review_policies newer
      where newer.organization_id = ${reviewPolicies.organizationId}
      and newer.generation > ${reviewPolicies.generation})`);
  for (const { organizationId: org, generation, policy } of policies) {
    const parsed = reviewPolicySchema.safeParse(policy);
    if (!parsed.success || parsed.data.mode === "off") continue;
    const { projectId, delayMinutes } = parsed.data;
    const missing = sql`(${c.id} is null or (
      ${c.state} = 'manual' and ${c.decision} is null and ${c.generation} < ${generation}
      and coalesce(${c.facts}->>'origin', '') <> 'restored'
      and ((${c.reason} is null and ${c.attempts} = 0)
        or ${c.reason} in ('策略已变更，转人工核验','审核策略已变更','模型未返回完整的结构化核验结果，转人工复核',
          '模型未启用，请人工核验','核验超时，转人工复核'))
    ))`;
    async function resume(row: ReviewCase, submitted: Date) {
      await db.update(c).set({
        state: "queued", generation, attempts: 0, reason: null, lease: null, updatedAt: now,
        eligibleAt: new Date(+submitted + delayMinutes * 60000),
        facts: { ...(row.facts as object), resumed: {
          generation: row.generation, attempts: row.attempts, reason: row.reason, at: now.toISOString(),
        } },
      }).where(and(eq(c.id, row.id), eq(c.state, "manual"), eq(c.generation, row.generation), isNull(c.decision)));
    }
    const sessions = await db.select({ item: work, row: c, requestId: request.id })
      .from(work)
      .innerJoin(request, and(eq(request.organizationId, org), eq(request.entityId, work.id),
        eq(request.entityType, "work_session"), eq(request.status, "pending"),
        sql`${request.entityVersion} = ${work.version}::text`))
      .leftJoin(c, and(eq(c.organizationId, org), eq(c.kind, "work_session"), eq(c.entityId, work.id), eq(c.version, work.version)))
      .where(and(eq(work.organizationId, org), eq(work.approvalStatus, "pending_review"),
        eq(work.submissionStatus, "submitted"), eq(work.recordKind, "fact"), isNull(work.deletedAt),
        sql`${work.submittedAt} is not null`, missing,
        projectId ? sql`exists (select 1 from ${links} where ${links.workSessionId} = ${work.id}
          and ${links.projectId} = ${projectId})` : undefined))
      .orderBy(asc(work.submittedAt), asc(work.id)).limit(20)
      .for("update", { of: work, skipLocked: true });
    for (const { item, row, requestId } of sessions) {
      if (row) await resume(row, item.submittedAt!);
      else await enqueue(db, "work_session", item, requestId);
    }
    if (projectId) continue;
    const bills = await db.select({ item: expense, row: c }).from(expense)
      .leftJoin(c, and(eq(c.organizationId, org), eq(c.kind, "reimbursement"), eq(c.entityId, expense.id), eq(c.version, expense.version)))
      .where(and(eq(expense.organizationId, org), eq(expense.status, "pending"),
        sql`${expense.submittedAt} is not null`, missing))
      .orderBy(asc(expense.submittedAt), asc(expense.id)).limit(20)
      .for("update", { of: expense, skipLocked: true });
    for (const { item, row } of bills) {
      if (row) await resume(row, item.submittedAt!);
      else await enqueue(db, "reimbursement", item);
    }
  }
}
