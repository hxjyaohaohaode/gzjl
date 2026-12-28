import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { aiGenerationOptionsSchema } from "@workbench/shared";
import type { Database } from "@workbench/db";
import {
  compensationPlans,
  compensationPlanVersions,
  organizations,
  orgMemberships,
  payrollItemComponents,
  payrollItems,
  payrollRuns,
  payPeriods,
  projectMembers,
  projects,
  users,
  aiJobs,
  aiReports,
  aiReportSources,
  reviewCases, attachments, attachmentLinks,
  workSessions,
  auditLogs,
  organizationAiSettings,
} from "@workbench/db/schema";

import { AnalyticsService, type AnalyticsActor } from "../analytics/service.js";
import { PayrollService } from "../payroll/service.js";
import { SearchService } from "../search/service.js";
import { AiConfigurationService, AiQuotaExceededError } from "./configuration.js";
import type { ServerConfig } from "../config.js";
import { AiPayrollAccessError, AiService } from "./service.js";

const clients: PGlite[] = [];

it("charges manual AI retries to quota and refuses to replay team snapshots after permission removal", async () => {
  const db = await createTestDatabase();
  const seeded = await seedPayroll(db);
  const actor: AnalyticsActor = { organizationId: seeded.organization.id, membershipId: seeded.membership.id, grants: [] };
  await db.insert(organizationAiSettings).values({ organizationId: actor.organizationId, enabled: false, baseUrl: "https://provider.example/v1", model: "safe-model", dailyRequestLimit: 2, monthlyRequestLimit: 2 });
  const quota = new AiConfigurationService(db, {} as ServerConfig);
  const configured = Object.assign(configuredAi(), { assertQuota: quota.assertQuota.bind(quota) });
  const service = new AiService(db, new AnalyticsService(db), configured, new PayrollService(db));
  const [job] = await db.insert(aiJobs).values({ organizationId: actor.organizationId, requestedBy: actor.membershipId, scope: { scope: "self" }, taskType: "daily_summary", provider: "openai_compatible", model: "safe-model", promptTemplateVersion: "test", inputHash: crypto.randomUUID(), sourceSummary: {}, status: "failed" }).returning();
  await expect(service.retry(actor, job!.id)).resolves.toMatchObject({ status: "queued", queuedAt: job!.queuedAt });
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, "ai.job.manual_retry"))).toHaveLength(1);
  await db.update(aiJobs).set({ status: "failed" }).where(eq(aiJobs.id, job!.id));
  await expect(service.retry(actor, job!.id)).rejects.toBeInstanceOf(AiQuotaExceededError);
  expect((await db.select().from(aiJobs).where(eq(aiJobs.id, job!.id)))[0]?.status).toBe("failed");
  await db.update(aiJobs).set({ scope: { scope: "team" } }).where(eq(aiJobs.id, job!.id));
  await expect(service.retry(actor, job!.id)).rejects.toThrow("当前权限已变化");
});

it("removes inaccessible historical reports from list, detail and subsequent conversation context", async () => {
  const db = await createTestDatabase();
  const seeded = await seedPayroll(db);
  const actor: AnalyticsActor = { organizationId: seeded.organization.id, membershipId: seeded.membership.id, grants: [] };
  const service = new AiService(db, new AnalyticsService(db), configuredAi(), new PayrollService(db));
  const [job] = await db.insert(aiJobs).values({ organizationId: actor.organizationId, requestedBy: actor.membershipId, scope: { scope: "team", conversationId: "same-conversation", question: "团队工资细节" }, taskType: "assistant_chat", provider: "openai_compatible", model: "safe-model", promptTemplateVersion: "test", inputHash: crypto.randomUUID(), sourceSummary: {}, status: "completed" }).returning();
  const [report] = await db.insert(aiReports).values({ aiJobId: job!.id, title: "旧权限报告", summary: "仅旧权限可见的团队摘要", structuredOutput: {}, sourceCount: 0 }).returning();
  const authorized: AnalyticsActor = { ...actor, grants: [
    { permission: "ai.team_analysis", scopeKind: "organization", scopeId: null },
    { permission: "analytics.view_team", scopeKind: "organization", scopeId: null },
  ] };
  expect(await service.list(authorized)).toHaveLength(1);
  expect(await service.detail(authorized, report!.id)).not.toBeNull();
  const narrowed: AnalyticsActor = { ...actor, grants: [authorized.grants[0]!, { permission: "analytics.view_team", scopeKind: "project", scopeId: seeded.project.id }] };
  expect(await service.detail(narrowed, report!.id)).toBeNull();
  expect(await service.list(actor)).toEqual([]);
  expect(await service.detail(actor, report!.id)).toBeNull();
  const search = new SearchService(db, new AnalyticsService(db));
  expect((await search.search(authorized, "旧权限", 10)).filter((item) => item.kind === "ai_report")).toHaveLength(1);
  expect((await search.search(actor, "旧权限", 10)).filter((item) => item.kind === "ai_report")).toEqual([]);
  await db.update(aiJobs).set({ scope: { scope: "team", conversationId: "same-conversation", permissionSnapshot: [{ permission: "work.view_full_scope", scopeKind: "organization", scopeId: null }] } }).where(eq(aiJobs.id, job!.id));
  expect(await service.detail(authorized, report!.id)).toBeNull();
  const next = await service.requestReport(actor, { taskType: "assistant_chat", scope: "self", question: "继续解释我自己的工作", conversationId: "same-conversation", from: new Date("2026-09-01"), to: new Date("2026-09-23") });
  expect(next.sourceSummary).toMatchObject({ conversationHistory: [] });
  expect(JSON.stringify(next.sourceSummary)).not.toContain("仅旧权限可见");
  await db.update(aiJobs).set({ scope: { scope: "self" }, sourceSummary: { payroll: { amount: "100" } } }).where(eq(aiJobs.id, job!.id));
  expect(await service.detail(actor, report!.id)).toBeNull();
});

