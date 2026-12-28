import { currentCase, enqueue, resolveCase, retire, validateResolution, type Automatic } from "../review/lifecycle.js";
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { attachmentLinks, attachments, auditLogs, compensationPlans, compensationPlanVersions, organizations, outboxEvents, payPeriods, payrollAdjustments, payrollRuns, reimbursementRequests, users, orgMemberships } from "@workbench/db/schema";
import { hasPermission, zonedCalendarTime } from "@workbench/shared";
import type { AuthContext } from "../auth/service.js";
import { PayrollConflictError, PayrollNotFoundError } from "./service.js";
import { lockPayrollInputs } from "./input-lock.js";
import { effectivePlanRange } from "./plan-range.js";
import { ensureMonthlyPeriods } from "./monthly-periods.js";

export const canReviewReimbursements = (actor: AuthContext) =>
  hasPermission(actor.grants, "payroll.settle", { scopeKind: "organization" });

export class ReimbursementService {
  constructor(private readonly db: Database) {}

  async list(actor: AuthContext, input: { from?: string | undefined; to?: string | undefined; pendingOnly?: boolean | undefined; ownOnly?: boolean | undefined; reviewedOnly?: boolean | undefined; id?: string | undefined; before?: string | undefined; limit?: number | undefined } = {}) {
    const reviewer = canReviewReimbursements(actor) && !input.ownOnly;
    if (reviewer) await ensureMonthlyPeriods(this.db, actor.organizationId);
    const [organization] = await this.db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, actor.organizationId));
    const timezone = organization?.timezone ?? "Asia/Shanghai";
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit" }).formatToParts(new Date());
    const year = Number(parts.find((part) => part.type === "year")!.value), month = Number(parts.find((part) => part.type === "month")!.value);
    const from = input.from ?? `${year}-${String(month).padStart(2, "0")}-01`;
    const to = input.to ?? new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    const boundary = (value: string) => { const [y, m, d] = value.split("-").map(Number); return zonedCalendarTime(y!, m!, d!, 0, 0, timezone); };
    const [beforeAt, beforeId] = input.before?.split("|") ?? [];
    const limit = input.limit ?? 100;
    // Approved expenses belong to their assigned salary period's start month.
    // Unapproved expenses use their expense date. This also keeps legacy
    // periods with an imprecise end boundary from leaking into the next month.
    // A September expense explicitly approved into October remains October's
    // payable; approval never silently moves an already assigned adjustment.
    const range = or(
      and(eq(reimbursementRequests.status, "approved"), gte(payPeriods.startsAt, boundary(from)), lt(payPeriods.startsAt, boundary(to))),
      and(ne(reimbursementRequests.status, "approved"), sql`${reimbursementRequests.expenseDate} >= ${from}`, sql`${reimbursementRequests.expenseDate} < ${to}`),
    );
    const items = await this.db.select({ request: reimbursementRequests, memberName: users.displayName,
      reviewRound: sql<number|null>`(select rc.round from review_cases rc where rc.organization_id=${reimbursementRequests.organizationId}
        and rc.kind='reimbursement' and rc.entity_id=${reimbursementRequests.id} order by rc.version desc limit 1)`, periodName: payPeriods.name, periodStatus: payPeriods.status })
      .from(reimbursementRequests)
      .innerJoin(orgMemberships, eq(orgMemberships.id, reimbursementRequests.membershipId))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(payPeriods, eq(payPeriods.id, reimbursementRequests.payPeriodId))
      .where(and(eq(reimbursementRequests.organizationId, actor.organizationId),
        reviewer ? or(eq(reimbursementRequests.membershipId, actor.membershipId), ne(reimbursementRequests.status, "draft")) : eq(reimbursementRequests.membershipId, actor.membershipId),
        reviewer && (input.pendingOnly || input.reviewedOnly) ? ne(reimbursementRequests.membershipId, actor.membershipId) : undefined,
        input.reviewedOnly ? inArray(reimbursementRequests.status, ["approved", "rejected","returned"]) : undefined,
        input.id ? eq(reimbursementRequests.id, input.id) : input.pendingOnly ? eq(reimbursementRequests.status, "pending") : range,
        beforeAt && beforeId ? or(lt(reimbursementRequests.createdAt, new Date(beforeAt)), and(eq(reimbursementRequests.createdAt, new Date(beforeAt)), lt(reimbursementRequests.id, beforeId))) : undefined))
      .orderBy(desc(reimbursementRequests.createdAt), desc(reimbursementRequests.id)).limit(limit + 1);
    const periods = reviewer ? await this.db.select().from(payPeriods)
      .where(and(eq(payPeriods.organizationId, actor.organizationId), inArray(payPeriods.status, ["open", "pending_confirmation"])))
      .orderBy(desc(payPeriods.startsAt)) : [];
    const page = items.slice(0, limit), last = page.at(-1)?.request;
    return { items: page.map(({ request, ...details }) => ({ ...request, ...details })), periods, canReview: reviewer, membershipId: actor.membershipId,
      range: { from, to, timezone }, nextCursor: items.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null };
  }

  async create(actor: AuthContext, input: { title: string; description: string; expenseDate: string; amount: string; currency: string }) {
    return this.db.transaction(async (tx) => {
      const [request] = await tx.insert(reimbursementRequests).values({ ...input,
        organizationId: actor.organizationId, membershipId: actor.membershipId }).returning();
      await tx.insert(auditLogs).values({ organizationId: actor.organizationId, actorMembershipId: actor.membershipId,
        action: "reimbursement.created", entityType: "reimbursement", entityId: request!.id, after: request });
      await tx.insert(outboxEvents).values({ organizationId: actor.organizationId, eventType: "payroll.changed", entityType: "reimbursement",
        entityId: request!.id, entityVersion: 1, payload: { change: "created" } });
      return request!;
    });
  }

  private async checkEvidence(tx: Pick<Database, "select">, organizationId: string, id: string) {
        const evidence = await tx.select({ item: attachments }).from(attachmentLinks)
          .innerJoin(attachments, eq(attachments.id, attachmentLinks.attachmentId))
          .where(and(eq(attachmentLinks.entityType, "reimbursement"), eq(attachmentLinks.entityId, id),
            eq(attachments.organizationId, organizationId), isNull(attachments.deletedAt)));
        if (!evidence.some(({ item }) => item.status === "available" && item.visibility !== "private"))
          throw new PayrollConflictError("请先添加至少一项已核验且对审批人可见的发票或报销凭证。");
        if (evidence.some(({ item }) => item.status === "pending_upload"))
          throw new PayrollConflictError("还有文件未上传完成，请完成上传或移除后提交。");
  }

  async revise(actor:AuthContext,id:string,expectedVersion:number,values:{title:string;description:string;amount:string;currency:string;expenseDate:string}, resubmit=false){
    return this.db.transaction(async tx=>{
      await lockPayrollInputs(tx,actor.organizationId);
      const [before]=await tx.select().from(reimbursementRequests).where(and(eq(reimbursementRequests.id,id),
        eq(reimbursementRequests.organizationId,actor.organizationId),eq(reimbursementRequests.membershipId,actor.membershipId),
        eq(reimbursementRequests.version,expectedVersion),inArray(reimbursementRequests.status,["draft","returned","rejected"]))).for("update");
      if(!before||before.payPeriodId)throw new PayrollConflictError("当前原单已变化或不可修订。");
      if(resubmit) await this.checkEvidence(tx,actor.organizationId,id);
      const [after]=await tx.update(reimbursementRequests).set({...values,status:resubmit?"pending":"draft",
        ...(resubmit ? {submittedAt:new Date()} : {}),version:before.version+1,updatedAt:new Date()})
        .where(eq(reimbursementRequests.id,id)).returning();
      if(resubmit) await enqueue(tx,"reimbursement",after!);
      else await retire(tx,actor.organizationId,"reimbursement",id);
      await tx.insert(auditLogs).values({organizationId:actor.organizationId,actorMembershipId:actor.membershipId,
        action:resubmit?"reimbursement.resubmitted":"reimbursement.revised",entityType:"reimbursement",entityId:id,before,after});
      await tx.insert(outboxEvents).values({organizationId:actor.organizationId,eventType:"payroll.changed",entityType:"reimbursement",
        entityId:id,entityVersion:after!.version,payload:{change:resubmit?"submitted":"revised"}});
      return after!;
    });
  }

  async act(actor: AuthContext, id: string, input: { action: "submit" | "cancel" | "approve" | "reject" | "return" | "restore" | "overturn"; expectedVersion: number; note?: string | undefined; payPeriodId?: string | undefined },automatic?:Automatic) {
    return this.db.transaction(async (tx) => {
      await lockPayrollInputs(tx, actor.organizationId);
      const [request] = await tx.select().from(reimbursementRequests)
        .where(and(eq(reimbursementRequests.id, id), eq(reimbursementRequests.organizationId, actor.organizationId)))
        .for("update");
      if (!request) throw new PayrollNotFoundError();
      if (request.version !== input.expectedVersion) throw new PayrollConflictError("报销状态已变化，请刷新后重试。");
      const restoring=input.action==="restore"||input.action==="overturn";
      const approving=input.action==="approve"||input.action==="overturn";
      const reviewing = approving || restoring || input.action === "reject" || input.action==="return";
      if((restoring||input.action==="return")&&!input.note?.trim())throw new PayrollConflictError("请填写处理依据。");
      const human=automatic?null:actor.membershipId;
      if (reviewing ? (!canReviewReimbursements(actor) || request.membershipId === actor.membershipId) : request.membershipId !== actor.membershipId)
        throw new PayrollConflictError(reviewing ? "需要另一位有薪资结算权限的人员审批，不能审批自己的报销。" : "只能操作自己的报销申请。");
      if ((input.action === "submit" && request.status !== "draft") ||
          (reviewing && request.status !== (restoring?"returned":"pending")) ||
          (input.action === "cancel" && !["draft", "pending"].includes(request.status)))
        throw new PayrollConflictError("当前状态不允许此操作。");
      let row=await currentCase(tx,actor.organizationId,"reimbursement",id);
      if(reviewing){
        if(!row&&!restoring&&!automatic)row=await enqueue(tx,"reimbursement",request,undefined,true);
        if(!row)throw new PayrollConflictError("原单状态已变化。");
        await validateResolution(tx,row,request,restoring,automatic);
      }
      if (input.action === "submit"||approving||restoring) {
        await this.checkEvidence(tx, actor.organizationId, id);
      }
      if (approving) {
        if (!input.payPeriodId) throw new PayrollConflictError("请选择计入的未结算薪资周期。");
        const [period] = await tx.select().from(payPeriods).where(and(eq(payPeriods.id, input.payPeriodId),
          eq(payPeriods.organizationId, actor.organizationId))).for("update");
        if (!period || (automatic&&period.status!=="open") || !["open", "pending_confirmation"].includes(period.status)) throw new PayrollConflictError("周期正在处理或已结算，请选择其他未结算周期。");
        const [activeRun] = await tx.select({ id: payrollRuns.id }).from(payrollRuns)
          .where(and(eq(payrollRuns.payPeriodId, period.id), inArray(payrollRuns.status, ["queued", "calculating", "settled"])));
        if (activeRun) throw new PayrollConflictError("周期正在处理或已结算，请刷新后选择未结算周期。");
        const [plan] = await tx.select({ currency: compensationPlans.currency }).from(compensationPlans)
          .innerJoin(compensationPlanVersions, eq(compensationPlanVersions.compensationPlanId, compensationPlans.id))
          .where(and(eq(compensationPlans.organizationId, actor.organizationId),
            eq(compensationPlans.membershipId, request.membershipId), isNull(compensationPlans.archivedAt),
            effectivePlanRange(period.startsAt, period.endsAt)));
        if (!plan || plan.currency !== request.currency) throw new PayrollConflictError("请先为申请人配置周期内生效且币种一致的薪资方案；系统不会自动换汇。");
        await tx.insert(payrollAdjustments).values({ organizationId: actor.organizationId, membershipId: request.membershipId,
          payPeriodId: period.id, amount: request.amount, currency: request.currency,
          reason: `报销：${request.title}`, sourceEntityType: "reimbursement", sourceEntityId: id,
          createdBy: request.membershipId, approvedBy: human, automationCaseId:automatic?.caseId, approvedAt: new Date() });
        // Invalidate inside the same transaction: stale files can never be
        // confirmed between approval and the next automatic calculation.
        await tx.update(payrollRuns).set({ status: "cancelled", errorSummary: "新增获批报销，等待自动更新计算。" })
          .where(and(eq(payrollRuns.payPeriodId, period.id), inArray(payrollRuns.status, ["ready", "review_required"])));
        await tx.update(payPeriods).set({ status: "open", updatedAt: new Date() }).where(eq(payPeriods.id, period.id));
      }
      const status = { submit: "pending", cancel: "cancelled", approve: "approved", reject: "rejected",return:"returned",restore:"pending",overturn:"approved" }[input.action] as typeof request.status;
      const [updated] = await tx.update(reimbursementRequests).set({ status, version: sql`${reimbursementRequests.version} + 1`, updatedAt: new Date(),
        ...(input.action === "submit" ? { submittedAt: new Date() } : {}),
        ...(reviewing ? { reviewedBy: human, reviewedAt: new Date(), reviewNote: input.note ?? null } : {}),
        ...(approving ? { payPeriodId: input.payPeriodId } : {}),
      }).where(eq(reimbursementRequests.id, id)).returning();
      await tx.insert(auditLogs).values({ organizationId: actor.organizationId, actorMembershipId: human,
        action: `reimbursement.${input.action}`, entityType: "reimbursement", entityId: id, before: request, after: updated });
      await tx.insert(outboxEvents).values({ organizationId: actor.organizationId, eventType: "payroll.changed",
        entityType: "reimbursement", entityId: id, entityVersion: updated!.version, payload: { change: input.action } });
      if(input.action==="submit")await enqueue(tx,"reimbursement",updated!);
      else if(input.action==="cancel")await retire(tx,actor.organizationId,"reimbursement",id);
      else if(row){
        await resolveCase(tx,updated!,row,approving?"approved":input.action==="restore"?"restored":input.action==="reject"?"rejected":"returned",input.note??"",!!automatic);
        if(input.action==="restore"){
          await enqueue(tx,"reimbursement",updated!,undefined,true);
          const {notice}=await import("../review/lifecycle.js");
          await notice(tx,updated!,"restored","reimbursement");
        }
      }
      return updated!;
    });
  }
}
