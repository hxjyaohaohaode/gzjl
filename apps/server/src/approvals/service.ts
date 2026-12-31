import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { enqueue, currentCase, resolveCase, validateResolution, type Automatic } from "../review/lifecycle.js";
import type { Database } from "@workbench/db";
import {
  approvalActions,
  approvalRequests,
  reviewCases,
  auditLogs,
  orgMemberships,
  users,
  payPeriods,
  outboxEvents,
  workBreaks,
  workSessions,
  workSessionProjectLinks,
  workSessionVersions,
} from "@workbench/db/schema";
import type { PermissionGrant } from "@workbench/shared";
import { workReviewScope } from "../work/review-scope.js";
import { lockPayrollInputs } from "../payroll/input-lock.js";

export interface ApprovalActor {
  organizationId: string;
  membershipId: string;
  grants: PermissionGrant[];
}

export class ApprovalNotFoundError extends Error {
  constructor() {
    super("审核单不存在或当前账号不在审核范围内。")
    this.name = "ApprovalNotFoundError";
  }
}

export class ApprovalConflictError extends Error {
  constructor(message = "审核单已被处理，请刷新后重试。") {
    super(message);
    this.name = "ApprovalConflictError";
  }
}

// Drizzle must encode both Date parameters using the timestamptz columns.
// A raw SQL interpolation passes Date objects to postgres-js and fails before
// PostgreSQL receives the payroll lock query. Boundaries are half open.
export function closedPeriodOverlap(org: string, start: Date, end: Date) {
  return and(eq(payPeriods.organizationId, org), inArray(payPeriods.status, ["locked", "settled"]),
    lt(payPeriods.startsAt, end), gt(payPeriods.endsAt, start));
}

function reviewGrants(actor: ApprovalActor): PermissionGrant[] {
  return actor.grants.filter((grant) => grant.permission === "work.review");
}

export class ApprovalService {
  constructor(private readonly db: Database) {}

  private async canReviewSession(
    actor: ApprovalActor,
    membershipOrgUnitId: string | null,
    workSessionId: string,
  ): Promise<boolean> {
    const grants = reviewGrants(actor);
    if (grants.some((grant) => grant.scopeKind === "organization")) return true;
    if (
      membershipOrgUnitId &&
      grants.some(
        (grant) => grant.scopeKind === "org_unit" && grant.scopeId === membershipOrgUnitId,
      )
    ) {
      return true;
    }
    const projectIds = grants
      .filter((grant) => grant.scopeKind === "project" && grant.scopeId)
      .map((grant) => grant.scopeId!);
    if (projectIds.length === 0) return false;
    const links = await this.db
      .select({ projectId: workSessionProjectLinks.projectId })
      .from(workSessionProjectLinks)
      .where(eq(workSessionProjectLinks.workSessionId, workSessionId));
    return links.some((link) => projectIds.includes(link.projectId));
  }