async function createTestDatabase(): Promise<Database> {
  const client = new PGlite();
  clients.push(client);
  const migrationsDir = resolve(
    import.meta.dirname,
    "../../../../packages/db/drizzle",
  );
  const migrations = (await readdir(migrationsDir))
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort();
  for (const file of migrations) {
    const migration = await readFile(resolve(migrationsDir, file), "utf8");
    for (const statement of migration
      .split("--> statement-breakpoint")
      .map((value) => value.trim())
      .filter(Boolean)) {
      await client.exec(statement);
    }
  }
  return drizzle(client) as unknown as Database;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

it("keeps chat effort in job scope, separate from evidence and organization defaults", async () => {
  const db = await createTestDatabase();
  const seeded = await seedPayroll(db);
  const actor: AnalyticsActor = { organizationId: seeded.organization.id, membershipId: seeded.membership.id, grants: [] };
  const service = new AiService(db, new AnalyticsService(db), configuredAi("gpt-5.2"), new PayrollService(db));
  const input = {
    taskType: "assistant_chat", scope: "self", question: "本月工作情况如何？", conversationId: "effort",
    from: new Date("2026-09-01"), to: new Date("2026-09-23"),
  } as const;
  await expect(service.requestReport(actor, { ...input, effort: "max" })).rejects.toThrow("不支持");
  const chosen = await service.requestReport(actor, { ...input, effort: "high" });
  expect(chosen.scope).toMatchObject({ effort: "high" });
  expect(chosen.sourceSummary).not.toHaveProperty("effort");
  const original = await service.requestReport(actor, input);
  expect(original.scope).not.toHaveProperty("effort");
  expect(original.id).not.toBe(chosen.id);
  expect(await db.select().from(aiJobs)).toHaveLength(2);
});

function configuredAi(model = "safe-model"): AiConfigurationService {
  return {
    resolveEffective: async () => ({
      source: "deployment_default",
      baseUrl: "https://provider.example/v1",
      apiKey: "not-persisted-by-ai-job",
      model,
      maxOutputTokens: 1_200,
      maxAttempts: 2,
      configurationVersion: 0,
      generationOptions: aiGenerationOptionsSchema.parse({}),
    }),
    assertQuota: async () => undefined,
  } as unknown as AiConfigurationService;
}

async function seedPayroll(db: Database) {
  const [organization] = await db
    .insert(organizations)
    .values({ name: "工资解释测试组织", timezone: "Asia/Shanghai" })
    .returning();
  const [user] = await db
    .insert(users)
    .values({ displayName: "测试员工" })
    .returning();
  const [membership] = await db
    .insert(orgMemberships)
    .values({
      organizationId: organization!.id,
      userId: user!.id,
      status: "active",
      joinedAt: new Date("2026-01-01T00:00:00.000Z"),
    })
    .returning();
  const [project] = await db
    .insert(projects)
    .values({
      organizationId: organization!.id,
      key: "COPILOT",
      name: "页面 Copilot 项目",
      status: "active",
      createdBy: membership!.id,
    })
    .returning();
  await db.insert(projectMembers).values({
    projectId: project!.id,
    membershipId: membership!.id,
    role: "member",
  });
  const [plan] = await db
    .insert(compensationPlans)
    .values({
      organizationId: organization!.id,
      membershipId: membership!.id,
      name: "本人小时工资",
      type: "hourly",
      currency: "CNY",
      createdBy: membership!.id,
    })
    .returning();
  const [version] = await db
    .insert(compensationPlanVersions)
    .values({
      compensationPlanId: plan!.id,
      version: 1,
      type: "hourly",
      baseAmount: "80.000000",
      baseUnit: "hour",
      effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
      createdBy: membership!.id,
    })
    .returning();
  const [period] = await db
    .insert(payPeriods)
    .values({
      organizationId: organization!.id,
      name: "2026 年 9 月",
      timezone: "Asia/Shanghai",
      startsAt: new Date("2026-09-01T00:00:00.000Z"),
      endsAt: new Date("2026-10-01T00:00:00.000Z"),
      cutoffAt: new Date("2026-10-05T00:00:00.000Z"),
      status: "pending_confirmation",
    })
    .returning();
  const [run] = await db
    .insert(payrollRuns)
    .values({
      payPeriodId: period!.id,
      runNumber: 1,
      status: "ready",
      calculationVersion: "payroll-engine-v2-daily-trace",
      requestedBy: membership!.id,
      inputHash: "salary-explanation-input-hash",
      completedAt: new Date("2026-09-30T12:00:00.000Z"),
    })
    .returning();
  const [item] = await db
    .insert(payrollItems)
    .values({
      payrollRunId: run!.id,
      membershipId: membership!.id,
      compensationPlanVersionId: version!.id,
      currency: "CNY",
      approvedSeconds: 54_000,
      pendingSeconds: 3_600,
      grossAmount: "1200.000000",
      adjustmentAmount: "80.000000",
      finalAmount: "1280.000000",
      estimate: true,
      needsReview: true,
    })
    .returning();
  const [component] = await db
    .insert(payrollItemComponents)
    .values({
      payrollItemId: item!.id,
      type: "base",
      label: "工作日基础计薪",
      sourceEntityType: "compensation_plan_version",
      sourceEntityId: version!.id,
      sourceVersion: "1",
      quantity: "54000.000000",
      unit: "second",
      rate: "80.000000",
      multiplier: "1.000000",
      amount: "1200.000000",
      calculationTrace: {
        date: "2026-09-04",
        estimate: true,
        sourceIds: Array.from({ length: 100 }, (_, index) => `work-${index}`),
        ignoredProviderPayload: "must-not-enter-the-ai-context",
      },
    })
    .returning();
  return { organization: organization!, membership: membership!, project: project!, period: period!, item: item!, component: component! };
}

describe("AI payroll provenance", () => {
  it("copies only the requester's latest payroll facts into a salary explanation job", async () => {
    const db = await createTestDatabase();
    const seeded = await seedPayroll(db);
    const actor: AnalyticsActor = {
      organizationId: seeded.organization.id,
      membershipId: seeded.membership.id,
      grants: [
        {
          permission: "work.view_own",
          scopeKind: "self",
          scopeId: seeded.membership.id,
        },
        {
          permission: "payroll.view_own",
          scopeKind: "self",
          scopeId: seeded.membership.id,
        },
      ],
    };
    const service = new AiService(
      db,
      new AnalyticsService(db),
      configuredAi(),
      new PayrollService(db),
    );

    const job = await service.requestReport(actor, {
      taskType: "salary_explanation",
      scope: "self",
      from: new Date("2026-08-01T00:00:00.000Z"),
      to: new Date("2026-11-01T00:00:00.000Z"),
    });
    const summary = job.sourceSummary as {
      payroll?: {
        privacyScope?: string;
        items?: Array<{
          period: { id: string; name: string };
          item: { id: string; finalAmount: string; estimate: boolean; needsReview: boolean };
          components: Array<{
            id: string;
            amount: string;
            rate: string | null;
            calculationTrace: { sourceIds?: string[]; ignoredProviderPayload?: string };
          }>;
        }>;
      };
      sources?: Array<{ entityType: string; entityId: string; label: string }>;
    };

    expect(job.promptTemplateVersion).toBe("structured-work-intelligence-v6-provenance");
    expect(summary.payroll?.privacyScope).toBe("self_only");
    expect(summary.payroll?.items).toEqual([
      expect.objectContaining({
        period: expect.objectContaining({
          id: seeded.period.id,
          name: "2026 年 9 月",
        }),
        item: expect.objectContaining({
          id: seeded.item.id,
          finalAmount: "1280.00",
          estimate: true,
          needsReview: true,
        }),
        components: [
          expect.objectContaining({
            id: seeded.component.id,
            amount: "1200.00",
            rate: "80.00",
          }),
        ],
      }),
    ]);
    expect(summary.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityType: "payroll_item",
          entityId: seeded.item.id,
        }),
        expect.objectContaining({
          entityType: "payroll_component",
          entityId: seeded.component.id,
        }),
      ]),
    );
    expect(summary.payroll?.items?.[0]?.components[0]?.calculationTrace.sourceIds).toHaveLength(60);
    expect(JSON.stringify(summary)).not.toContain("must-not-enter-the-ai-context");
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(48_000);
    expect(JSON.stringify(summary)).not.toContain("not-persisted-by-ai-job");
  });

  it("rejects salary explanation without an own-payroll grant or in team scope", async () => {
    const db = await createTestDatabase();
    const seeded = await seedPayroll(db);
    const service = new AiService(
      db,
      new AnalyticsService(db),
      configuredAi(),
      new PayrollService(db),
    );
    const baseActor: AnalyticsActor = {
      organizationId: seeded.organization.id,
      membershipId: seeded.membership.id,
      grants: [],
    };
    const request = {
      taskType: "salary_explanation" as const,
      from: new Date("2026-08-01T00:00:00.000Z"),
      to: new Date("2026-11-01T00:00:00.000Z"),
    };

    await expect(
      service.requestReport(baseActor, { ...request, scope: "self" }),
    ).rejects.toBeInstanceOf(AiPayrollAccessError);
    await expect(
      service.requestReport(
        {
          ...baseActor,
          grants: [
            {
              permission: "payroll.view_own",
              scopeKind: "self",
              scopeId: seeded.membership.id,
            },
          ],
        },
        { ...request, scope: "team" },
      ),
    ).rejects.toBeInstanceOf(AiPayrollAccessError);
  });

  it("keeps page Copilot context bounded to a validated page and authorized entity", async () => {
    const db = await createTestDatabase();
    const seeded = await seedPayroll(db);
    const actor: AnalyticsActor = {
      organizationId: seeded.organization.id,
      membershipId: seeded.membership.id,
      grants: [
        {
          permission: "work.view_own",
          scopeKind: "self",
          scopeId: seeded.membership.id,
        },
        {
          permission: "payroll.view_own",
          scopeKind: "self",
          scopeId: seeded.membership.id,
        },
      ],
    };
    const service = new AiService(
      db,
      new AnalyticsService(db),
      configuredAi(),
      new PayrollService(db),
    );

    const payrollJob = await service.requestReport(actor, {
      taskType: "assistant_chat",
      scope: "self",
      question: "解释我最近一期工资及状态",
      conversationId: "page_payroll",
      pageContext: { area: "payroll" },
      from: new Date("2026-08-01T00:00:00.000Z"),
      to: new Date("2026-11-01T00:00:00.000Z"),
    });
    expect(payrollJob.sourceSummary).toEqual(
      expect.objectContaining({
        pageContext: {
          area: "payroll",
          label: "我的薪资",
        },
        payroll: expect.objectContaining({ privacyScope: "self_only" }),
      }),
    );
    expect(payrollJob.scope).toEqual(
      expect.objectContaining({
        conversationId: "page_payroll",
        pageContext: { area: "payroll", label: "我的薪资" },
      }),
    );

    const projectJob = await service.requestReport(actor, {
      taskType: "assistant_chat",
      scope: "self",
      question: "这个项目现在进展如何",
      conversationId: "page_project_authorized",
      pageContext: { area: "project", entityId: seeded.project.id },
      from: new Date("2026-08-01T00:00:00.000Z"),
      to: new Date("2026-11-01T00:00:00.000Z"),
    });
    expect(projectJob.sourceSummary).toEqual(
      expect.objectContaining({
        pageContext: {
          area: "project",
          label: "项目详情",
          entityId: seeded.project.id,
        },
      }),
    );

    const unauthorizedProjectId = "00000000-0000-4000-8000-000000000099";
    const unauthorizedProjectJob = await service.requestReport(actor, {
      taskType: "assistant_chat",
      scope: "self",
      question: "解释另一个项目",
      conversationId: "page_project_unauthorized",
      pageContext: { area: "project", entityId: unauthorizedProjectId },
      from: new Date("2026-08-01T00:00:00.000Z"),
      to: new Date("2026-11-01T00:00:00.000Z"),
    });
    expect(unauthorizedProjectJob.sourceSummary).toEqual(
      expect.objectContaining({
        pageContext: {
          area: "project",
          label: "项目详情",
        },
      }),
    );
    expect(JSON.stringify(unauthorizedProjectJob.sourceSummary)).not.toContain(
      unauthorizedProjectId,
    );
  });
});


