import { createHash } from "node:crypto";
import { roundMoney, withChatEffort, type AiEffort } from "@workbench/shared";

import { and, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  aiJobs,
  aiReports,
  aiReportSources,
  auditLogs,
  orgMemberships,
  orgUnits,
  outboxEvents,
  payrollItems,
  payrollRuns,
  payPeriods,
  projectMembers,
  projectNodes,
  projects,
  users,
  workSessions,
  workTypes,
} from "@workbench/db/schema";

import { isAuthorized } from "../auth/authorization.js";
import type { AnalyticsActor, AnalyticsService } from "../analytics/service.js";
import type { PayrollService } from "../payroll/service.js";
import type { AiConfigurationService } from "./configuration.js";
import { aiPermissionSnapshot, canReadAiJob } from "./access.js";
import { visibleWorkText } from "../work/review-scope.js";

export const aiTaskTypes = [
  "daily_summary",
  "weekly_summary",
  "monthly_summary",
  "work_rhythm",
  "project_progress",
  "project_blockers",
  "organization_summary",
  "operations_brief",
  "executive_brief",
  "salary_explanation",
  "assistant_chat",
] as const;
export type AiTaskType = (typeof aiTaskTypes)[number];

export const aiPageAreas = [
  "home",
  "work",
  "calendar",
  "projects",
  "project",
  "team",
  "analytics",
  "payroll",
  "approvals",
  "organization",
  "security",
  "notifications",
  "imports",
  "ai",
] as const;
export type AiPageArea = (typeof aiPageAreas)[number];

const aiPageLabels: Record<AiPageArea, string> = {
  home: "今日工作台",
  work: "工作记录",
  calendar: "日历",
  projects: "项目列表",
  project: "项目详情",
  team: "团队动态",
  analytics: "数据分析",
  payroll: "我的薪资",
  approvals: "审批",
  organization: "组织与人员",
  security: "账户安全",
  notifications: "通知设置",
  imports: "导入工时",
  ai: "AI 工作洞察",
};

const taskGoals: Record<AiTaskType, string> = {
  daily_summary: "总结当日已经记录的工作事实、产出、阻塞与下一步，不补写未发生的工作。",
  weekly_summary: "生成本周可直接校对的工作周报，区分事实、风险和建议。",
  monthly_summary: "生成月度工作回顾，说明投入结构、变化与仍需确认的事项。",
  work_rhythm: "分析有记录支持的工作节奏与时段分布，不评价人格、勤奋程度或健康状况。",
  project_progress: "按项目汇总投入和进展证据；工时不能被直接解释为完成度。",
  project_blockers: "仅根据工作记录中的阻塞与项目事实定位风险，并给出可验证的处理建议。",
  organization_summary: "汇总授权范围内的组织工作事实，不做员工排名、处罚或绩效结论。",
  operations_brief: "生成运营执行简报：按紧急程度整理待审核、阻塞、异常、协作缺口和下一步动作；每项动作标明事实依据、建议责任角色和建议时间，不虚构负责人或截止日期。",
  executive_brief: "生成负责人决策简报：说明组织投入、项目进展、交付与审核风险、需要决策的事项及未来七天关注点；严格区分事实、推断和建议，不做员工排名或无依据的绩效评价。",
  salary_explanation: "解释本人可见的工资周期、计薪分项、调整与预估状态；逐字使用既有金额，不重新计薪或猜测税费。",
  assistant_chat: "回答用户关于工作、成员状态和项目状态的问题；结论必须能回溯到当前授权范围内的事实。",
};

export interface AiReportRequest {
  taskType: AiTaskType;
  scope: "self" | "team";
  from: Date;
  to: Date;
  effort?: AiEffort | undefined;
  question?: string | undefined;
  conversationId?: string | undefined;
  pageContext?:
    | {
        area: AiPageArea;
        entityId?: string | undefined;
      }
    | undefined;
}

export class AiUnavailableError extends Error {
  constructor() { super("AI 服务未启用或尚未配置 API Key；核心业务不受影响。") ; this.name = "AiUnavailableError"; }
}

export class AiJobConflictError extends Error {
  constructor(message: string) { super(message); this.name = "AiJobConflictError"; }
}