  async listPending(actor: ApprovalActor, limit = 50, offset = 0, sort: "export" | "waiting" | "anomaly" = "export") {
    if (reviewGrants(actor).length === 0) return [];
    const candidates = await this.db
      .select({
        request: approvalRequests,
        reviewRound: reviewCases.round,
        reviewState: reviewCases.state,
        reviewEligibleAt: reviewCases.eligibleAt,
        reviewRetryAt: sql<string | null>`${reviewCases.facts}->>'retryAt'`,
        reviewIncident: sql<boolean>`coalesce(${reviewCases.facts}->>'serviceIncident','false') = 'true'`,
        reviewOrigin: sql<string | null>`${reviewCases.facts}->>'origin'`,
        previousReason: sql<string | null>`${reviewCases.facts}->>'previousReason'`,
        changedFields: sql<string[]>`coalesce((select jsonb_agg(v->>'field') from jsonb_array_elements(${reviewCases.facts}->'changes') v), '[]'::jsonb)`,
        session: workSessions,
        requesterOrgUnitId: orgMemberships.orgUnitId,
        displayName: users.displayName,
        cutoffAt: sql<Date | null>`(select min(cutoff_at) from ${payPeriods} p where p.organization_id = ${actor.organizationId} and p.starts_at < ${workSessions.endAt} and p.ends_at > ${workSessions.startAt} and p.status = 'open')`.as("cutoff_at"),
      })
      .from(approvalRequests)
      .innerJoin(
        workSessions,
        and(
          eq(approvalRequests.entityType, "work_session"),
          eq(approvalRequests.entityId, workSessions.id),
        ),
      )
      .leftJoin(reviewCases, and(
        eq(reviewCases.organizationId, approvalRequests.organizationId),
        eq(reviewCases.kind, "work_session"),
        eq(reviewCases.entityId, workSessions.id),
        eq(reviewCases.requestId, approvalRequests.id),
        eq(reviewCases.version, workSessions.version),
      ))
      .innerJoin(orgMemberships, eq(orgMemberships.id, workSessions.membershipId))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .where(
        and(
          eq(approvalRequests.organizationId, actor.organizationId),
          eq(approvalRequests.status, "pending"),
          // Legacy requests may point at an already locked source with a
          // separate correction. Keep the authorized request discoverable.
          or(isNull(reviewCases.id), and(eq(workSessions.approvalStatus, "pending_review"),
            eq(workSessions.submissionStatus, "submitted"))),
          eq(workSessions.recordKind, "fact"),
          isNull(workSessions.deletedAt),
          ne(approvalRequests.requestedBy, actor.membershipId),
          or(isNull(approvalRequests.assignedReviewerId), eq(approvalRequests.assignedReviewerId, actor.membershipId)),
          workReviewScope(actor.grants),
        ),
      )
      .orderBy(...(sort === "waiting" ? [asc(approvalRequests.requestedAt), asc(approvalRequests.id)] : sort === "anomaly" ? [sql`jsonb_array_length(${approvalRequests.anomalyFlags}) desc`, asc(approvalRequests.requestedAt), asc(approvalRequests.id)] : [sql`cutoff_at asc nulls last`, desc(approvalRequests.priority), asc(approvalRequests.requestedAt), asc(approvalRequests.id)]))
      .limit(limit).offset(offset);

    const visible = [];
    for (const candidate of candidates) {
      if (
        candidate.request.requestedBy !== actor.membershipId &&
        (candidate.request.assignedReviewerId === null ||
          candidate.request.assignedReviewerId === actor.membershipId) &&
        (await this.canReviewSession(
          actor,
          candidate.requesterOrgUnitId,
          candidate.session.id,
        ))
      ) {
        visible.push(candidate);
        if (visible.length >= limit) break;
      }
    }
    return visible;
  }

  private async loadReviewable(actor: ApprovalActor, requestId: string) {
    const [record] = await this.db
      .select({
        request: approvalRequests,
        session: workSessions,
        requesterOrgUnitId: orgMemberships.orgUnitId,
      })
      .from(approvalRequests)
      .innerJoin(
        workSessions,
        and(
          eq(approvalRequests.entityType, "work_session"),
          eq(approvalRequests.entityId, workSessions.id),
        ),
      )
      .innerJoin(orgMemberships, eq(orgMemberships.id, workSessions.membershipId))
      .where(
        and(
          eq(approvalRequests.id, requestId),
          eq(approvalRequests.organizationId, actor.organizationId),
          eq(workSessions.organizationId, actor.organizationId),
          ne(workSessions.membershipId, actor.membershipId),
          eq(workSessions.recordKind, "fact"),
        ),
      )
      .limit(1);
    if (
      !record ||
      record.request.requestedBy === actor.membershipId ||
      (record.request.assignedReviewerId !== null &&
        record.request.assignedReviewerId !== actor.membershipId) ||
      !(await this.canReviewSession(actor, record.requesterOrgUnitId, record.session.id))
    ) {
      throw new ApprovalNotFoundError();
    }
    return record;
  }