it("marks changed versions, newly added range facts and export-state changes as stale without leaking old permissions", async () => {
  const db = await createTestDatabase(); const seeded = await seedPayroll(db);
  const actor: AnalyticsActor = { organizationId: seeded.organization.id, membershipId: seeded.membership.id, grants: [{ permission: "payroll.view_own", scopeKind: "self", scopeId: seeded.membership.id }] };
  const [fact] = await db.insert(workSessions).values({ organizationId: actor.organizationId, membershipId: actor.membershipId, source: "manual", startAt: new Date("2026-09-04T01:00:00Z"), endAt: new Date("2026-09-04T02:00:00Z"), timezone: "Asia/Shanghai", grossSeconds: 3600, netSeconds: 3600, content: "源记录", approvalStatus: "approved" }).returning();
  const [run] = await db.select().from(payrollRuns).where(eq(payrollRuns.id, seeded.item.payrollRunId));
  const sources = [{ entityType: "work_session", entityId: fact!.id, entityVersion: "1", label: "已批准事实" }, { entityType: "payroll_item", entityId: seeded.item.id, entityVersion: `${run!.status}:${run!.inputHash}`, label: "薪资行" }, { entityType: "pay_period", entityId: seeded.period.id, entityVersion: `${seeded.period.status}:${seeded.period.updatedAt.toISOString()}`, label: "结算周期" }];
  const [job] = await db.insert(aiJobs).values({ organizationId: actor.organizationId, requestedBy: actor.membershipId, scope: { scope: "self", from: "2026-09-01T00:00:00Z", to: "2026-10-01T00:00:00Z" }, taskType: "salary_explanation", provider: "openai_compatible", model: "test", promptTemplateVersion: "structured-work-intelligence-v6-provenance", inputHash: crypto.randomUUID(), sourceSummary: { payroll: {}, sources, sourceManifest: sources }, status: "completed" }).returning();
  const [report] = await db.insert(aiReports).values({ aiJobId: job!.id, title: "历史结论", summary: "待核对", structuredOutput: {}, sourceCount: 3 }).returning();
  await db.insert(aiReportSources).values(sources.map((source) => ({ ...source, aiReportId: report!.id })));
  const service = new AiService(db, new AnalyticsService(db), configuredAi(), new PayrollService(db));
  expect((await service.detail(actor, report!.id))!.stale).toBe(false);
  await db.update(workSessions).set({ version: 2, content: "已更正" }).where(eq(workSessions.id, fact!.id));
  expect((await service.detail(actor, report!.id))!.sources.find((source) => source.entityId === fact!.id)!.stale).toBe(true);
  await db.update(workSessions).set({ version: 1 }).where(eq(workSessions.id, fact!.id));
  const [added] = await db.insert(workSessions).values({ organizationId: actor.organizationId, membershipId: actor.membershipId, source: "manual", startAt: new Date("2026-09-05T01:00:00Z"), endAt: new Date("2026-09-05T02:00:00Z"), timezone: "Asia/Shanghai", grossSeconds: 3600, netSeconds: 3600, content: "后加入范围的新事实" }).returning();
  expect((await service.detail(actor, report!.id))!.rangeChanged).toBe(true);
  await db.update(workSessions).set({ deletedAt: new Date() }).where(eq(workSessions.id, added!.id));
  await db.update(payrollRuns).set({ status: "settled" }).where(eq(payrollRuns.id, run!.id));
  expect((await service.detail(actor, report!.id))!.sources.find((source) => source.entityId === seeded.item.id)!.stale).toBe(true);
  expect(await service.detail({ ...actor, grants: [] }, report!.id)).toBeNull();
});

