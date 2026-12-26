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