export class AiPayrollAccessError extends Error {
  constructor() {
    super("薪资解释只支持本人范围，并要求当前账号具备查看本人薪资的权限。");
    this.name = "AiPayrollAccessError";
  }
}

function compactPayrollTrace(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const trace = value as Record<string, unknown>;
  const takeStrings = (candidate: unknown, maximum: number) =>
    Array.isArray(candidate)
      ? candidate
          .filter((item): item is string => typeof item === "string")
          .slice(0, maximum)
      : undefined;
  return {
    ...(typeof trace.date === "string" ? { date: trace.date } : {}),
    ...(typeof trace.timezone === "string" ? { timezone: trace.timezone } : {}),
    ...(typeof trace.estimate === "boolean" ? { estimate: trace.estimate } : {}),
    ...(typeof trace.effectiveFrom === "string" || trace.effectiveFrom instanceof Date
      ? { effectiveFrom: trace.effectiveFrom }
      : {}),
    ...(typeof trace.effectiveTo === "string" || trace.effectiveTo instanceof Date
      ? { effectiveTo: trace.effectiveTo }
      : {}),
    ...(takeStrings(trace.dates, 93) ? { dates: takeStrings(trace.dates, 93) } : {}),
    ...(takeStrings(trace.ruleIds, 32) ? { ruleIds: takeStrings(trace.ruleIds, 32) } : {}),
    ...(takeStrings(trace.sourceIds, 60) ? { sourceIds: takeStrings(trace.sourceIds, 60) } : {}),
  };
}

export class AiService {
  constructor(
    private readonly db: Database,
    private readonly analytics: AnalyticsService,
    private readonly configuration: AiConfigurationService,
    private readonly payroll: PayrollService,
  ) {}