  async decide(
    actor: ApprovalActor,
    requestId: string,
    decision: "approved" | "returned",
    reason?: string,
    options: {restore?: boolean; expectedVersion?: number|undefined; resume?: boolean; automatic?: Automatic} = {},
  ) {
    const reviewable = await this.loadReviewable(actor, requestId);
    const restore=!!options.restore;
    const automatic=options.automatic;
    if (reviewable.request.status !== (restore?"returned":"pending") || (options.expectedVersion!==undefined&&options.expectedVersion!==reviewable.session.version) ||
        reviewable.session.deletedAt || reviewable.session.lockedAt || (restore && (!reason?.trim() || !options.expectedVersion))) throw new ApprovalConflictError();
    if (decision === "returned" && (!reason || reason.trim().length < 2)) {
      throw new ApprovalConflictError("退回时必须填写明确原因。")
    }
    if (decision === "approved" && Array.isArray(reviewable.session.anomalyFlags) &&
        reviewable.session.anomalyFlags.includes("overlapping_work_requires_review") && (!reason || reason.trim().length < 2)) {
      throw new ApprovalConflictError("该计时记录与其他工作时段重叠，请填写核对说明后再批准；重叠秒数不会重复计薪。");
    }
    if (decision === "approved" && reviewable.session.endAt > new Date()) throw new ApprovalConflictError("工作结束时间尚未到，不能批准未来事实；请退回核对时间，未来安排应保存为计划。");

    return this.db.transaction(async (tx) => {
      await lockPayrollInputs(tx, actor.organizationId);
      const [locked]=await tx.select().from(workSessions).where(and(eq(workSessions.id,reviewable.session.id),
        eq(workSessions.version,reviewable.session.version),isNull(workSessions.deletedAt),isNull(workSessions.lockedAt))).for("update");
      if(!locked) throw new ApprovalConflictError();
      let row=await currentCase(tx,actor.organizationId,"work_session",locked.id);
      if(!row && !restore && !automatic) row=await enqueue(tx,"work_session",locked,requestId,true);
      if (!row || row.requestId !== requestId || row.membershipId !== locked.membershipId ||
          (!restore && row.version !== locked.version) || (automatic && row.decision !== decision))
        throw new ApprovalConflictError();
      const { evidenceKey, visibleEvidenceCount, verifiedReference } =
        await validateResolution(tx, row, locked, restore, automatic);
      if (automatic && decision === "approved" && !verifiedReference && !visibleEvidenceCount)
        throw new ApprovalConflictError("自动批准所需的核验依据已不可用，保留原单供审核员确认。");
      const confirmation = !automatic && decision === "approved"
        ? { manualConfirmation: true, visibleEvidenceCount }
        : {};
      if(restore||decision==="approved"){
        const [closed] = await tx.select({ id: payPeriods.id }).from(payPeriods)
          .where(closedPeriodOverlap(actor.organizationId, locked.startAt, locked.endAt)).limit(1);
        if(closed)throw new ApprovalConflictError("结算周期已锁定，请走差额更正。");
      }
      const [breaks, projectLinks] = await Promise.all([
        tx
          .select()
          .from(workBreaks)
          .where(eq(workBreaks.workSessionId, reviewable.session.id)),
        tx
          .select()
          .from(workSessionProjectLinks)
          .where(eq(workSessionProjectLinks.workSessionId, reviewable.session.id)),
      ]);
      const beforeSnapshot = {
        ...reviewable.session,
        breaks,
        projectLinks,
      };
      const [request] = await tx
        .update(approvalRequests)
        .set({ status: options.resume?"cancelled":decision, resolvedAt: new Date() })
        .where(
          and(
            eq(approvalRequests.id, requestId),
            eq(approvalRequests.organizationId, actor.organizationId),
            eq(approvalRequests.entityId, locked.id),
            eq(approvalRequests.requestedBy, reviewable.request.requestedBy),
            or(isNull(approvalRequests.assignedReviewerId), eq(approvalRequests.assignedReviewerId, actor.membershipId)),
            eq(approvalRequests.status, restore?"returned":"pending"),
          ),
        )
        .returning();
      if (!request) throw new ApprovalConflictError();
      const [session] = await tx
        .update(workSessions)
        .set(
          options.resume?{approvalStatus:"pending_review",submissionStatus:"submitted",version:locked.version+1,updatedAt:new Date()}:decision === "approved"
            ? {
                submissionStatus:"submitted",
                approvalStatus: "approved",
                version: reviewable.session.version + 1,
                updatedAt: new Date(),
              }
            : {
                approvalStatus: "returned",
                submissionStatus: "draft",
                version: reviewable.session.version + 1,
                updatedAt: new Date(),
              },
        )
        .where(
          and(
            eq(workSessions.id, request.entityId),
            eq(workSessions.approvalStatus, restore?"returned":"pending_review"),
            eq(workSessions.recordKind, "fact"),
            eq(workSessions.version, reviewable.session.version),
          ),
        )
        .returning();
      if (!session) throw new ApprovalConflictError("关联工时已不在待审核状态。")
      const afterSnapshot = { ...session, breaks, projectLinks };
      const human=automatic?null:actor.membershipId;
      let activeRequest=request;
      if(options.resume){
        const [replacement]=await tx.insert(approvalRequests).values({organizationId:actor.organizationId,entityType:"work_session",entityId:session.id,
          entityVersion:String(session.version),requestedBy:session.membershipId,assignedReviewerId:request.assignedReviewerId,anomalyFlags:session.anomalyFlags}).returning();
        activeRequest=replacement!;
        await enqueue(tx,"work_session",session,activeRequest.id,true);
      }
      await resolveCase(tx,session,{...row,evidenceKey},options.resume?"restored":decision,reason??"",!!automatic);
      if(options.resume){
        // The replacement stays under human control even when automatic review is enabled.
        await tx.update(reviewCases).set({state:"manual"}).where(eq(reviewCases.requestId,activeRequest.id));
      }
      await tx.insert(workSessionVersions).values({
        workSessionId: session.id,
        version: session.version,
        snapshot: afterSnapshot,
        changeReason: options.resume?"approval_restored":decision === "approved" ? "approval_approved" : "approval_returned",
        changedBy: human, automationCaseId:automatic?.caseId,
      });
      await tx.insert(approvalActions).values({
        approvalRequestId: request.id,
        actorMembershipId: human, automationCaseId:automatic?.caseId,
        action: options.resume?"cancelled":decision, metadata:{replacement:activeRequest.id,restore,...confirmation},
        reason,
        beforeSnapshot,
        afterSnapshot,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: human,
        action: options.resume?"approval.restored":`approval.${decision}`,
        entityType: "approval_request",
        entityId: request.id,
        before: { request: reviewable.request, session: beforeSnapshot },
        after: { request, session: afterSnapshot, ...confirmation },
        reason,
      });
      await tx.insert(outboxEvents).values({
        organizationId: actor.organizationId,
        eventType: "work_session.changed",
        entityType: "work_session",
        entityId: session.id,
        entityVersion: session.version,
        payload: { change: options.resume?"restored":decision },
      });
      return { request:activeRequest, session: afterSnapshot };
    });
  }