it("restricts a returned-item question to the caller's single record and available shared excerpts even after reopening", async () => {
  const db = await createTestDatabase();
  const seeded = await seedPayroll(db);
  const actor: AnalyticsActor = { organizationId: seeded.organization.id, membershipId: seeded.membership.id,
    grants:[{permission:"payroll.view_own",scopeKind:"self",scopeId:seeded.membership.id}] };
  const { organizationId, membershipId } = actor;
  const service = new AiService(db, new AnalyticsService(db), configuredAi(), new PayrollService(db));
  const [fact] = await db.insert(workSessions).values({ organizationId, membershipId, source: "manual",
    startAt: new Date("2026-05-01T14:00Z"), endAt: new Date("2026-05-01T16:00Z"), timezone: "Asia/Shanghai",
    grossSeconds: 7200, netSeconds: 7200, content: "复测预览操作", approvalStatus: "returned" }).returning();
  const entityId = fact!.id;
  await db.insert(reviewCases).values({ organizationId, membershipId, kind:"work_session", entityId, version:fact!.version,
    state:"returned", reason:"请说明复测结果", generation:1, round:1, evidenceKey:"key", originalAt:new Date() });
  for(const visibility of ["management_only","private"] as const){
    const [file] = await db.insert(attachments).values({organizationId,uploadedBy:membershipId,kind:"text",status:"available",
      visibility,textContent:visibility==="private"?"绝不可见":"原始记录 person@example.org"}).returning();
    await db.insert(attachmentLinks).values({entityId,entityType:"work_session",attachmentId:file!.id,createdBy:membershipId});
  }
  const ask = (id:string) => service.requestReport(actor, {taskType:"assistant_chat",scope:"self",question:"请给修改建议",
    conversationId:"help_"+id,from:new Date("2026-09-01"),to:new Date("2026-09-23")});
  await expect(ask(crypto.randomUUID())).rejects.toThrow("无法核验原单");
  const job=await ask(entityId);
  expect(job.sourceSummary).toMatchObject({focusOnly:true,ownText:[{excerpt:"原始记录 [已隐去]"}],
    coverage:{computed:1,details:1,attachmentsRead:1},pageContext:{entityId,review:{reason:"请说明复测结果"}},
    recentRecords:[{id:entityId,content:"复测预览操作"}],sources:[{entityId}]});
  expect(JSON.stringify(job.sourceSummary)).not.toMatch(/绝不可见|person@example|payroll|workload/);
});

