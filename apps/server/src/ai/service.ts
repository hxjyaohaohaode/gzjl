import { plan } from "../review/planning.js";
import { evidenceFor, policyFor } from "../review/lifecycle.js";
import { createHash } from "node:crypto";
import { acknowledgement, recordAcknowledgement } from "./acknowledgement.js";
import { chatHistory, selectChatFacts } from "./chat-context.js";
import { roundMoney, chatMode, chatProvider, chatWindow, type AiEffort } from "@workbench/shared";

import { and, desc, eq, getTableColumns, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import {
  aiConversations,reviewCases,reimbursementRequests,assistantMeetings,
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
import { currentAssignments } from "../memory/assignments.js";
import { memoryQuestion } from "../memory/work-history.js";
import { chatBackground } from "../memory/context.js";
import { readHistory } from "../memory/repository.js";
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

  async history(actor: AnalyticsActor, scope: "self" | "team", zone: string, text = "", through = new Date()) {
    if (scope === "team") {
      if (!isAuthorized(actor.grants,"ai.team_analysis",{scopeKind:"organization"})) {
        throw new AiJobConflictError("当前账号没有团队分析权限。");
      }
      return readHistory(this.db, {kind:"team", organizationId:actor.organizationId,
        actor, access:await this.analytics.buildAccessCondition(actor), through, zone, focus:{text}});
    }
    return readHistory(this.db, {kind:"self", organizationId:actor.organizationId,
      member:actor.membershipId, through, zone, focus:{text}});
  }

  async workingMemory(actor: AnalyticsActor, scope: "self" | "team", zone:string, text:string) {
    const history=await this.history(actor,scope,zone,text);
    const assignments=await currentAssignments(this.db,actor,scope);
    return {...history,assignments};
  }

  async requestReport(actor: AnalyticsActor, input: AiReportRequest) {
    const { taskType, scope, from, to } = input;
    const question = input.question?.trim();
    const conversationId = input.conversationId?.trim() || "primary";
    // A return-card conversation stays bound to that one item, including
    // when reopened from history. The id alone grants no read access.
    const helpId = taskType === "assistant_chat" && scope === "self"
      ? /^help_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(conversationId)?.[1]
      : undefined;
    const canViewOwnPayroll =
      scope === "self" &&
      isAuthorized(actor.grants, "payroll.view_own", {
        scopeKind: "self",
        scopeId: actor.membershipId,
      });
    if (taskType === "salary_explanation" && !canViewOwnPayroll) {
      throw new AiPayrollAccessError();
    }
    const chat = taskType === "assistant_chat" && question ? chatMode(question) : undefined;
    const acknowledged = chat && question ? acknowledgement(question) : null;
    if (acknowledged && question) {
      if (scope==="team" && !isAuthorized(actor.grants,"ai.team_analysis",{scopeKind:"organization"}))
        throw new AiJobConflictError("当前账号没有团队分析权限。");
      return recordAcknowledgement(this.db,actor,scope,conversationId,question,acknowledged);
    }
    const configured = await this.configuration.resolveEffective(actor.organizationId);
    if (!configured) throw new AiUnavailableError();
    const effort = taskType === "assistant_chat" ? input.effort : undefined;
    const provider = taskType === "assistant_chat" ? chatProvider(configured, effort, chat) : configured;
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
      ;
    const includePayroll =
      !helpId && canViewOwnPayroll &&
      (taskType === "salary_explanation" || (taskType === "assistant_chat" && /工资|工资单|薪酬|薪资|时薪|计薪|发薪|收入|奖金|薪水|payroll|salary/i.test(question ?? "")));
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
          helpId ? eq(workSessions.id, helpId) : gt(workSessions.endAt, from),
          helpId ? eq(workSessions.membershipId, actor.membershipId) : lt(workSessions.startAt, to),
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
          assignedNow?: {name:string;role:string;since:Date;lastChange:string|null}[];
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
    if(!helpId&&!includePayroll&&projectContext.size){
      const assignments=await currentAssignments(this.db,actor,scope,[...projectContext.keys()]);
      const nodes=new Map([...projectContext.values()].flatMap(p=>p.nodes.map(n=>[n.id,n] as const)));
      for(const item of assignments){
        const node=nodes.get(item.nodeId);
        if(node)(node.assignedNow??=[]).push({name:item.name,role:item.responsible?"负责":"协作",
          since:item.assignedAt,lastChange:item.lastChange});
      }
      for(const project of projectContext.values()){
        project.nodes.sort((a,b)=>Number(!!b.assignedNow)-Number(!!a.assignedNow));
      }
    }
    const focusId=helpId ?? input.pageContext?.entityId;
    const focus=scope==="self"&&focusId?(await this.db.select().from(reviewCases).where(and(eq(reviewCases.organizationId,actor.organizationId),
      eq(reviewCases.membershipId,actor.membershipId),eq(reviewCases.entityId,focusId))).orderBy(desc(reviewCases.version)).limit(1))[0]:undefined;
    const requestedPageContext = helpId ? {area:focus?.kind==="reimbursement"?"payroll" as const:"work" as const,entityId:helpId} : input.pageContext;
    const expenseFocus=focus?.kind==="reimbursement"?(await this.db.select({title:reimbursementRequests.title,version:reimbursementRequests.version,status:reimbursementRequests.status})
      .from(reimbursementRequests).where(and(eq(reimbursementRequests.id,focus.entityId),eq(reimbursementRequests.membershipId,actor.membershipId))))[0]:undefined;
    const {policy}=await policyFor(this.db,actor.organizationId);
    // Context is a ceiling, never a goal. Byte bounds deliberately overestimate
    // token usage. Each turn leaves space for its own output and system prompt.
    const windowTokens=chatWindow(provider.model,policy.contextTokens);
    const maxBytes=Math.max(2048,windowTokens-Math.min(windowTokens/2,provider.maxOutputTokens)-4800);
    const visible=recentRecords.find(r=>r.id===focusId&&r.memberId===actor.membershipId);
    if(helpId && (!focus || (!visible && !expenseFocus))) throw new AiJobConflictError("无法核验原单，请回到本人记录确认权限与当前版本。");
    if(visible)recentRecords.splice(0,0,...recentRecords.splice(recentRecords.indexOf(visible),1));
    const pageContext = requestedPageContext
      ? {
          area: requestedPageContext.area,
          label: aiPageLabels[requestedPageContext.area],
          ...(focus&&(visible||expenseFocus)?{entityId:focus.entityId,review:{state:focus.state,version:focus.version,reason:focus.reason,deadline:focus.deadline,expense:expenseFocus}}:{}),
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
            .select({ job: {scope:aiJobs.scope,sourceSummary:sql<{payroll:boolean}>`jsonb_build_object('payroll',coalesce(${aiJobs.sourceSummary}->'payroll' is not null,false))`},
              summary:sql<string>`left(${aiReports.summary}, 4200)` })
            .from(aiJobs)
            .leftJoin(aiReports, eq(aiReports.aiJobId, aiJobs.id))
            .where(
              and(
                eq(aiJobs.organizationId, actor.organizationId),
                eq(aiJobs.requestedBy, actor.membershipId),
                eq(aiJobs.taskType, "assistant_chat"),
                eq(aiJobs.status,"completed"),
                sql`${aiJobs.provider} <> 'local'`,
                sql`coalesce(${aiJobs.scope}->>'conversationId','primary')=${conversationId} and coalesce(${aiJobs.scope}->>'scope','self')=${scope}`,
              ),
            )
            .orderBy(desc(aiJobs.queuedAt))
            .limit(160)
        : [];
    const readableTurns = conversationRows
      .filter((entry) => {
        const jobScope = entry.job.scope as { conversationId?: unknown };
        return (jobScope.conversationId || "primary") === conversationId && canReadAiJob(actor, entry.job) &&
          (!entry.job.sourceSummary.payroll || includePayroll) &&
          ((entry.job.scope as { scope?: string }).scope ?? "self") === scope;
      })
      .map((entry) => ({
        question: String((entry.job.scope as { question?: unknown }).question ?? ""),
        answer: entry.summary ?? null,
      }));
    const conversationHistory=chat ? chatHistory(readableTurns, question!, chat) : [];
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
    // A long run of records from one person must not crowd everyone else
    // out of a bounded model request. Preserve the original order per person.
    if(scope==="team"&&recentRecords.length>1){
      const ordinal=new Map<string,number>();
      const balanced=recentRecords.map(record=>{
        const n=ordinal.get(record.memberId)??0;
        ordinal.set(record.memberId,n+1);
        return {record,n};
      }).sort((a,b)=>a.n-b.n);
      balanced.forEach((v,i)=>{recentRecords[i]=v.record;});
    }
    const localTime = new Intl.DateTimeFormat("zh-CN", { timeZone: facts.range.timezone,
      month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23" });
    const personalChat = taskType==="assistant_chat" && !helpId && scope==="self"
      && isAuthorized(actor.grants,"work.view_own",{scopeKind:"self",scopeId:actor.membershipId});
    const board = personalChat && policy.planning && /计划|安排|日程|会议|开会|空档|下一步|待办|排期|日历|优先/.test(question ?? "")
      ? await plan(this.db, {...actor,timezone:facts.range.timezone,
        displayName:memberRows.find(row=>row.membershipId===actor.membershipId)?.displayName || actor.membershipId},
        {minutes:45,start:9,end:18}) : null;
    const redact = (value:string)=>value.slice(0,300).replace(/(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|[\w.+-]+@[\w.-]+\.\w+|https?:\/\/\S+|\b1\d{10}\b/gi,"[已隐去]");
    const asOf = new Date();
    const localDate = new Intl.DateTimeFormat("en-CA", {timeZone:facts.range.timezone,year:"numeric",month:"2-digit",day:"2-digit"});
    const onToday = (start: Date, end: Date) => localDate.format(start) <= localDate.format(asOf)
      && localDate.format(new Date(+end-1)) >= localDate.format(asOf);
    const calls = board?.meetings.slice().sort((a,b)=>Number(onToday(b.startAt,b.endAt))-Number(onToday(a.startAt,a.endAt))
      || Number(b.endAt>asOf)-Number(a.endAt>asOf) || (a.endAt>asOf ? +a.startAt-+b.startAt : +b.startAt-+a.startAt))
      .slice(0,20).map(m=>({id:m.id,version:m.version,title:redact(m.title),
      today:onToday(m.startAt,m.endAt),phase:m.endAt<=asOf?"past":m.startAt>asOf?"upcoming":"ongoing",
      start:localTime.format(m.startAt),end:localTime.format(m.endAt),conflict:m.conflict,
      assigned:board.actions.filter(a=>a.id===m.id).slice(0,4).map(a=>redact(a.text))})) ?? [];
    const pendingCases = personalChat && /补正|退回|报销|复审|待办|不通过/.test(question??"")
      ? await this.db.select({id:reviewCases.entityId,kind:reviewCases.kind,version:reviewCases.version,
        reason:reviewCases.reason,deadline:reviewCases.deadline,state:reviewCases.state})
        .from(reviewCases).where(and(eq(reviewCases.organizationId,actor.organizationId),
          eq(reviewCases.membershipId,actor.membershipId),inArray(reviewCases.state,["appealed","returned","rejected"])))
        .orderBy(desc(reviewCases.updatedAt)).limit(12) : [];
    const expenseCaseIds=pendingCases.filter(row=>row.kind==="reimbursement").map(row=>row.id);
    const expenseVersions=new Map(expenseCaseIds.length ? (await this.db.select({id:reimbursementRequests.id,version:reimbursementRequests.version})
      .from(reimbursementRequests).where(and(eq(reimbursementRequests.organizationId,actor.organizationId),
        eq(reimbursementRequests.membershipId,actor.membershipId),inArray(reimbursementRequests.id,expenseCaseIds),
        inArray(reimbursementRequests.status,["returned","rejected"])))).map(row=>[row.id,row.version]) : []);
    const openCases=pendingCases.filter(row=>row.kind==="reimbursement" ? expenseVersions.has(row.id) : recentRecords.some(item=>item.id===row.id));
    const sourceManifest = [
      ...calls.map(m=>({entityType:"assistant_meeting",entityId:m.id,entityVersion:String(m.version),label:"本人会议 · "+m.title})),
      ...openCases.filter(r=>r.kind==="reimbursement").map(r=>({entityType:"reimbursement",entityId:r.id,entityVersion:String(expenseVersions.get(r.id)),label:"本人报销 · 复核记录"})),
      ...(expenseFocus&&focus?[{entityType:"reimbursement",entityId:focus.entityId,entityVersion:String(expenseFocus.version),label:"本人报销申请"}]:[]),
      ...recentRecords.map((r) => ({ entityType: "work_session", entityId: r.id, entityVersion: String(r.version), label: `${r.displayName} · ${localTime.format(r.startAt)}` })),
      ...[...projectContext.values()].flatMap((p) => [{ entityType: "project", entityId: p.id, entityVersion: String(p.version), label: p.name }, ...p.nodes.map((n) => ({ entityType: "project_node", entityId: n.id, entityVersion: String(n.version), label: `${p.name} · ${n.title}` }))]),
      ...payrollSources,
    ];
    const wantsHours = /工时|工作量|工作时间|时长|休息|频率|作息|异常|节奏|重叠|跨天|午夜|熬夜|多久/.test(question??"");
    const calendarOnly = !!board && !wantsHours && !includePayroll && !/记录|工作内容|进展|完成|历史|参考|已有|总结|分析/.test(question??"");
    const completeBundle = {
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
      ...(board ? {calendar:{zone:facts.range.timezone,at:localTime.format(asOf),meetings:calls,meetingCount:board.meetings.length,
        options:board.options.map(slot=>({start:localTime.format(slot.startAt),end:localTime.format(slot.endAt)})),
        tasks:board.tasks.filter(t=>t.member===actor.membershipId).slice(0,10).map(t=>({id:t.id,project:redact(t.project),title:redact(t.title),
          waiting:t.waiting,status:t.status,due:t.due?localTime.format(t.due):null,progress:t.progress}))}}:{}),
      ...(openCases.length ? {corrections:openCases.map(c=>({...c,reason:redact(c.reason??""),
        deadline:c.deadline?localTime.format(c.deadline):null}))}:{}),
      ...(!board || wantsHours ? {workload:facts.workload} : {}),
      ...(!board || wantsHours || includePayroll ? {
      totals: facts.totals,
      byDay: facts.byDay,
      byProject: facts.byProject,
      byMember: scope === "team" ? facts.byMember : [],
      byWorkType: facts.byWorkType,
      byApproval: facts.byApproval,
      byHour: facts.byHour,
      funnel: facts.funnel,
      } : {}),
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
          (scope==="self" && member.membershipId === actor.membershipId ? facts.totals.totalSeconds : 0),
      })),
      projects: [...projectContext.values()].map((project) => ({
        ...project,
        nodes: chat ? project.nodes : project.nodes.slice(0, 40),
        nodesTruncated: !chat && project.nodes.length > 40,
      })),
      // Keep the complete narrative whenever it fits. The budget packer
      // trims only when necessary and reports any omitted material.
      recentRecords: calendarOnly ? [] : recentRecords,
      sources: calendarOnly ? sourceManifest.filter(s=>s.entityType!=="work_session" || openCases.some(c=>c.id===s.entityId))
        : taskType === "salary_explanation" ? [...payrollSources, ...sourceManifest.filter((s) => !s.entityType.startsWith("payroll") && s.entityType !== "pay_period")] : sourceManifest,
    };
    const lookup = memoryQuestion(question ?? "", conversationHistory);
    const bundle = chat && !helpId ? selectChatFacts(completeBundle, {
      question:lookup, mode:chat, focus:focusId, payroll:includePayroll, hours:wantsHours, team:scope==="team",zone:facts.range.timezone,
    }) : completeBundle;
    const focused = async () => {
      if(!helpId || !focus) return null;
      const own = (await evidenceFor(this.db, actor.organizationId,focus.kind,helpId))
        .filter(a=>a.uploadedBy===actor.membershipId && a.status==="available");
      // Self-service help uses only the caller's own submitted text. External
      // links and private documents require the separate review authorization.
      const excerpts = own.filter(a=>a.kind==="text"&&a.textContent?.trim()).slice(0,4)
        .map(a=>({version:a.version,excerpt:a.textContent!.slice(0,600)
          .replace(/(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|[\w.+-]+@[\w.-]+\.\w+|https?:\/\/\S+|\b1\d{10}\b/gi,"[已隐去]")}));
      const sources=sourceManifest.filter(r=>r.entityId===helpId);
      const records=bundle.recentRecords.filter(r=>r.id===helpId);
      const source={ taskType,scope,question,conversationId,pageContext,
        conversationHistory:conversationHistory.slice(-2).map(row=>({question:row.question.slice(0,400)})),
        focusOnly:true, timezone:facts.range.timezone,
        localDeadline:focus.deadline?localTime.format(focus.deadline):null,
        recentRecords:records.map(r=>({...r,localStart:localTime.format(r.startAt),localEnd:r.endAt?localTime.format(r.endAt):null})),
        reviewEvidence: (({evidenceLog,gaps,changes})=>({evidenceLog,gaps,
          fieldsChanged:changes?.map(change=>change.field)}))(focus.facts as {evidenceLog?:unknown;gaps?:unknown;changes?:{field:string}[]}),
        ownText:excerpts,otherMaterialsNotRead:own.length-excerpts.length,
        sources,coverage:{computed:1,details:1,attachmentsRead:excerpts.length},
      };
      return {...this.limitSourceSummary(source,maxBytes),sourceManifest:sources};
    };
    // Historical anchors are a separate, bounded context. They never replace
    // current totals, alter the report date range or escape an item-only chat.
    const historyBudget = Math.min(chat==="extended"?96000:chat==="analysis"?24000:chat==="brief"?4000:10000, Math.floor(maxBytes * .26));
    const useHistory = !helpId && !includePayroll && !calendarOnly && taskType!=="salary_explanation"
      && historyBudget>=1100 && (scope==="self" || isAuthorized(actor.grants,"ai.team_analysis",{scopeKind:"organization"}));
    const background = useHistory ? chatBackground(await this.history(actor,scope,facts.range.timezone,
      lookup,new Date(Math.min(+to,+asOf))),historyBudget,lookup) : null;
    const rangeIds=new Set(sourceManifest.map(s=>s.entityId));
    const historical=background?.sources.filter(s=>!rangeIds.has(s.entityId))??[];
    const pack = () => {
      if(background){
        const extra=Buffer.byteLength(JSON.stringify([background.context,background.sources]))+96;
        try {
          const trimmed=this.limitSourceSummary(bundle,maxBytes-extra);
          const kept=new Set(trimmed.sources.map(s=>s.entityId));
          return {...trimmed,workHistory:background.context,sources:[
            ...trimmed.sources,...background.sources.filter(s=>!kept.has(s.entityId))]};
        } catch(error) {
          if(!(error instanceof AiJobConflictError))throw error;
        }
      }
      return this.limitSourceSummary(bundle,maxBytes);
    };
    const bounded = helpId ? null : pack();
    const withHistory = !!bounded && "workHistory" in bounded;
    const template = withHistory ? "structured-work-intelligence-v7-history" : "structured-work-intelligence-v6-provenance";
    const sourceSummary = bounded ? { ...bounded, sourceManifest:withHistory?[...sourceManifest,...historical]:sourceManifest,
      coverage:{computed:completeBundle.recentRecords.length,details:bounded.recentRecords.length,attachmentsRead:0},
      ...(chat&&completeBundle.recentRecords.length>bundle.recentRecords.length?{selectedDetails:true}:{}),
      ...(bundle.recentRecords.length>bounded.recentRecords.length ? {inputTruncated:true} : {}) } : await focused();
    if (!sourceSummary) throw new AiJobConflictError("无法定位所选单据。");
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
          template, replyVersion: 5, chat,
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
      const [job] = await tx.insert(aiJobs).values({ organizationId: actor.organizationId, requestedBy: actor.membershipId, scope: { scope, from, to, ...(chat?{chatMode:chat,windowTokens,historyPool:readableTurns.length}:{}), ...(withHistory ? {historyOnlyIds:historical.map(v=>v.entityId)} : {}), ...(effort ? { effort } : {}), permissionSnapshot: aiPermissionSnapshot(actor, scope), ...(question ? { question, conversationId, ...(pageContext ? { pageContext } : {}) } : {}) }, taskType, provider: provider.generationOptions.protocol, model: provider.model, promptTemplateVersion: template, inputHash, sourceSummary, maxAttempts: provider.maxAttempts, maxOutputTokens: provider.maxOutputTokens }).returning();
      if (!job) throw new Error("Failed to create AI job");
      if(taskType==="assistant_chat"&&question)await tx.insert(aiConversations).values({organizationId:actor.organizationId,membershipId:actor.membershipId,
        scope,key:conversationId,title:question.slice(0,64)}).onConflictDoUpdate({target:[aiConversations.organizationId,aiConversations.membershipId,aiConversations.scope,aiConversations.key],
        set:{updatedAt:new Date(),archivedAt:null}});
      await tx.insert(outboxEvents).values({ organizationId: actor.organizationId, eventType: "ai.job.queued", entityType: "ai_job", entityId: job.id, entityVersion: 1, payload: { jobId: job.id } });
      return job;
    });
  }

  async preview(actor: AnalyticsActor, jobId: string) {
    const [job] = await this.db.select({
      scope: aiJobs.scope, status: aiJobs.status, attempt: aiJobs.attempt, text: aiJobs.preview,
      sourceSummary: sql<{payroll:boolean}>`jsonb_build_object('payroll', coalesce(${aiJobs.sourceSummary}->'payroll' is not null,false))`,
    }).from(aiJobs).where(and(eq(aiJobs.id,jobId),eq(aiJobs.taskType,"assistant_chat"),
      eq(aiJobs.organizationId,actor.organizationId),eq(aiJobs.requestedBy,actor.membershipId)));
    if (!job || !canReadAiJob(actor,job)) return null;
    return { status: job.status, attempt: job.attempt, text: job.status === "running" ? job.text : null };
  }

  async list(actor: AnalyticsActor,conversation?:string,scope?:string,offset=0) {
    // A conversation list needs counts, never all earlier prompts, full
    // payroll data or each turn’s embedded copy of the preceding turns.
    const lightweight = sql<Record<string,unknown>>`jsonb_build_object(
      'payroll',coalesce(${aiJobs.sourceSummary}->'payroll' is not null,false),
      'inputTruncated',${aiJobs.sourceSummary}->'inputTruncated',
      'coverage',${aiJobs.sourceSummary}->'coverage',
      'historyCount',case when jsonb_typeof(${aiJobs.sourceSummary}->'conversationHistory')='array'
        then jsonb_array_length(${aiJobs.sourceSummary}->'conversationHistory') end,
      'sourceCount',case when jsonb_typeof(${aiJobs.sourceSummary}->'sources')='array'
        then jsonb_array_length(${aiJobs.sourceSummary}->'sources') end)`;
    const items = await this.db.select({job:{...getTableColumns(aiJobs),sourceSummary:lightweight},report:aiReports}).from(aiJobs).leftJoin(aiReports, eq(aiReports.aiJobId, aiJobs.id)).where(and(eq(aiJobs.organizationId, actor.organizationId), eq(aiJobs.requestedBy, actor.membershipId),
        conversation?sql`coalesce(${aiJobs.scope}->>'conversationId','primary')=${conversation} and ${aiJobs.taskType}='assistant_chat' and coalesce(${aiJobs.scope}->>'scope','self')=${scope??"self"}`:undefined)).orderBy(desc(aiJobs.queuedAt),desc(aiJobs.id)).limit(100).offset(offset);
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
    if (scope.from && scope.to && !(record.job.sourceSummary as { focusOnly?: boolean }).focusOnly && (record.job.sourceSummary as { sourceManifest?: unknown }).sourceManifest) {
      const access = await this.analytics.buildAccessCondition(scope.scope === "self" ? { ...actor, grants: actor.grants.filter((g) => g.scopeKind === "self") } : actor);
      const current = await this.db.select({ id: workSessions.id }).from(workSessions).where(and(access, eq(workSessions.recordKind, "fact"), isNull(workSessions.deletedAt), gt(workSessions.endAt, new Date(scope.from)), lt(workSessions.startAt, new Date(scope.to))));
      const outside = new Set((record.job.scope as {historyOnlyIds?:string[]}).historyOnlyIds ?? []);
      const savedIds = new Set(sources.filter((s) => s.entityType === "work_session" && !outside.has(s.entityId)).map((s) => s.entityId));
      rangeChanged = current.length !== savedIds.size || current.some((r) => !savedIds.has(r.id));
    }
    const meetingIds=sources.filter(s=>s.entityType==="assistant_meeting").map(s=>s.entityId);
    if (meetingIds.length) {
      const meetings=await this.db.select({id:assistantMeetings.id,version:assistantMeetings.version}).from(assistantMeetings)
        .where(and(eq(assistantMeetings.organizationId,actor.organizationId),eq(assistantMeetings.membershipId,actor.membershipId),
        isNull(assistantMeetings.cancelledAt),inArray(assistantMeetings.id,meetingIds)));
      for (const item of meetings)currentVersions.set(item.id,String(item.version));
    }
    const expenseIds=sources.filter(s=>s.entityType==="reimbursement").map(s=>s.entityId);
    if(expenseIds.length){
      const current=await this.db.select({id:reimbursementRequests.id,version:reimbursementRequests.version}).from(reimbursementRequests)
        .where(and(eq(reimbursementRequests.membershipId,actor.membershipId),eq(reimbursementRequests.organizationId,actor.organizationId),
          inArray(reimbursementRequests.id,expenseIds)));
      for(const item of current)currentVersions.set(item.id,String(item.version));
    }
    const annotated = sources.map((s) => ({ ...s, projectId: sourceProjects.get(s.entityId) ?? null, stale: ["work_session", "project", "project_node", "payroll_item", "pay_period","reimbursement","assistant_meeting"].includes(s.entityType) && (!currentVersions.has(s.entityId) || Boolean(s.entityVersion && currentVersions.get(s.entityId) !== s.entityVersion)) }));
    return { ...record, sources: annotated, stale: rangeChanged || annotated.some((s) => s.stale), rangeChanged, inputTruncated: (record.job.sourceSummary as { inputTruncated?: boolean }).inputTruncated === true };
  }

  async cancel(actor: { organizationId: string; membershipId: string }, jobId: string) {
    const [job] = await this.db.select().from(aiJobs).where(and(eq(aiJobs.id, jobId), eq(aiJobs.organizationId, actor.organizationId), eq(aiJobs.requestedBy, actor.membershipId))).limit(1);
    if (!job) return null;
    if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
      throw new AiJobConflictError("只有排队中或生成中的任务可以取消。");
    }
    const [updated] = await this.db.update(aiJobs).set({ preview: null, status: "cancelled", cancelledAt: new Date(), completedAt: new Date(), errorSummary: null }).where(and(eq(aiJobs.id, job.id), eq(aiJobs.status, job.status))).returning();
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
      const [updated] = await tx.update(aiJobs).set({ preview: null, status: "queued", attempt: 0, startedAt: null, completedAt: null, cancelledAt: null, errorSummary: null }).where(and(eq(aiJobs.id, job.id), eq(aiJobs.status, job.status))).returning();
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
  private limitSourceSummary<T extends Record<string,unknown>>(summary:T,budget:number):T{
    const data:Record<string,unknown>={...summary};
    const size=()=>Buffer.byteLength(JSON.stringify(data));
    if(size()<=budget)return summary;
    data.inputTruncated=true;
    // Pack work text together with the corresponding identifiers. Keep the
    // full source manifest only in storage to support access checks and drift.
    const recordSet=data.recentRecords as {id:string}[]|undefined;
    const allSources=data.sources as {entityId:string;entityType:string}[]|undefined;
    if(recordSet&&allSources&&recordSet.length){
      const workIds=new Set(recordSet.map(r=>r.id));
      const workSources=new Map(allSources.filter(s=>workIds.has(s.entityId)).map(s=>[s.entityId,s]));
      const others=allSources.filter(s=>!workIds.has(s.entityId));
      let lo=0,hi=recordSet.length;
      while(lo<hi){
        const n=Math.ceil((lo+hi)/2);
        const chunk=recordSet.slice(0,n);
        if(Buffer.byteLength(JSON.stringify([chunk,chunk.map(r=>workSources.get(r.id))]))<=budget*.52)lo=n;else hi=n-1;
      }
      const selected=recordSet.slice(0,Math.max(1,lo));
      data.recentRecords=selected;
      const kept=selected.map(r=>workSources.get(r.id)).filter(Boolean);
      const financial=data.taskType==="salary_explanation";
      const top=others.filter(s=>s.entityType==="reimbursement"||financial);
      const extra=others.filter(s=>s.entityType!=="reimbursement"&&!financial).slice(0,Math.max(1,Math.floor(budget/1700)));
      data.sources=[...top,...kept,...extra];
    }
    const keys=["byHour","byWorkType","byProject","byDay","members","projects","byMember","conversationHistory","recentRecords","sources"];
    // Keep exact totals and the complete daily scan ahead of illustrative detail.
    for(const key of keys){
      if(size()<=budget)break;
      const v=data[key];if(!Array.isArray(v))continue;
      const min=key==="recentRecords"||key==="sources"?1:0;
      let lo=min,hi=v.length;
      const keep=(n:number)=>key==="conversationHistory" ? v.slice(v.length-n) : v.slice(0,n);
      while(lo<hi){const n=Math.ceil((lo+hi)/2);data[key]=keep(n);if(size()<=budget)lo=n;else hi=n-1;}
      data[key]=keep(lo);
    }
    if(size()>budget&&data.payroll){
      const original=data.payroll as {items:unknown[]};
      for(let n=original.items.length;n>=0&&size()>budget;n--)data.payroll={...original,items:original.items.slice(0,n),itemsTruncated:true};
    }
    // If even one unusually long record cannot fit, shorten its narrative
    // to the remaining byte budget. Dates, amounts and the source stay intact.
    if (size()>budget && Array.isArray(data.recentRecords) && data.recentRecords.length===1) {
      const record=data.recentRecords[0] as Record<string,unknown>;
      const fields=["content","result","blockers","nextStep"];
      const originals=fields.map(key=>Array.from(String(record[key]??"")));
      const excerpt=(length:number)=>[{...record,...Object.fromEntries(fields.map((key,i)=>
        [key,originals[i]!.slice(0,length).join("")]))}];
      let low=12, high=Math.max(low,...originals.map(v=>v.length));
      while (low<high) {
        const n=Math.ceil((low+high)/2);
        data.recentRecords=excerpt(n);
        if (size()<=budget) low=n; else high=n-1;
      }
      data.recentRecords=excerpt(low);
    }
    if(size()>budget)throw new AiJobConflictError("当前模型预算无法完整容纳核算结果，请缩小范围或提高上下文预算。");
    return data as T;
  }
}