  async managementCorrect(
    actor: ApprovalActor,
    requestId: string,
    expectedVersion: number,
    changes: {
      content?: string | undefined;
      result?: string | undefined;
      blockers?: string | undefined;
      nextStep?: string | undefined;
    },
    reason: string,
  ) {
    const reviewable = await this.loadReviewable(actor, requestId);
    if (reviewable.request.status !== "pending") throw new ApprovalConflictError();
    return this.db.transaction(async (tx) => {
      await lockPayrollInputs(tx, actor.organizationId);
      const [breaks, projectLinks] = await Promise.all([
        tx
          .select()
          .from(workBreaks)
          .where(eq(workBreaks.workSessionId, reviewable.session.id)),
        tx
          .select()
          .from(workSessionProjectLinks)
          .where(eq(workSessionProjectLinks.workSessionId, reviewable.session.id)),
      ]);
      const beforeSnapshot = {
        ...reviewable.session,
        breaks,
        projectLinks,
      };
      const [session] = await tx
        .update(workSessions)
        .set({
          ...changes,
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workSessions.id, reviewable.session.id),
            eq(workSessions.version, expectedVersion),
            eq(workSessions.approvalStatus, "pending_review"),
            eq(workSessions.recordKind, "fact"),
            isNull(workSessions.lockedAt),
          ),
      )
        .returning();
      if (!session) throw new ApprovalConflictError("工时版本已变化，管理更正未应用。")
      const afterSnapshot = { ...session, breaks, projectLinks };
      await tx.insert(workSessionVersions).values({
        workSessionId: session.id,
        version: session.version,
        snapshot: afterSnapshot,
        changeReason: `管理更正：${reason}`,
        changedBy: actor.membershipId,
      });
      await tx.insert(approvalActions).values({
        approvalRequestId: requestId,
        actorMembershipId: actor.membershipId,
        action: "management_corrected",
        reason,
        beforeSnapshot,
        afterSnapshot,
      });
      await tx.insert(auditLogs).values({
        organizationId: actor.organizationId,
        actorMembershipId: actor.membershipId,
        action: "work_session.management_corrected",
        entityType: "work_session",
        entityId: session.id,
        before: beforeSnapshot,
        after: afterSnapshot,
        reason,
      });
      await enqueue(tx,"work_session",session,requestId,true);
      return afterSnapshot;
    });
  }
}