it("attaches the employee's calendar only for planning, excluding meeting URLs, unrelated minutes and payroll",async()=>{
  const {assistantMeetings}=await import("@workbench/db/schema");
  const db=await createTestDatabase(), seeded=await seedPayroll(db);
  const organizationId=seeded.organization.id,membershipId=seeded.membership.id;
  const actor: AnalyticsActor={organizationId,membershipId,grants:[
    {permission:"work.view_own",scopeKind:"self",scopeId:membershipId},
    {permission:"payroll.view_own",scopeKind:"self",scopeId:membershipId}]};
  const service = new AiService(db, new AnalyticsService(db), configuredAi(), new PayrollService(db));
  const [meeting]=await db.insert(assistantMeetings).values({organizationId,membershipId,version:1,
    source:"https://example.test/secret-meeting",title:"回归排期",minutes:"无关保密事项",
    startAt:new Date(Date.now()+3600000),endAt:new Date(Date.now()+7200000)}).returning();
  const from=new Date(Date.now()-86400000),to=new Date(Date.now()+86400000);
  const chat=await service.requestReport(actor,{taskType:"assistant_chat",scope:"self",question:"安排今天的工作和会议",from,to});
  expect(chat.sourceSummary).toMatchObject({calendar:{meetings:[{id:meeting!.id,title:"回归排期"}]}});
  expect(JSON.stringify(chat.sourceSummary)).not.toMatch(/secret-meeting|无关保密事项|grossAmount/);
  expect(await service.preview({...actor,membershipId:crypto.randomUUID()},chat.id)).toBeNull();
  expect(await service.preview(actor,chat.id)).toEqual({status:"queued",attempt:0,text:null});
  const ordinary=await service.requestReport(actor,{taskType:"assistant_chat",scope:"self",question:"总结工时",from,to});
  expect(ordinary.sourceSummary).not.toHaveProperty("calendar");
  expect(ordinary.sourceSummary).not.toHaveProperty("payroll");
});

