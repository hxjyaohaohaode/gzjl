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

// Restore skipped submissions. Recover only earlier protocol failures and
// inconclusive automated passes on a still-pending, unchanged version.
// Never reopen a decision, an appeal, or an explicit human hand-off.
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
    const upgrade = parsed.data.mode === "active";
    const priorProtocol = sql`(((${c.facts}->>'prompt' like 'review-v9-%' or ${c.facts}->>'prompt' like 'review-v8-%')
            and (${c.decision} = 'manual' or ${c.decision} is null))
        or (${c.facts}->>'prompt'='review-v7-explained' and ${c.decision} is null
            and (${c.reason}='引用位置、主张或材料覆盖无法核实' or ${c.facts}->>'serviceIncident'='true'))
        or (${c.decision} = 'manual' and ${c.kind} = 'work_session' and ${c.facts}->>'prompt' in ('review-v5-work-history','review-v6-tools','review-v7-explained'))
        or (${c.decision} is null and ${c.facts}->>'prompt'='review-v6-tools'
          and (${c.reason} like '%HTTP 50%' or ${c.reason} like '%连接超时%' or ${c.reason} like '%结构化核验%' or ${c.reason} like '%引用位置%')))
      and ${c.facts}->>'workloadVersion' is null
      and (${c.facts}->>'referenceVersion' is null or ${c.facts}->>'prompt' like 'review-v9-%' or ${c.facts}->>'prompt' like 'review-v8-%')
    `;
    // One pass for legacy, inconclusive automated assessments only. A restored,
    // amended, appealed, manually claimed or already resolved item is excluded.
    const legacySources = sql`(${c.kind} = 'work_session' and ${c.decision} = 'manual'
      and ${c.facts}->>'origin' = 'initial' and ${c.facts}->>'prompt' = 'review-v10-workload-fx'
      and ${c.facts}->>'workloadVersion' = '10' and ${c.facts}->>'citationProtocol' is null
      and ${c.facts}#>>'{previousAssessment,decision}' = 'manual'
      and ${c.facts}#>>'{previousAssessment,facts,prompt}' like 'review-v9-%'
      and ${c.facts}#>>'{investigation,scope}' in ('submitted', 'repository'))`;
    const previous = sql`(${c.state} = 'manual' and ${c.generation} = ${generation}
      and ((${priorProtocol}) or ${legacySources})
      and ${c.attempts} > 0 and ${c.lease} is null
      and ${c.facts}->>'reviewFinishedAt' is not null
      and coalesce(${c.facts}->>'origin', '') <> 'restored'
      and not exists (select 1 from audit_logs a where a.entity_type='review_case' and a.entity_id=${c.id}
        and a.action in ('review.appeal','review.restore','review.takeover')))`;
    async function resume(row: ReviewCase, submitted: Date) {
      const recheck = row.generation === generation && row.attempts > 0;
      const prior = row.facts as Record<string, unknown>;
      const next = recheck ? {
        origin: prior.origin, submission: prior.submission, changes: prior.changes, previousReason: prior.previousReason,
        investigationVersion: 1, explanationVersion: 1, referenceVersion: 1, workloadVersion: 10,
        previousCorrection: prior.previousCorrection,
        previousAssessment: { facts: prior, findings: row.findings, decision: row.decision, reason: row.reason },
      } : prior;
      await db.update(c).set({
        state: "queued", generation, attempts: 0, reason: null, lease: null, updatedAt: now,
        eligibleAt: new Date(+submitted + delayMinutes * 60000),
        decision: null, findings: [],
        facts: { ...next, retryAt: null, serviceIncident: false, submittedAt: submitted.toISOString(), resumed: {
          generation: row.generation, attempts: row.attempts, reason: row.reason, at: now.toISOString(),
        } },
      }).where(and(eq(c.id, row.id), eq(c.state, "manual"), eq(c.generation, row.generation), recheck ? previous : isNull(c.decision)));
    }
    const sessions = await db.select({ item: work, row: c, requestId: request.id })
      .from(work)
      .innerJoin(request, and(eq(request.organizationId, org), eq(request.entityId, work.id),
        eq(request.entityType, "work_session"), eq(request.status, "pending"),
        sql`${request.entityVersion} = ${work.version}::text`))
      .leftJoin(c, and(eq(c.organizationId, org), eq(c.kind, "work_session"), eq(c.entityId, work.id), eq(c.version, work.version)))
      .where(and(eq(work.organizationId, org), eq(work.approvalStatus, "pending_review"),
        eq(work.submissionStatus, "submitted"), eq(work.recordKind, "fact"), isNull(work.deletedAt),
        sql`${work.submittedAt} is not null`, upgrade
          ? sql`(${missing} or (${previous} and ${c.requestId} = ${request.id} and ${c.membershipId} = ${work.membershipId}))`
          : missing,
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
        sql`${expense.submittedAt} is not null`, upgrade
          ? sql`(${missing} or (${previous} and ${c.membershipId} = ${expense.membershipId}))`
          : missing))
      .orderBy(asc(expense.submittedAt), asc(expense.id)).limit(20)
      .for("update", { of: expense, skipLocked: true });
    for (const { item, row } of bills) {
      if (row) await resume(row, item.submittedAt!);
      else await enqueue(db, "reimbursement", item);
    }
  }
}