  async requestReport(actor: AnalyticsActor, input: AiReportRequest) {
    const { taskType, scope, from, to } = input;
    const question = input.question?.trim();
    const conversationId = input.conversationId?.trim() || "primary";
    const canViewOwnPayroll =
      scope === "self" &&
      isAuthorized(actor.grants, "payroll.view_own", {
        scopeKind: "self",
        scopeId: actor.membershipId,
      });
    if (taskType === "salary_explanation" && !canViewOwnPayroll) {
      throw new AiPayrollAccessError();
    }
    const configured = await this.configuration.resolveEffective(actor.organizationId);
    if (!configured) throw new AiUnavailableError();
    const effort = taskType === "assistant_chat" ? input.effort : undefined;
    const provider = withChatEffort(configured, effort);
    const analysisActor =
      scope === "self"
        ? { ...actor, grants: actor.grants.filter((grant) => grant.scopeKind === "self") }
        : actor;
    const facts = await this.analytics.summary(analysisActor, from, to);
    const organizationFacts = analysisActor.grants.some((g) => ["work.view_full_scope", "analytics.view_team"].includes(g.permission) && g.scopeKind === "organization");
    const memberRows = await this.db
      .select({
        membershipId: orgMemberships.id,
        displayName: users.displayName,
        status: orgMemberships.status,
        orgUnitId: orgMemberships.orgUnitId,
        orgUnitName: orgUnits.name,
        positionTitle: orgMemberships.positionTitle,
        joinedAt: orgMemberships.joinedAt,
      })
      .from(orgMemberships)
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(orgUnits, eq(orgUnits.id, orgMemberships.orgUnitId))
      .where(
        and(
          eq(orgMemberships.organizationId, actor.organizationId),
          scope === "self" || !organizationFacts ? inArray(orgMemberships.id, [...new Set([actor.membershipId, ...facts.byMember.map((m) => m.membershipId)])]) : undefined,
        ),
      )
      .limit(200);
    const includePayroll =
      canViewOwnPayroll &&
      (taskType === "salary_explanation" || taskType === "assistant_chat");
    const [memberProjects, access, ownPayroll] = await Promise.all([
      scope === "self"
        ? this.db
            .select({ projectId: projectMembers.projectId })
            .from(projectMembers)
            .where(
              and(
                eq(projectMembers.membershipId, actor.membershipId),
                isNull(projectMembers.leftAt),
              ),
            )
        : Promise.resolve([]),
      this.analytics.buildAccessCondition(analysisActor),
      includePayroll
        ? this.payroll.listOwn(actor, { from, to })
        : Promise.resolve(null),
    ]);
    const accessibleProjectIds = [
      ...new Set([
        ...facts.byProject
          .map((item) => item.projectId)
          .filter((id): id is string => Boolean(id)),
        ...memberProjects.map((item) => item.projectId),
      ]),
    ];
    const recentRecords = await this.db
      .select({
        id: workSessions.id,
        version: workSessions.version,
        memberId: workSessions.membershipId,
        displayName: users.displayName,
        startAt: workSessions.startAt,
        endAt: workSessions.endAt,
        netSeconds: workSessions.netSeconds,
        content: visibleWorkText(workSessions.content, actor.membershipId, analysisActor.grants),
        result: visibleWorkText(workSessions.result, actor.membershipId, analysisActor.grants),
        blockers: visibleWorkText(workSessions.blockers, actor.membershipId, analysisActor.grants),
        nextStep: visibleWorkText(workSessions.nextStep, actor.membershipId, analysisActor.grants),
        submissionStatus: workSessions.submissionStatus,
        approvalStatus: workSessions.approvalStatus,
        workType: workTypes.name,
        projectId: projects.id,
        projectName: projects.name,
        nodeId: projectNodes.id,
        nodeTitle: projectNodes.title,
      })
      .from(workSessions)
      .innerJoin(orgMemberships, eq(orgMemberships.id, workSessions.membershipId))
      .innerJoin(users, eq(users.id, orgMemberships.userId))
      .leftJoin(workTypes, eq(workTypes.id, workSessions.workTypeId))
      .leftJoin(projectNodes, eq(projectNodes.id, workSessions.primaryProjectNodeId))
      .leftJoin(projects, eq(projects.id, projectNodes.projectId))
      .where(
        and(
          access,
          gt(workSessions.endAt, from),
          lt(workSessions.startAt, to),
          eq(workSessions.recordKind, "fact"),
          isNull(workSessions.deletedAt),
        ),
      )
      .orderBy(desc(workSessions.startAt));
    const projectRows =
      scope === "self" && accessibleProjectIds.length === 0
        ? []
        : await this.db
            .select({
              projectId: projects.id,
              projectName: projects.name,
              projectStatus: projects.status,
              projectDueAt: projects.dueAt,
              projectVersion: projects.version,
              nodeId: projectNodes.id,
              nodeTitle: projectNodes.title,
              nodeStatus: projectNodes.status,
              nodeProgress: projectNodes.progress,
              nodeWeight: projectNodes.weight,
              nodeDueAt: projectNodes.dueAt,
              nodeVersion: projectNodes.version,
            })
            .from(projects)
            .leftJoin(
              projectNodes,
              and(eq(projectNodes.projectId, projects.id), isNull(projectNodes.deletedAt)),
            )
            .where(
              and(
                eq(projects.organizationId, actor.organizationId),
                isNull(projects.deletedAt),
                !organizationFacts ? inArray(projects.id, accessibleProjectIds) : undefined,
              ),
            )
;
    const projectContext = new Map<
      string,
      {
        id: string;
        name: string;
        status: string;
        dueAt: Date | null;
        version: number;
        recordedSeconds: number;
        nodes: Array<{
          id: string;
          title: string;
          status: string;
          progress: string;
          weight: string;
          dueAt: Date | null;
          version: number;
        }>;
      }
    >();
    for (const row of projectRows) {
      const project = projectContext.get(row.projectId) ?? {
        id: row.projectId,
        name: row.projectName,
        status: row.projectStatus,
        dueAt: row.projectDueAt,
        version: row.projectVersion,
        recordedSeconds:
          facts.byProject.find((item) => item.projectId === row.projectId)?.seconds ?? 0,
        nodes: [],
      };
      if (row.nodeId && row.nodeTitle && row.nodeStatus && row.nodeProgress && row.nodeWeight) {
        project.nodes.push({
          id: row.nodeId,
          title: row.nodeTitle,
          status: row.nodeStatus,
          progress: row.nodeProgress,
          weight: row.nodeWeight,
          dueAt: row.nodeDueAt,
          version: row.nodeVersion ?? 1,
        });
      }
      projectContext.set(row.projectId, project);
    }
    const requestedPageContext = input.pageContext;
    const pageContext = requestedPageContext
      ? {
          area: requestedPageContext.area,
          label: aiPageLabels[requestedPageContext.area],
          ...(requestedPageContext.area === "project" &&
          requestedPageContext.entityId &&
          projectContext.has(requestedPageContext.entityId)
            ? { entityId: requestedPageContext.entityId }
            : {}),
        }
      : undefined;
    const conversationRows =
      taskType === "assistant_chat"
        ? await this.db
            .select({ job: aiJobs, report: aiReports })
            .from(aiJobs)
            .leftJoin(aiReports, eq(aiReports.aiJobId, aiJobs.id))
            .where(
              and(
                eq(aiJobs.organizationId, actor.organizationId),
                eq(aiJobs.requestedBy, actor.membershipId),
                eq(aiJobs.taskType, "assistant_chat"),
              ),
            )
            .orderBy(desc(aiJobs.queuedAt))
            .limit(30)
        : [];
    const conversationHistory = conversationRows
      .filter((entry) => {
        const jobScope = entry.job.scope as { conversationId?: unknown };
        return (jobScope.conversationId || "primary") === conversationId && canReadAiJob(actor, entry.job) &&
          ((entry.job.scope as { scope?: string }).scope ?? "self") === scope;
      })
      .slice(0, 10)
      .reverse()
      .map((entry) => ({
        question: String((entry.job.scope as { question?: unknown }).question ?? ""),
        answer: entry.report?.summary ?? null,
      }));
    const payrollItems = (ownPayroll?.items ?? []).slice(0, 12).map((record) => ({
      period: {
        id: record.period.id,
        name: record.period.name,
        timezone: record.period.timezone,
        startsAt: record.period.startsAt,
        endsAt: record.period.endsAt,
        status: record.period.status,
        settledAt: record.period.settledAt,
      },
      run: {
        id: record.run.id,
        runNumber: record.run.runNumber,
        status: record.run.status,
        calculationVersion: record.run.calculationVersion,
        settledAt: record.run.settledAt,
      },
      item: {
        id: record.item.id,
        currency: record.item.currency,
        approvedSeconds: record.item.approvedSeconds,
        pendingSeconds: record.item.pendingSeconds,
        grossAmount: roundMoney(record.item.grossAmount),
        adjustmentAmount: roundMoney(record.item.adjustmentAmount),
        finalAmount: roundMoney(record.item.finalAmount),
        estimate: record.item.estimate,
        needsReview: record.item.needsReview,
      },
      components: record.components.slice(0, 32).map((component) => ({
        id: component.id,
        type: component.type,
        label: component.label,
        sourceEntityType: component.sourceEntityType,
        sourceEntityId: component.sourceEntityId,
        sourceVersion: component.sourceVersion,
        quantity: component.quantity,
        unit: component.unit,
        rate: component.rate ? roundMoney(component.rate) : null,
        multiplier: component.multiplier,
        amount: roundMoney(component.amount),
        calculationTrace: compactPayrollTrace(component.calculationTrace),
      })),
      componentsTruncated: record.components.length > 32,
      dailyBreakdown: record.dailyBreakdown.slice(0, 93).map((day) => ({ ...day, amount: roundMoney(day.amount), estimatedAmount: roundMoney(day.estimatedAmount) })),
      dailyBreakdownTruncated: record.dailyBreakdown.length > 93,
    }));
    const payrollSources = (ownPayroll?.items ?? []).flatMap((record) => [
      {
        entityType: "payroll_item",
        entityId: record.item.id,
        entityVersion: `${record.run.status}:${record.run.inputHash}`,
        label: `工资事实 · ${record.period.name}`,
      },
      {
        entityType: "pay_period",
        entityId: record.period.id,
        entityVersion: `${record.period.status}:${record.period.updatedAt.toISOString()}`,
        label: `薪资周期 · ${record.period.name}`,
      },
      ...record.components.map((component) => ({
        entityType: "payroll_component",
        entityId: component.id,
        entityVersion: component.sourceVersion ?? undefined,
        label: `${record.period.name} · ${component.label}`,
      })),
    ]);
    const sourceManifest = [
      ...recentRecords.map((r) => ({ entityType: "work_session", entityId: r.id, entityVersion: String(r.version), label: `工作记录 · ${r.displayName} · ${r.startAt.toISOString()}` })),
      ...[...projectContext.values()].flatMap((p) => [{ entityType: "project", entityId: p.id, entityVersion: String(p.version), label: p.name }, ...p.nodes.map((n) => ({ entityType: "project_node", entityId: n.id, entityVersion: String(n.version), label: `${p.name} · ${n.title}` }))]),
      ...payrollSources,
    ];
    const sourceSummary = { ...this.limitSourceSummary({
      taskType,
      taskGoal: taskGoals[taskType],
      ...(question
        ? {
            question,
            conversationId,
            conversationHistory,
            ...(pageContext ? { pageContext } : {}),
          }
        : {}),
      scope,
      range: facts.range,
      totals: facts.totals,
      byDay: facts.byDay,
      byProject: facts.byProject,
      byMember: scope === "team" ? facts.byMember : [],
      byWorkType: facts.byWorkType,
      byApproval: facts.byApproval,
      byHour: facts.byHour,
      funnel: facts.funnel,
      ...(includePayroll
        ? {
            payroll: {
              privacyScope: "self_only",
              range: { from, to },
              summary: (ownPayroll?.summary ?? []).map((item) => ({ ...item,
                settledAmount: roundMoney(item.settledAmount), pendingAmount: roundMoney(item.pendingAmount), totalAmount: roundMoney(item.totalAmount),
              })),
              items: payrollItems,
              itemsTruncated: (ownPayroll?.items.length ?? 0) > payrollItems.length,
            },
          }
        : {}),
      members: memberRows.map((member) => ({
        ...member,
        recordedSeconds:
          facts.byMember.find((item) => item.membershipId === member.membershipId)?.seconds ??
          (member.membershipId === actor.membershipId ? facts.totals.totalSeconds : 0),
      })),
      projects: [...projectContext.values()].map((project) => ({
        ...project,
        nodes: project.nodes.slice(0, 40),
        nodesTruncated: project.nodes.length > 40,
      })),
      recentRecords: recentRecords.slice(0, 60).map((record) => ({
        ...record,
        // The model needs the work narrative, not unlimited editor text. The
        // durable record remains untouched and is referenced by id/version.
        content: record.content.slice(0, 2_000),
        result: record.result.slice(0, 2_000),
        blockers: record.blockers.slice(0, 1_000),
        nextStep: record.nextStep.slice(0, 1_000),
      })),
      sources: taskType === "salary_explanation" ? [...payrollSources, ...sourceManifest.filter((s) => !s.entityType.startsWith("payroll") && s.entityType !== "pay_period")] : sourceManifest,
    }), sourceManifest, ...(recentRecords.length > 60 ? { inputTruncated: true } : {}) };
    const inputHash = createHash("sha256")
      // Provider/model/output-cap changes can materially affect a report even
      // when the business facts are unchanged.  Keep those non-secret inputs
      // in the de-duplication key so an Owner's configuration change cannot
      // accidentally return an old report from a different provider.
      .update(
        JSON.stringify({
          sourceSummary,
          ...(effort ? { effort } : {}),
          // Reports are returned only to the requesting member.  Including
          // that member in the key prevents two employees with coincidentally
          // identical (for example, empty) self summaries from reusing an
          // inaccessible job that the list/detail authorization would hide.
          requesterMembershipId: actor.membershipId,
          permissionSnapshot: aiPermissionSnapshot(actor, scope),
          provider: {
            source: provider.source,
            baseUrl: provider.baseUrl,
            model: provider.model,
            maxOutputTokens: provider.maxOutputTokens,
            configurationVersion: provider.configurationVersion,
            generationOptions: provider.generationOptions,
          },
          template: "structured-work-intelligence-v6-provenance",
        }),
      )
      .digest("hex");
    return this.db.transaction(async (tx) => {
      // A transaction-scoped PostgreSQL lock makes de-duplication and quota
      // accounting atomic for one organization. Without it, simultaneous
      // clicks from multiple devices could all observe the same final slot.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${actor.organizationId}))`,
      );
      const [existing] = await tx
        .select()
        .from(aiJobs)
        .where(
          and(
            eq(aiJobs.organizationId, actor.organizationId),
            eq(aiJobs.taskType, taskType),
            eq(aiJobs.inputHash, inputHash),
          ),
        )
        .limit(1);
      if (existing) return existing;
      await this.configuration.assertQuota(actor.organizationId, tx);
      const [job] = await tx.insert(aiJobs).values({ organizationId: actor.organizationId, requestedBy: actor.membershipId, scope: { scope, from, to, ...(effort ? { effort } : {}), permissionSnapshot: aiPermissionSnapshot(actor, scope), ...(question ? { question, conversationId, ...(pageContext ? { pageContext } : {}) } : {}) }, taskType, provider: provider.generationOptions.protocol, model: provider.model, promptTemplateVersion: "structured-work-intelligence-v6-provenance", inputHash, sourceSummary, maxAttempts: provider.maxAttempts, maxOutputTokens: provider.maxOutputTokens }).returning();
      if (!job) throw new Error("Failed to create AI job");
      await tx.insert(outboxEvents).values({ organizationId: actor.organizationId, eventType: "ai.job.queued", entityType: "ai_job", entityId: job.id, entityVersion: 1, payload: { jobId: job.id } });
      return job;
    });
  }

  async list(actor: AnalyticsActor) {
    const items = await this.db.select({ job: aiJobs, report: aiReports }).from(aiJobs).leftJoin(aiReports, eq(aiReports.aiJobId, aiJobs.id)).where(and(eq(aiJobs.organizationId, actor.organizationId), eq(aiJobs.requestedBy, actor.membershipId))).orderBy(desc(aiJobs.queuedAt)).limit(100);
    return items.filter((entry) => canReadAiJob(actor, entry.job));
  }

  async detail(actor: AnalyticsActor, reportId: string) {
    const [record] = await this.db.select({ job: aiJobs, report: aiReports }).from(aiReports).innerJoin(aiJobs, eq(aiJobs.id, aiReports.aiJobId)).where(and(eq(aiReports.id, reportId), eq(aiJobs.organizationId, actor.organizationId), eq(aiJobs.requestedBy, actor.membershipId))).limit(1);
    if (!record || !canReadAiJob(actor, record.job)) return null;
    const sources = await this.db.select().from(aiReportSources).where(eq(aiReportSources.aiReportId, reportId));
    const currentVersions = new Map<string, string>();
    const sourceProjects = new Map<string, string>();
    for (let offset = 0; offset < sources.length; offset += 500) {
      const chunk = sources.slice(offset, offset + 500);
      const ids = (type: string) => chunk.filter((s) => s.entityType === type).map((s) => s.entityId);
      const workIds = ids("work_session"); const projectIds = ids("project"); const nodeIds = ids("project_node");
      const payrollIds = ids("payroll_item"), periodIds = ids("pay_period");
      const [work, project, nodes, wages, periods] = await Promise.all([
        workIds.length ? this.db.select({ id: workSessions.id, version: workSessions.version }).from(workSessions).where(and(eq(workSessions.organizationId, actor.organizationId), inArray(workSessions.id, workIds), isNull(workSessions.deletedAt))) : [],
        projectIds.length ? this.db.select({ id: projects.id, version: projects.version }).from(projects).where(and(eq(projects.organizationId, actor.organizationId), inArray(projects.id, projectIds), isNull(projects.deletedAt))) : [],
        nodeIds.length ? this.db.select({ id: projectNodes.id, version: projectNodes.version, projectId: projectNodes.projectId }).from(projectNodes).innerJoin(projects, eq(projects.id, projectNodes.projectId)).where(and(eq(projects.organizationId, actor.organizationId), inArray(projectNodes.id, nodeIds), isNull(projectNodes.deletedAt), isNull(projects.deletedAt))) : [],
        payrollIds.length ? this.db.select({ id: payrollItems.id, status: payrollRuns.status, inputHash: payrollRuns.inputHash }).from(payrollItems).innerJoin(payrollRuns, eq(payrollRuns.id, payrollItems.payrollRunId)).innerJoin(payPeriods, eq(payPeriods.id, payrollRuns.payPeriodId)).where(and(eq(payPeriods.organizationId, actor.organizationId), eq(payrollItems.membershipId, actor.membershipId), inArray(payrollItems.id, payrollIds))) : [],
        periodIds.length ? this.db.select({ id: payPeriods.id, status: payPeriods.status, updatedAt: payPeriods.updatedAt }).from(payPeriods).where(and(eq(payPeriods.organizationId, actor.organizationId), inArray(payPeriods.id, periodIds))) : [],
      ]);
      for (const wage of wages) currentVersions.set(wage.id, `${wage.status}:${wage.inputHash}`);
      for (const period of periods) currentVersions.set(period.id, `${period.status}:${period.updatedAt.toISOString()}`);
      for (const row of [...work, ...project, ...nodes]) currentVersions.set(row.id, String(row.version));
      for (const node of nodes) sourceProjects.set(node.id, node.projectId);
    }
    const scope = record.job.scope as { scope?: string; from?: string; to?: string };
    let rangeChanged = false;
    // New records can change a range total without touching any cited version.
    if (scope.from && scope.to && (record.job.sourceSummary as { sourceManifest?: unknown }).sourceManifest) {
      const access = await this.analytics.buildAccessCondition(scope.scope === "self" ? { ...actor, grants: actor.grants.filter((g) => g.scopeKind === "self") } : actor);
      const current = await this.db.select({ id: workSessions.id }).from(workSessions).where(and(access, eq(workSessions.recordKind, "fact"), isNull(workSessions.deletedAt), gt(workSessions.endAt, new Date(scope.from)), lt(workSessions.startAt, new Date(scope.to))));
      const savedIds = new Set(sources.filter((s) => s.entityType === "work_session").map((s) => s.entityId));
      rangeChanged = current.length !== savedIds.size || current.some((r) => !savedIds.has(r.id));
    }
    const annotated = sources.map((s) => ({ ...s, projectId: sourceProjects.get(s.entityId) ?? null, stale: ["work_session", "project", "project_node", "payroll_item", "pay_period"].includes(s.entityType) && (!currentVersions.has(s.entityId) || Boolean(s.entityVersion && currentVersions.get(s.entityId) !== s.entityVersion)) }));
    return { ...record, sources: annotated, stale: rangeChanged || annotated.some((s) => s.stale), rangeChanged, inputTruncated: (record.job.sourceSummary as { inputTruncated?: boolean }).inputTruncated === true };
  }

  async cancel(actor: { organizationId: string; membershipId: string }, jobId: string) {
    const [job] = await this.db.select().from(aiJobs).where(and(eq(aiJobs.id, jobId), eq(aiJobs.organizationId, actor.organizationId), eq(aiJobs.requestedBy, actor.membershipId))).limit(1);
    if (!job) return null;
    if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
      throw new AiJobConflictError("只有排队中或生成中的任务可以取消。");
    }
    const [updated] = await this.db.update(aiJobs).set({ status: "cancelled", cancelledAt: new Date(), completedAt: new Date(), errorSummary: null }).where(and(eq(aiJobs.id, job.id), eq(aiJobs.status, job.status))).returning();
    if (!updated) throw new AiJobConflictError("任务状态已经变化，请刷新后重试。");
    await this.db.insert(outboxEvents).values({ organizationId: actor.organizationId, eventType: "ai.job.cancelled", entityType: "ai_job", entityId: job.id, entityVersion: job.attempt + 1, payload: { jobId: job.id } });
    return updated;
  }

  async retry(actor: AnalyticsActor, jobId: string) {
    const [job] = await this.db.select().from(aiJobs).where(and(eq(aiJobs.id, jobId), eq(aiJobs.organizationId, actor.organizationId), eq(aiJobs.requestedBy, actor.membershipId))).limit(1);
    if (!job) return null;
    if (job.status !== "failed" && job.status !== "cancelled") {
      throw new AiJobConflictError("只有失败或已取消的任务可以重试。");
    }
    if (!canReadAiJob(actor, job)) {
      throw new AiJobConflictError("当前权限已变化，请按现有权限重新发起分析。");
    }
    if (!await this.configuration.resolveEffective(actor.organizationId)) throw new AiUnavailableError();
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${actor.organizationId}))`);
      await this.configuration.assertQuota(actor.organizationId, tx);
      // Keep the original request date for quota accounting; each manual retry
      // has a separate durable audit entry and consumes one additional request.
      const [updated] = await tx.update(aiJobs).set({ status: "queued", attempt: 0, startedAt: null, completedAt: null, cancelledAt: null, errorSummary: null }).where(and(eq(aiJobs.id, job.id), eq(aiJobs.status, job.status))).returning();
      if (!updated) throw new AiJobConflictError("任务状态已经变化，请刷新后重试。");
      await tx.insert(auditLogs).values({ organizationId: actor.organizationId, actorMembershipId: actor.membershipId, action: "ai.job.manual_retry", entityType: "ai_job", entityId: job.id });
      await tx.insert(outboxEvents).values({ organizationId: actor.organizationId, eventType: "ai.job.queued", entityType: "ai_job", entityId: job.id, entityVersion: job.attempt + 1, payload: { jobId: job.id, retry: true } });
      return updated;
    });
  }

  /**
   * The AI receives already-authorized aggregates only. Hard limits protect
   * both provider cost and report latency without altering the fact store.
   */
  private limitSourceSummary<T extends Record<string, unknown>>(summary: T): T {
    const cap = <V>(value: V, maximum: number): V =>
      Array.isArray(value) && value.length > maximum
        ? (value.slice(0, maximum) as V)
        : value;
    const capPayroll = (
      value: unknown,
      maximumItems: number,
      maximumComponents: number,
      maximumDailyRows: number,
    ) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const payroll = value as Record<string, unknown>;
      const items = Array.isArray(payroll.items)
        ? payroll.items.slice(0, maximumItems).map((item) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return item;
            const record = item as Record<string, unknown>;
            return {
              ...record,
              components: cap(record.components, maximumComponents),
              dailyBreakdown: cap(record.dailyBreakdown, maximumDailyRows),
              componentsTruncated:
                record.componentsTruncated === true ||
                (Array.isArray(record.components) &&
                  record.components.length > maximumComponents),
              dailyBreakdownTruncated:
                record.dailyBreakdownTruncated === true ||
                (Array.isArray(record.dailyBreakdown) &&
                  record.dailyBreakdown.length > maximumDailyRows),
            };
          })
        : payroll.items;
      return {
        ...payroll,
        items,
        itemsTruncated:
          payroll.itemsTruncated === true ||
          (Array.isArray(payroll.items) && payroll.items.length > maximumItems),
      };
    };
    let bounded = {
      ...summary,
      byDay: cap(summary.byDay, 366),
      byProject: cap(summary.byProject, 200),
      byMember: cap(summary.byMember, 200),
      members: cap(summary.members, 200),
      projects: cap(summary.projects, 200),
      recentRecords: cap(summary.recentRecords, 60),
      payroll: capPayroll(summary.payroll, 12, 32, 93),
      conversationHistory: cap(summary.conversationHistory, 10),
      sources: cap(summary.sources, 200),
    } as T;
    if (JSON.stringify(bounded).length <= 48_000) return bounded;
    bounded = {
      ...summary,
      byDay: cap(summary.byDay, 90),
      byProject: cap(summary.byProject, 80),
      byMember: cap(summary.byMember, 80),
      members: cap(summary.members, 80),
      projects: cap(summary.projects, 80),
      recentRecords: cap(summary.recentRecords, 24),
      payroll: capPayroll(summary.payroll, 6, 20, 45),
      conversationHistory: cap(summary.conversationHistory, 6),
      sources: cap(summary.sources, 80),
      inputTruncated: true,
    } as T;
    if (JSON.stringify(bounded).length <= 48_000) return bounded;
    const compactProjects = Array.isArray(summary.projects)
      ? summary.projects.slice(0, 24).map((project) => {
          if (!project || typeof project !== "object") return project;
          const value = project as Record<string, unknown>;
          return {
            ...value,
            nodes: Array.isArray(value.nodes) ? value.nodes.slice(0, 12) : [],
            nodesTruncated: true,
          };
        })
      : summary.projects;
    return {
      ...summary,
      byDay: cap(summary.byDay, 31),
      byProject: cap(summary.byProject, 24),
      byMember: cap(summary.byMember, 50),
      members: cap(summary.members, 50),
      projects: compactProjects,
      recentRecords: cap(summary.recentRecords, 10),
      payroll: capPayroll(summary.payroll, 3, 8, 31),
      conversationHistory: cap(summary.conversationHistory, 4),
      sources: cap(summary.sources, 48),
      inputTruncated: true,
    } as T;
  }
}