it("only reminds the named assignee once, expires at start and retires reminders on meeting changes", async () => {
  const {assistantMeetings,notifications} = await import("@workbench/db/schema");
  const {remindUpcomingActions,explicitActions} = await import("../review/planning.js");
  const {retire} = await import("../review/lifecycle.js");
  const db = await createTestDatabase(), seeded = await seedPayroll(db);
  const organizationId = seeded.organization.id, membershipId = seeded.membership.id;
  await db.update(users).set({displayName:"林言"}).where(eq(users.id,seeded.membership.userId));
  const offTopic = "林言明提交报告。林言完成了上轮。请同事给林言提交意见。";
  expect(explicitActions(offTopic+"由林言负责核对。","林言")).toEqual(["由林言负责核对"]);
  const startAt = new Date(Date.now()+3600000), endAt = new Date(+startAt+3600000);
  const sample = {organizationId,membershipId,source:"fixture",title:"回归",startAt,endAt,version:1};
  await db.insert(assistantMeetings).values({...sample,minutes:offTopic});
  await remindUpcomingActions(db);
  expect(await db.select().from(notifications)).toHaveLength(0);
  const [meeting] = await db.insert(assistantMeetings).values({...sample,source:"a",minutes:"林言负责核对三个样例。"}).returning();
  await Promise.all([remindUpcomingActions(db),remindUpcomingActions(db)]);
  const all = () => db.select().from(notifications).where(eq(notifications.recipientMembershipId,membershipId));
  expect(await all()).toMatchObject([{validUntil:startAt,actionUrl:"/calendar",dedupeKey:"review:"+meeting!.id+":1:summary"}]);
  await db.update(assistantMeetings).set({version:2,startAt:new Date(+startAt+10000)}).where(eq(assistantMeetings.id,meeting!.id));
  await retire(db,organizationId,"work_session",meeting!.id);
  await remindUpcomingActions(db);
  expect(await all()).toMatchObject([{handledAt:expect.any(Date),digestAt:null}]);
  await db.update(assistantMeetings).set({cancelledAt:new Date()}).where(eq(assistantMeetings.id,meeting!.id));
  await db.update(notifications).set({createdAt:new Date(Date.now()-90000000)});
  await remindUpcomingActions(db);
  expect(await all()).toHaveLength(1);
});

it("recalls pre-AI locked work in new conversations and review without adding it to this week's totals", async () => {
  const db=await createTestDatabase();
  const {membership,organization}=await seedPayroll(db);
  const organizationId=organization.id,membershipId=membership.id;
  const actor:AnalyticsActor={organizationId,membershipId,grants:[{permission:"work.view_own",scopeKind:"self",scopeId:membershipId}]};
  const service=new AiService(db,new AnalyticsService(db),configuredAi(),new PayrollService(db));
  const {reviewMemory}=await import("../memory/review.js");
  const {reviewPolicySchema}=await import("@workbench/shared");
  const pivot=new Date("2026-09-20T14:00:00Z");
  const seed=(days:number,content:string)=>{
    const startAt=new Date(+pivot-days*86400000);
    return {organizationId,membershipId,source:"manual" as const,startAt,endAt:new Date(+startAt+4*3600000),
      netSeconds:14400,grossSeconds:14400,timezone:"Asia/Shanghai",content,result:"校对完毕",
      submissionStatus:"submitted" as const,approvalStatus:"locked" as const,submittedAt:new Date(+startAt+5*3600000)};
  };
  const rows=await db.insert(workSessions).values([...Array.from({length:24},(_,i)=>seed(101+i,"订单对账导出 "+i)),
    {...seed(28,"上个模块"),approvalStatus:"approved"},
    {...seed(23,"退回未核实"),approvalStatus:"returned"},{...seed(15,"不可见计划"),recordKind:"plan"},
    {...seed(20,"已移除"),deletedAt:new Date()},{...seed(18,"数值不符"),netSeconds:510,breakSeconds:13890},
    seed(195,"早于窗口"),seed(-2,"未来时间"),{...seed(0,"修复订单对账导出"),approvalStatus:"pending_review"}]).returning();
  const fixed=rows[0]!,current=rows.at(-1)!;
  const {projectNodes,projectBranches,projectNodeAssignees}=await import("@workbench/db/schema");
  const [project]=await db.select().from(projects);
  const [branch]=await db.insert(projectBranches).values({projectId:project!.id,name:"验证线",createdBy:membershipId}).returning();
  const [oldNode,newNode]=await db.insert(projectNodes).values(["订单导出","库存预警"].map(title=>({
    title,projectId:project!.id,branchId:branch!.id,type:"task" as const,createdBy:membershipId,
  }))).returning();
  await db.insert(projectNodeAssignees).values({membershipId,nodeId:newNode!.id,isResponsible:true});
  await db.update(workSessions).set({primaryProjectNodeId:oldNode!.id}).where(eq(workSessions.id,fixed.id));
  const assignments=await service.workingMemory(actor,"self","Asia/Shanghai","");
  expect(assignments.assignments).toMatchObject([{node:"库存预警",responsible:true}]);
  const switched=await reviewMemory(db,{...current,primaryProjectNodeId:newNode!.id},"Asia/Shanghai",reviewPolicySchema.parse({}));
  expect(switched.packet?.assignment?.responsibleNow).toBe(true);
  expect(switched.summary?.changedNode).toBe(true);
  await db.insert(reviewCases).values({organizationId,membershipId,entityId:fixed.id,kind:"work_session",
    originalAt:fixed.startAt,generation:1,version:1,round:1,state:"approved",evidenceKey:"ok",
    facts:{priorReturn:{automatic:true,reason:"不得继承的怀疑"}},reason:"私有审批意见"});
  const [other]=await db.insert(users).values({displayName:"同事丙"}).returning();
  const [colleague]=await db.insert(orgMemberships).values({organizationId,userId:other!.id,status:"active"}).returning();
  await db.insert(workSessions).values({...seed(26,"其他成员专属内容"),membershipId:colleague!.id});
  const history=await service.history(actor,"self","Asia/Shanghai","修复订单对账导出",pivot);
  expect(history).toMatchObject({records:25,excluded:1,people:[{locked:24,possibleRework:true,correctionCount:1,
    usual:{overnight:25,medianSeconds:14400,sufficient:true},recent:{sufficient:false}}]});
  expect(history.people[0]!.related[0]!.id).toBe(fixed.id);
  expect(JSON.stringify(history)).not.toMatch(/退回未核实|不可见计划|已移除|数值不符|未来时间|不得继承|私有审批意见|其他成员专属/);
  const review=await reviewMemory(db,current,"Asia/Shanghai",reviewPolicySchema.parse({}));
  expect(review.summary).toMatchObject({records:25,locked:24,possibleRework:true,corrections:1});
  expect(JSON.stringify(review.packet)).not.toContain("其他成员专属");
  await expect(service.history(actor,"team","Asia/Shanghai","",pivot)).rejects.toThrow();
  const countScope:AnalyticsActor={...actor,grants:[...actor.grants,{permission:"ai.team_analysis",scopeKind:"organization",scopeId:null},
    {permission:"analytics.view_team",scopeKind:"organization",scopeId:null}]};
  expect((await service.history(countScope,"team","Asia/Shanghai","",pivot)).people).toHaveLength(1);
  const team=await service.history({...countScope,grants:[...countScope.grants,
    {permission:"work.view_full_scope",scopeKind:"organization",scopeId:null}]},"team","Asia/Shanghai","",pivot);
  expect(team.people).toHaveLength(2);
  const input={taskType:"assistant_chat" as const,scope:"self" as const,from:new Date(+pivot-86400000),
    to:new Date(+pivot+86400000),question:"订单对账导出以前做过吗？"};
  const job=await service.requestReport(actor,input);
  const data=job.sourceSummary as {sources:{entityId:string;entityType:string;label:string;entityVersion?:string}[]};
  expect(job.sourceSummary).toMatchObject({workHistory:{records:25},coverage:{computed:1,details:1}});
  expect(data.sources.some(s=>s.entityId===fixed.id)).toBe(true);
  expect(JSON.stringify(job.sourceSummary)).toContain("assignedNow");
  expect(JSON.stringify(data)).not.toMatch(/不得继承|私有审批意见|其他成员专属/);
  const [report]=await db.insert(aiReports).values({aiJobId:job.id,title:"样例",summary:"回顾",structuredOutput:{},sourceCount:data.sources.length}).returning();
  await db.insert(aiReportSources).values(data.sources.map(s=>({...s,aiReportId:report!.id})));
  expect((await service.detail(actor,report!.id))?.rangeChanged).toBe(false);
  await db.update(workSessions).set({version:2,deletedAt:new Date()}).where(eq(workSessions.id,fixed.id));
  expect((await service.detail(actor,report!.id))?.stale).toBe(true);
  const next=await service.requestReport(actor,{...input,conversationId:"new_chat"});
  expect(next.sourceSummary).toMatchObject({workHistory:{records:24}});
  expect(JSON.stringify(next.sourceSummary)).not.toContain(fixed.id);
});

it("records an OK without sending work data, quota, billing, or a new review and keeps the substantive topic", async()=>{
  const db = await createTestDatabase();
  const {organization,membership} = await seedPayroll(db);
  const actor:AnalyticsActor={organizationId:organization.id,membershipId:membership.id,
    grants:[{permission:"work.view_own",scopeKind:"self",scopeId:membership.id}]};
  await db.insert(organizationAiSettings).values({organizationId:organization.id,enabled:false,baseUrl:"https://provider.example/v1",
    model:"safe-model",dailyRequestLimit:2,monthlyRequestLimit:2});
  const quota=new AiConfigurationService(db,{} as ServerConfig);
  const service=new AiService(db,new AnalyticsService(db),Object.assign(configuredAi(),{assertQuota:quota.assertQuota.bind(quota)}),new PayrollService(db));
  const config={taskType:"assistant_chat",scope:"self",conversationId:"resume",from:new Date("2026-09-01"),to:new Date("2026-10-01")} as const;
  const first=await service.requestReport(actor,{...config,question:"我的工时时间合理吗？"});
  await db.update(aiJobs).set({status:"completed"}).where(eq(aiJobs.id,first.id));
  await db.insert(aiReports).values({aiJobId:first.id,title:"个人节奏",summary:"核对本月的工时时段",structuredOutput:{},sourceCount:0});
  const {outboxEvents,reviewUsage}=await import("@workbench/db/schema");
  const second=await service.requestReport(actor,{...config,question:"OK",effort:"max"});
  expect(second).toMatchObject({status:"completed",provider:"local",attempt:0,inputTokens:0,outputTokens:0});
  expect((await service.requestReport(actor,{...config,question:"OK"})).id).toBe(second.id);
  expect(second.sourceSummary).toEqual({sources:[],conversationHistory:[],chatMode:"local"});
  const saved=(await service.list(actor,"resume","self")).find(v=>v.job.id===second.id);
  expect(saved?.report?.summary).toBe("收到。");
  expect(saved?.job.sourceSummary).toMatchObject({historyCount:0,sourceCount:0});
  expect(saved?.job.sourceSummary).not.toHaveProperty("recentRecords");
  expect((await db.select().from(outboxEvents).where(eq(outboxEvents.entityId,second.id))).map(r=>r.eventType)).toEqual(["ai.report.completed"]);
  expect(await db.select().from(reviewUsage)).toHaveLength(0);
  await expect(service.requestReport(actor,{...config,scope:"team",question:"OK"})).rejects.toThrow("权限");
  const third=await service.requestReport(actor,{...config,question:"那昨天呢？"});
  expect(third.sourceSummary).toMatchObject({conversationHistory:[{question:"我的工时时间合理吗？"}]});
  await expect(service.requestReport(actor,{...config,question:"OK，继续检查工时"})).rejects.toBeInstanceOf(AiQuotaExceededError);
  const thanks=await service.requestReport(actor,{...config,question:"谢谢！"});
  expect(thanks.inputTokens).toBe(0);
});

it("reconciles 47 records, finds a distant turn and distinguishes a receipt from exhaustive work", async () => {
  const db = await createTestDatabase();
  const { membership, organization, project } = await seedPayroll(db);
  const organizationId = organization.id;
  const membershipId = membership.id;
  const actor: AnalyticsActor = { organizationId, membershipId,
    grants: [{ permission: "work.view_own", scopeKind: "self", scopeId: membershipId }] };
  const { reviewPolicies, projectBranches, projectNodes } = await import("@workbench/db/schema");
  const model = "deepseek-v4.1-flash-1214";
  const ai = new AiService(db, new AnalyticsService(db), configuredAi(model), new PayrollService(db));
  await db.insert(reviewPolicies).values({ organizationId, membershipId, generation: 1, policy: { contextTokens: 1_000_000 } });
  const base = {
    taskType: "assistant_chat", scope: "self", conversationId: "long_thread",
    from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-10-01T00:00:00Z"),
  } as const;
  const [branch] = await db.insert(projectBranches).values({
    projectId: project.id, name: "历史分支", createdBy: membershipId,
  }).returning();
  await db.insert(projectNodes).values(Array.from({ length: 92 }, (_, i) => ({
    projectId: project.id, branchId: branch!.id, title: "展示页节点" + i, type: "task" as const, createdBy: membershipId,
  })));
  const sessions = await db.insert(workSessions).values(Array.from({ length: 47 }, (_, i) => {
    const startAt = new Date(+base.from + i * 12 * 3_600_000);
    const endAt = new Date(+startAt + 3_600_000);
    return { organizationId, membershipId, startAt, endAt, source: "manual" as const,
      timezone: "Asia/Shanghai", grossSeconds: 3600, netSeconds: 3600,
      content: "核验交付材料、表单联动和验收问题。".repeat(7) + i, result: "完成校验",
      submissionStatus: "submitted" as const, approvalStatus: "approved" as const, submittedAt: endAt };
  })).returning({ id: workSessions.id });
  const topic = "对账导出复用";
  const past = await db.insert(aiJobs).values(Array.from({ length: 165 }, (_, i) => ({
    organizationId, requestedBy: membershipId, taskType: base.taskType, status: "completed" as const,
    scope: { scope: base.scope, conversationId: base.conversationId, question: i === 45 ? topic : "用语调整" + i },
    promptTemplateVersion: "test", provider: "openai_compatible", model, inputHash: crypto.randomUUID(),
    sourceSummary: {}, queuedAt: new Date(+base.from + i * 120_000),
  }))).returning({ id: aiJobs.id });
  await db.insert(aiReports).values(past.map((p, i) => ({
    aiJobId: p.id, title: "上次讨论", summary: "校验说明" + i, structuredOutput: {}, sourceCount: 0,
  })));
  const regular = await ai.requestReport(actor, { ...base, question: "我的工作时间合理吗？" });
  const ok = await ai.requestReport(actor, { ...base, question: "OK" });
  const full = await ai.requestReport(actor, { ...base, question: "逐条核对我的工作时间合理吗？" });
  const follow = await ai.requestReport(actor, { ...base, question: "之前聊过的对账导出复用怎么做" });
  expect(ok).toMatchObject({ inputTokens: 0, outputTokens: 0, provider: "local", status: "completed" });
  expect(regular.scope).toMatchObject({ windowTokens: 1_000_000, historyPool: 160, chatMode: "analysis" });
  expect(follow.sourceSummary).toMatchObject({ conversationHistory: expect.arrayContaining([
    expect.objectContaining({ question: topic, answer: "校验说明45" }),
  ]) });
  const a = regular.sourceSummary as { workload: unknown; totals: unknown; sourceManifest: unknown[] };
  const b = full.sourceSummary as typeof a & { recentRecords: { id: string }[] };
  expect(a).toMatchObject({ selectedDetails: true, coverage: { computed: 47, details: 8 },
    totals: { totalSeconds: 47 * 3600 } });
  expect(b).toMatchObject({ totals: a.totals, workload: a.workload, coverage: { computed: 47, details: 47 } });
  expect(new Set(b.recentRecords.map(r => r.id))).toEqual(new Set(sessions.map(r => r.id)));
  // The worker keeps the complete source manifest server-side for later auditing.
  const bytes = (summary: typeof a) => Buffer.byteLength(JSON.stringify({ ...summary, sourceManifest: undefined }));
  expect(a.sourceManifest).toHaveLength(140);
  expect(bytes(a)).toBeLessThan(bytes(b) * 0.6);
});
