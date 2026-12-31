import { WorkSessionService } from "../work/service.js";
import { ApprovalService } from "../approvals/service.js";
import { ReviewEngine, matchesReceipt } from "../review/engine.js";
import { digest,hasGrace } from "../review/lifecycle.js";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Database } from "@workbench/db";
import { projectBranches, projectMembers, projectNodes, projects, workSessionProjectLinks } from "@workbench/db/schema";
import { attachmentLinks,evidenceReadings,approvalRequests,reviewCases,reviewPolicies,reviewUsage,attachments, compensationPlans, compensationPlanVersions, notifications, organizations, orgMemberships, payPeriods, payrollAdjustments, payrollItems, payrollItemComponents, payrollRuns, payrollExportBatches, reimbursementRequests, users, workSessions } from "@workbench/db/schema";
import type { AuthContext } from "../auth/service.js";
import { loadServerConfig } from "../config.js";
import { EvidenceService } from "../evidence/service.js";
import { PayrollService } from "./service.js";
import { ReimbursementService } from "./reimbursements.js";
import { PayrollHandoffService } from "./handoff.js";
import { capturePayrollWorkbook } from "./bundle.js";
import ExcelJS from "exceljs";
import { addDecimalAmounts, prorateDecimalAmount } from "@workbench/shared";

const clients: PGlite[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-09-08T12:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await Promise.all(clients.splice(0).map((client) => client.close())); });

async function fixture() {
  const pg = new PGlite(); clients.push(pg);
  const directory = resolve(import.meta.dirname, "../../../../packages/db/drizzle");
  for (const name of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
    for (const statement of (await readFile(resolve(directory, name), "utf8")).split("--> statement-breakpoint").filter((value) => value.trim())) await pg.exec(statement);
  }
  const db = drizzle(pg) as unknown as Database;
  const [org] = await db.insert(organizations).values({ name: "费用测试", timezone: "UTC" }).returning();
  const people = await db.insert(users).values([{ displayName: "申请人" }, { displayName: "审批人" }]).returning();
  const members = await db.insert(orgMemberships).values(people.map((person) => ({ organizationId: org!.id, userId: person.id, status: "active" as const }))).returning();
  const actors = members.map((member, index): AuthContext => ({ userId: people[index]!.id, membershipId: member.id,
    organizationId: org!.id, displayName: people[index]!.displayName, timezone: "UTC", isOwner: false,
    grants: index === 1 ? [{ permission: "payroll.settle", scopeKind: "organization", scopeId: null }] : [] }));
  const [plan] = await db.insert(compensationPlans).values({ organizationId: org!.id, membershipId: members[0]!.id, name: "计薪", type: "hourly", currency: "CNY", createdBy: members[1]!.id }).returning();
  const [version] = await db.insert(compensationPlanVersions).values({ compensationPlanId: plan!.id, version: 1,
    type: "hourly", baseAmount: "100", baseUnit: "hour", effectiveFrom: new Date("2026-09-01Z"), createdBy: members[1]!.id }).returning();
  const [period] = await db.insert(payPeriods).values({ organizationId: org!.id, name: "九月", timezone: "UTC",
    startsAt: new Date("2026-09-01Z"), endsAt: new Date("2026-10-01Z"), cutoffAt: new Date("2026-10-05Z") }).returning();
  const config = loadServerConfig({ NODE_ENV: "test", SESSION_SECRET: "test-secret-that-is-at-least-thirty-two-bytes", DATABASE_URL: "postgresql://test:test@localhost:5432/test" });
  return { db, employee: actors[0]!, reviewer: actors[1]!, period: period!, version: version!, expense: new ReimbursementService(db), evidence: new EvidenceService(db, config), payroll: new PayrollService(db) };
}

it("keeps an approver's personal claims separate from other members and excludes self-approval from the queue", async () => {
  const { db, employee, reviewer, expense } = await fixture();
  const input = { title: "现场交通", description: "真实交通凭证", expenseDate: "2026-09-08", amount: "28.50", currency: "CNY" };
  const own = await expense.create(reviewer, input);
  const other = await expense.create(employee, input);
  const privateDraft = await expense.create(employee, input);
  for (const request of [own, other]) await db.update(reimbursementRequests).set({ status: "pending" }).where(eq(reimbursementRequests.id, request.id));

  const personal = await expense.list(reviewer, { ownOnly: true });
  expect(personal.items.map((item) => item.id)).toEqual([own.id]);
  expect(personal.canReview).toBe(false);
  expect(personal.periods).toEqual([]);
  expect((await expense.list(reviewer, { ownOnly: true, id: other.id })).items).toEqual([]);
  const queue = await expense.list(reviewer, { pendingOnly: true });
  expect(queue.items.map((item) => item.id)).toEqual([other.id]);
  expect(queue.canReview).toBe(true);
  expect((await expense.list(reviewer)).items.map((item) => item.id)).not.toContain(privateDraft.id);
  expect((await expense.list(employee, { ownOnly: false, id: own.id })).items).toEqual([]);
  for (const request of [own, other]) await db.update(reimbursementRequests).set({ status: "rejected", reviewNote: "补充凭证后重新提交" }).where(eq(reimbursementRequests.id, request.id));
  expect((await expense.list(reviewer, { pendingOnly: true })).items).toEqual([]);
  const history = await expense.list(reviewer, { reviewedOnly: true, from: "2026-09-01", to: "2026-10-01" });
  expect(history.items.map((item) => item.id)).toEqual([other.id]);
  expect(history.items[0]?.reviewNote).toBe("补充凭证后重新提交");
  expect((await expense.list(reviewer, { reviewedOnly: true, from: "2026-08-01", to: "2026-09-01" })).items).toEqual([]);
});

it.each([
  [143_992, "177.533370"], [143_886, "177.526492"],
])("reproduces the reported %s-second subsidy change and prevents %s instead of 168.19", async (seconds, oldIncorrectAmount) => {
  const { db, employee, reviewer, period, version, payroll } = await fixture();
  const transition = new Date(period.startsAt.getTime() + seconds * 1000);
  expect(addDecimalAmounts("168.19", prorateDecimalAmount("168.19", seconds, 30 * 86400)))
    .toBe(oldIncorrectAmount);
  await db.update(compensationPlanVersions).set({ effectiveTo: transition,
    config: { subsidies: [{ name: "统一补贴", amount: "168.19", distribution: "daily" }] },
  }).where(eq(compensationPlanVersions.id, version.id));
  await db.insert(compensationPlanVersions).values({ compensationPlanId: version.compensationPlanId,
    version: 2, type: "hourly", baseAmount: "100", baseUnit: "hour", createdBy: reviewer.membershipId,
    effectiveFrom: transition, config: { subsidies: [{ name: "统一补贴", amount: "168.19", distribution: "period_end" }] },
  });
  await db.update(compensationPlans).set({ activeVersion: 2 }).where(eq(compensationPlans.id, version.compensationPlanId));
  const preview = (await payroll.listOwn(employee)).livePreview!;
  expect(preview).toMatchObject({ subsidyTotal: "168.190000", estimatedAmount: "168.190000" });
  const run = await payroll.calculate(reviewer, period.id);
  const [item] = await db.select().from(payrollItems).where(eq(payrollItems.payrollRunId, run.id));
  expect(item).toMatchObject({ grossAmount: "168.190000", finalAmount: "168.190000" });
  const components = await db.select().from(payrollItemComponents).where(eq(payrollItemComponents.payrollItemId, item!.id));
  expect(components.filter((component) => component.type === "allowance")).toHaveLength(1);
  expect(components.find((component) => component.type === "allowance")!.calculationTrace).toMatchObject({
    distribution: "period_end", rounding: { policy: "category_half_up_2_decimals_largest_remainder", roundedAmount: "168.19" },
  });
});

it("rounds the reported base salary to cents and reconciles preview, components and workbook", async () => {
  const { db, employee, reviewer, period, version, payroll } = await fixture();
  await db.update(compensationPlanVersions).set({ type: "monthly", baseAmount: "2866.920833", baseUnit: "month",
    config: { subsidies: [{ name: "统一补贴", amount: "168.19", distribution: "period_end" }] },
  }).where(eq(compensationPlanVersions.id, version.id));
  const preview = (await payroll.listOwn(employee)).livePreview!;
  expect(preview).toMatchObject({ subsidyTotal: "168.190000", estimatedAmount: "3035.110000" });
  const run = await payroll.calculate(reviewer, period.id);
  const handoff = await new PayrollHandoffService(db).preview(reviewer, run.id);
  expect(handoff.rows[0]).toMatchObject({ grossAmount: "3035.110000", finalAmount: "3035.110000",
    amounts: { wages: "2866.920000", subsidies: "168.190000" } });
  const bundle = await capturePayrollWorkbook(db, reviewer, handoff, "九月.csv");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(bundle.workbookBase64, "base64") as unknown as Parameters<typeof book.xlsx.load>[0]);
  expect(book.getWorksheet("薪资总览")!.getCell("G2").value).toBe("2866.92");
  expect(book.getWorksheet("薪资总览")!.getCell("I2").value).toBe("168.19");
  expect(book.getWorksheet("薪资总览")!.getCell("L2").value).toBe("3035.11");
});

it.each(["full_month", "boss_custom_range"] as const)("keeps individually configured legacy 168.19 benefits identical across all plan types in %s", async (range) => {
  const { db, reviewer, period, payroll } = await fixture();
  if (range === "boss_custom_range") {
    period.startsAt = new Date("2026-09-05T00:00Z"); period.endsAt = new Date("2026-09-25T00:00Z");
    await db.update(payPeriods).set({ startsAt: period.startsAt, endsAt: period.endsAt }).where(eq(payPeriods.id, period.id));
  }
  const scenarios = (["hourly", "daily", "monthly", "fixed_period", "project_based", "hybrid"] as const)
    .flatMap((type, index) => ([undefined, "daily", "period_end"] as const).map((distribution, offset) => ({ type, distribution,
      effectiveFrom: new Date(period.startsAt.getTime() + (index + offset) * 86400_000) })));
  const ids: string[] = [];
  for (const [index, scenario] of scenarios.entries()) {
    const [person] = await db.insert(users).values({ displayName: `单独设置补贴 ${index}` }).returning();
    const [member] = await db.insert(orgMemberships).values({ organizationId: reviewer.organizationId, userId: person!.id, status: "active" }).returning();
    ids.push(member!.id);
    const [plan] = await db.insert(compensationPlans).values({ organizationId: reviewer.organizationId, membershipId: member!.id,
      name: "独立计薪方案", type: scenario.type, currency: "CNY", createdBy: reviewer.membershipId }).returning();
    await db.insert(compensationPlanVersions).values({ compensationPlanId: plan!.id, version: 1, type: scenario.type,
      baseAmount: "0", baseUnit: "period", effectiveFrom: scenario.effectiveFrom, createdBy: reviewer.membershipId,
      config: { fixedAmount: "0", subsidies: [{ name: "每人独立设置的补贴", amount: "168.19", ...(scenario.distribution ? { distribution: scenario.distribution } : {}) }] } });
    const live = (await payroll.listOwn({ ...reviewer, membershipId: member!.id })).livePreview!;
    expect(live).toMatchObject({ subsidyTotal: "168.190000", estimatedAmount: "168.190000" });
    expect(live.subsidies).toHaveLength(1);
    expect(live.subsidies[0]).toMatchObject({ configuredAmount: "168.19", amount: "168.19", distribution: "period_end" });
  }
  const run = await payroll.calculate(reviewer, period.id);
  const overview = await new PayrollHandoffService(db).preview(reviewer, run.id);
  const rows = overview.rows.filter((row) => ids.includes(row.membershipId));
  expect(rows).toHaveLength(scenarios.length);
  for (const row of rows) expect(row).toMatchObject({ grossAmount: "168.190000", finalAmount: "168.190000", amounts: { subsidies: "168.190000" } });
  const components = await db.select({ memberId: payrollItems.membershipId, component: payrollItemComponents })
    .from(payrollItems).innerJoin(payrollItemComponents, eq(payrollItems.id, payrollItemComponents.payrollItemId))
    .where(eq(payrollItems.payrollRunId, run.id));
  for (const [index, id] of ids.entries()) {
    const benefits = components.filter((row) => row.memberId === id && row.component.type === "allowance");
    expect(benefits).toHaveLength(1);
    expect(benefits[0]!.component.calculationTrace).toMatchObject({ configuredDistribution: scenarios[index]!.distribution ?? "legacy_default",
      distribution: "period_end", subsidyPolicy: "fixed_configured_amount_once_per_cycle_v10" });
  }
  const capture = await capturePayrollWorkbook(db, reviewer, overview, "独立补贴.csv");
  const book = new ExcelJS.Workbook(); await book.xlsx.load(Buffer.from(capture.workbookBase64, "base64") as unknown as Parameters<typeof book.xlsx.load>[0]);
  const sheet = book.worksheets[0]!;
  expect(sheet.name).toBe("薪资总览"); expect(book.worksheets[1]!.name).toBe("周期工作记录");
  let verified = 0;
  for (let index = 2; index <= sheet.rowCount; index++) if (String(sheet.getCell(index, 1).value).startsWith("单独设置补贴")) {
    verified++; expect(sheet.getCell(index, 9).value).toBe("168.19"); expect(sheet.getCell(index, 12).value).toBe("168.19");
  }
  expect(verified).toBe(scenarios.length);
});

it("uses the last configured amount once when legacy daily settings change and only prorates explicit opt-ins", async () => {
  const { db, employee, reviewer, period, version, payroll } = await fixture();
  await db.update(compensationPlanVersions).set({ effectiveTo: new Date("2026-09-16Z"), baseAmount: "0",
    config: { subsidies: [{ name: "个人补贴", amount: "168.19", distribution: "daily" }] },
  }).where(eq(compensationPlanVersions.id, version.id));
  await db.insert(compensationPlanVersions).values({ compensationPlanId: version.compensationPlanId, version: 2,
    type: "hourly", baseAmount: "0", baseUnit: "hour", createdBy: reviewer.membershipId, effectiveFrom: new Date("2026-09-16Z"),
    config: { subsidies: [{ name: "个人补贴", amount: "200.01", distribution: "daily" },
      { name: "自愿折算项目", amount: "168.19", distribution: "prorated" }] },
  });
  await db.update(compensationPlans).set({ activeVersion: 2 }).where(eq(compensationPlans.id, version.compensationPlanId));
  const live = (await payroll.listOwn(employee)).livePreview!;
  expect(live.subsidies).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "个人补贴", amount: "200.01", distribution: "period_end" }),
    expect.objectContaining({ name: "自愿折算项目", amount: "84.10", distribution: "prorated" }),
  ]));
  expect(live.subsidies).toHaveLength(2); expect(live.subsidyTotal).toBe("284.110000");
  const run = await payroll.calculate(reviewer, period.id);
  const preview = await new PayrollHandoffService(db).preview(reviewer, run.id);
  expect(preview.rows[0]!.amounts!.subsidies).toBe("284.110000");
});

it.each([undefined, "daily", "period_end", "prorated"] as const)("saves ordinary %s settings as fixed while preserving explicit proration", async (distribution) => {
  const { employee, reviewer, payroll } = await fixture();
  const saved = await payroll.configurePlan(reviewer, { membershipId: employee.membershipId, name: "每人单独设置",
    type: "hourly", currency: "CNY", baseAmount: "100", effectiveFrom: new Date("2026-09-08Z"),
    pendingReviewCountsInEstimate: true, rules: [], subsidies: [{ name: "个人补贴", amount: "168.19", ...(distribution ? { distribution } : {}) }],
  });
  expect(saved.version.config).toMatchObject({ subsidies: [{ name: "个人补贴", amount: "168.19", distribution: distribution === "prorated" ? "prorated" : "period_end" }] });
});

it("reconciles category half-cent amounts and negative deductions before saving the final payment", async () => {
  const { db, employee, reviewer, period, version, payroll } = await fixture();
  await db.update(compensationPlanVersions).set({ baseAmount: "10.005",
    config: { subsidies: [{ name: "半分核对补贴", amount: "1.005", distribution: "period_end" }] },
  }).where(eq(compensationPlanVersions.id, version.id));
  await db.insert(workSessions).values({ organizationId: employee.organizationId, membershipId: employee.membershipId,
    startAt: new Date("2026-09-03T08:00:00Z"), endAt: new Date("2026-09-03T09:00:00Z"), timezone: "UTC",
    grossSeconds: 3600, netSeconds: 3600, source: "manual", content: "十进制半分核对事实", approvalStatus: "approved", submissionStatus: "submitted",
  });
  await db.insert(payrollAdjustments).values({ organizationId: employee.organizationId, membershipId: employee.membershipId,
    payPeriodId: period.id, amount: "-0.005", currency: "CNY", reason: "半分扣减核对", createdBy: reviewer.membershipId,
    approvedBy: reviewer.membershipId, approvedAt: new Date(),
  });
  const run = await payroll.calculate(reviewer, period.id);
  const preview = await new PayrollHandoffService(db).preview(reviewer, run.id);
  expect(preview.rows[0]).toMatchObject({ grossAmount: "11.020000", adjustmentAmount: "-0.010000", finalAmount: "11.010000",
    amounts: { wages: "10.010000", subsidies: "1.010000", other: "-0.010000" } });
  const components = await db.select().from(payrollItemComponents);
  expect(addDecimalAmounts(...components.map((component) => component.amount))).toBe("11.010000");
});

it("rejects normalized duplicate benefits in new settings and legacy calculations without partial writes", async () => {
  const { db, employee, reviewer, period, version, payroll } = await fixture();
  const subsidies = [{ name: "补贴Ａ", amount: "168.19", distribution: "period_end" as const },
    { name: "补贴A", amount: "168.19", distribution: "period_end" as const }];
  await expect(payroll.configurePlan(reviewer, { membershipId: employee.membershipId, name: "重复补贴检查",
    type: "hourly", baseAmount: "100", currency: "CNY", rules: [], subsidies,
    effectiveFrom: new Date("2026-09-02Z"), pendingReviewCountsInEstimate: true,
  })).rejects.toThrow("不能重复设置同名补贴");
  expect(await db.select().from(compensationPlanVersions)).toHaveLength(1);
  await db.update(compensationPlanVersions).set({ config: { subsidies } }).where(eq(compensationPlanVersions.id, version.id));
  await expect(payroll.calculate(reviewer, period.id)).rejects.toThrow("同名补贴");
  expect(await db.select().from(payrollItems)).toHaveLength(0);
  expect(await db.select().from(payrollRuns)).toHaveLength(0);
});

it("blocks unconfirmed old calculation rules and rolls back stale report recalculation", async () => {
  const { db, reviewer, period, payroll } = await fixture();
  vi.setSystemTime(new Date("2026-10-08T12:00Z"));
  const run = await payroll.calculate(reviewer, period.id);
  await db.update(payrollRuns).set({ calculationVersion: "payroll-engine-v9-versioned-cent-reconciliation", inputHash: "9".repeat(64) })
    .where(eq(payrollRuns.id, run.id));
  const periodsBefore = await db.select().from(payPeriods);
  const handoff = new PayrollHandoffService(db);
  const preview = await handoff.preview(reviewer, run.id);
  expect(preview.blockers.join(" ")).toContain("旧计算规则");
  await expect(handoff.confirm(reviewer, run.id, preview.previewHash)).rejects.toThrow("旧计算规则");
  await expect(handoff.report(reviewer, run.id)).rejects.toThrow("更新计算并查看");
  expect(await db.select().from(payrollRuns)).toHaveLength(1);
  expect(await db.select().from(payrollExportBatches)).toHaveLength(0);
  expect(await db.select().from(payPeriods)).toEqual(periodsBefore);
});

it("freezes submitted evidence, rejects self approval and accounts an expense exactly once through settlement", async () => {
  const { db, employee, reviewer, period, expense, evidence, payroll } = await fixture();
  const claim = await expense.create(employee, { title: "交通费", description: "客户现场交通支出", expenseDate: "2026-09-03", amount: "128.35", currency: "CNY" });
  await expect(expense.act(employee, claim.id, { action: "submit", expectedVersion: 1 })).rejects.toThrow("凭证");
  const proof = await evidence.createReference(employee, claim.id, { kind: "text", textContent: "发票号 TEST-001；金额 128.35", visibility: "management_only" });
  const submitted = await expense.act(employee, claim.id, { action: "submit", expectedVersion: 1 });
  expect(await evidence.listForSession(reviewer, claim.id)).toEqual(expect.arrayContaining([expect.objectContaining({ textContent: "发票号 TEST-001；金额 128.35" })]));
  await expect(evidence.remove(employee, proof.attachment.id, "试图修改")).rejects.toThrow("冻结");
  await expect(db.update(attachments).set({ textContent: "换票" }).where(eq(attachments.id, proof.attachment.id))).rejects.toThrow();
  await expect(expense.act({ ...employee, grants: reviewer.grants }, claim.id, { action: "approve", expectedVersion: submitted.version, payPeriodId: period.id })).rejects.toThrow("不能审批自己的报销");
  await expense.act(reviewer, claim.id, { action: "approve", expectedVersion: submitted.version, payPeriodId: period.id });
  await expect(expense.act(reviewer, claim.id, { action: "approve", expectedVersion: submitted.version, payPeriodId: period.id })).rejects.toThrow("已变化");
  expect(await db.select().from(payrollAdjustments)).toHaveLength(1);
  expect(await db.select().from(notifications)).toHaveLength(0); // 普通首次批准静默，复审结果另测。
  expect((await payroll.listOwn(employee)).livePreview).toMatchObject({ approvedReimbursementAmount: "128.350000", estimatedAmount: "128.350000", approvedSeconds: 0 });
  const run = await payroll.calculate(reviewer, period.id);
  expect((await db.select().from(payrollItems))[0]).toMatchObject({ grossAmount: "0.000000", adjustmentAmount: "128.350000", finalAmount: "128.350000" });
  await payroll.settle(reviewer, run.id);
  expect((await expense.list(employee)).items[0]).toMatchObject({ status: "approved", periodStatus: "locked" });
  const otherOrg = { ...employee, organizationId: "00000000-0000-4000-8000-000000000999" };
  expect((await expense.list(otherOrg)).items).toEqual([]);
  await expect(evidence.listForSession(otherOrg, claim.id)).rejects.toThrow("不存在");
});

it("keeps review-visible work evidence readable after approval without exposing private evidence", async () => {
  const { db, employee, reviewer, evidence } = await fixture();
  const [work] = await db.insert(workSessions).values({ organizationId: employee.organizationId, membershipId: employee.membershipId,
    startAt: new Date("2026-09-03T08:00Z"), endAt: new Date("2026-09-03T09:00Z"), timezone: "UTC",
    grossSeconds: 3600, netSeconds: 3600, source: "manual", content: "工作证据核对", result: "完成",
    approvalStatus: "approved", submissionStatus: "submitted", visibility: "management_only" }).returning();
  await evidence.createReference(employee, work!.id, { kind: "text", textContent: "审批后仍需可读的交付结果", visibility: "management_only" });
  await evidence.createReference(employee, work!.id, { kind: "text", textContent: "本人私密备忘", visibility: "private" });
  const workReviewer = { ...reviewer, grants: [{ permission: "work.review" as const, scopeKind: "organization" as const, scopeId: null }] };
  expect(await evidence.listForSession(workReviewer, work!.id)).toEqual([expect.objectContaining({ textContent: "审批后仍需可读的交付结果" })]);
});

it("prorates explicitly opted-in subsidies but pays a period-end subsidy only from the final effective version", async () => {
  const { db, reviewer, period, version, payroll } = await fixture();
  await db.update(compensationPlanVersions).set({ effectiveTo: new Date("2026-09-16Z"), config: { subsidies: [
    { name: "交通", amount: "300", distribution: "prorated" }, { name: "月末", amount: "100", distribution: "period_end" },
  ] } }).where(eq(compensationPlanVersions.id, version.id));
  await db.insert(compensationPlanVersions).values({ compensationPlanId: version.compensationPlanId, version: 2, type: "hourly", baseAmount: "100", baseUnit: "hour",
    effectiveFrom: new Date("2026-09-16Z"), createdBy: reviewer.membershipId,
    config: { subsidies: [{ name: "交通", amount: "600", distribution: "prorated" }, { name: "月末", amount: "200", distribution: "period_end" }] } });
  await payroll.calculate(reviewer, period.id);
  expect((await db.select().from(payrollItems))[0]).toMatchObject({ grossAmount: "650.000000" });
  const components = await db.select().from(payrollItemComponents);
  expect(components.filter((item) => item.label === "交通").map((item) => item.amount)).toEqual(["150.000000", "300.000000"]);
  expect(components.filter((item) => item.label === "月末").map((item) => item.amount)).toEqual(["200.000000"]);
});

it("keeps approved expenses in their assigned month and preserves historical, pending and notification access", async () => {
  const { db, employee, reviewer, period, expense, evidence, payroll } = await fixture();
  await db.update(organizations).set({ timezone: "Asia/Shanghai" }).where(eq(organizations.id, employee.organizationId));
  const approve = async (title: string, expenseDate: string, assigned: string, amount: string) => {
    const claim = await expense.create(employee, { title, description: "核对跨月归属", expenseDate, amount, currency: "CNY" });
    await evidence.createReference(employee, claim.id, { kind: "text", textContent: "已核验费用凭证", visibility: "management_only" });
    const pending = await expense.act(employee, claim.id, { action: "submit", expectedVersion: claim.version });
    return expense.act(reviewer, claim.id, { action: "approve", expectedVersion: pending.version, payPeriodId: assigned });
  };
  const september = await approve("九月已批准交通费", "2026-09-03", period.id, "128.35");
  vi.setSystemTime(new Date("2026-10-02T12:00:00Z"));
  const [october] = await db.insert(payPeriods).values({ organizationId: employee.organizationId, name: "十月", timezone: "Asia/Shanghai", startsAt: new Date("2026-09-30T16:00:00Z"), endsAt: new Date("2026-10-31T16:00:00Z"), cutoffAt: new Date("2026-11-05T10:00:00Z") }).returning();
  const late = await approve("八月费用明确计入十月", "2026-08-15", october!.id, "20.01");
  const pending = await expense.create(employee, { title: "九月尚待审批", description: "不能从历史待办遗漏", expenseDate: "2026-09-30", amount: "10", currency: "CNY" });
  await evidence.createReference(employee, pending.id, { kind: "text", textContent: "待审批凭证", visibility: "management_only" });
  await expense.act(employee, pending.id, { action: "submit", expectedVersion: pending.version });
  expect((await expense.list(employee)).items.map((r) => r.id)).toEqual([late.id]);
  expect((await expense.list(employee, { from: "2026-09-01", to: "2026-10-01" })).items.map((r) => r.id)).toEqual(expect.arrayContaining([september.id, pending.id]));
  expect((await expense.list(reviewer, { pendingOnly: true })).items.map((r) => r.id)).toEqual([pending.id]);
  expect((await expense.list(employee, { id: september.id })).items[0]?.id).toBe(september.id);
  expect((await expense.list({ ...employee, membershipId: reviewer.membershipId }, { id: september.id })).items).toEqual([]);
  expect((await payroll.listOwn(employee)).livePreview?.approvedReimbursementAmount).toBe("20.010000");
  expect((await db.select().from(payrollAdjustments)).map((r) => r.payPeriodId).sort()).toEqual([period.id, october!.id].sort());
  await payroll.calculate(reviewer, october!.id);
  expect((await db.select().from(payrollItems))[0]?.adjustmentAmount).toBe("20.010000");
});

it("paginates monthly claims with identical timestamps without truncating or exposing another member's draft", async () => {
  const { db, employee, reviewer, expense } = await fixture();
  await db.insert(reimbursementRequests).values(Array.from({ length: 205 }, (_, i) => ({ organizationId: employee.organizationId, membershipId: employee.membershipId, title: `待办 ${i}`, description: "大量申请验收", expenseDate: "2026-09-03", amount: "1", currency: "CNY", status: "pending" as const })));
  await expense.create(employee, { title: "本人私密草稿", description: "不进入他人审批列表", expenseDate: "2026-09-03", amount: "1", currency: "CNY" });
  const all = new Set<string>(); let before: string | undefined;
  do { const page = await expense.list(reviewer, { pendingOnly: true, before, limit: 100 }); page.items.forEach((r) => all.add(r.id)); before = page.nextCursor ?? undefined; } while (before);
  expect(all.size).toBe(205);
  expect((await expense.list(reviewer)).items.every((r) => r.status !== "draft")).toBe(true);
});

it("exports one workbook with the full salary overview first and only cycle work records second", async () => {
  const { db, employee, reviewer, period, version, expense, evidence, payroll } = await fixture();
  await db.update(compensationPlanVersions).set({ config: { subsidies: [{ name: "月末交通补贴", amount: "30", distribution: "period_end" }] } }).where(eq(compensationPlanVersions.id, version.id));
  await db.insert(workSessions).values({ organizationId: employee.organizationId, membershipId: employee.membershipId, startAt: new Date("2026-09-03T08:00Z"), endAt: new Date("2026-09-03T09:00Z"), timezone: "UTC", source: "manual", grossSeconds: 3600, netSeconds: 3600, content: "九月完整工作提交单", result: "交付完成", submissionStatus: "submitted", approvalStatus: "approved" });
  await db.insert(workSessions).values([
    { startAt: new Date("2026-08-31T23:00Z"), endAt: period.startsAt, content: "周期之前的工作不可混入" },
    { startAt: period.endsAt, endAt: new Date("2026-10-01T01:00Z"), content: "周期之后的工作不可混入" },
  ].map((r) => ({ ...r, organizationId: employee.organizationId, membershipId: employee.membershipId,
    timezone: "UTC", source: "manual" as const, grossSeconds: 3600, netSeconds: 3600,
    submissionStatus: "submitted" as const, approvalStatus: "approved" as const })));
  const claim = await expense.create(employee, { title: "九月交通报销", description: "客户现场交通费", expenseDate: "2026-09-03", amount: "128.35", currency: "CNY" });
  await evidence.createReference(employee, claim.id, { kind: "text", textContent: "交通凭证", visibility: "management_only" });
  const pending = await expense.act(employee, claim.id, { action: "submit", expectedVersion: claim.version });
  await expense.act(reviewer, claim.id, { action: "approve", expectedVersion: pending.version, payPeriodId: period.id });
  await db.insert(payrollAdjustments).values({ organizationId: employee.organizationId, membershipId: employee.membershipId, payPeriodId: period.id, amount: "-5", currency: "CNY", reason: "已确认扣减", createdBy: reviewer.membershipId, approvedBy: reviewer.membershipId, approvedAt: new Date() });
  const run = await payroll.calculate(reviewer, period.id);
  const preview = await new PayrollHandoffService(db).preview(reviewer, run.id);
  expect(preview.rows.find((r) => r.membershipId === employee.membershipId)?.amounts).toEqual({ wages: "100.000000", bonus: "0.000000", subsidies: "30.000000", reimbursements: "128.350000", other: "-5.000000" });
  const captured = await capturePayrollWorkbook(db, reviewer, preview, "九月.csv");
  const book = new ExcelJS.Workbook(); await book.xlsx.load(Buffer.from(captured.workbookBase64, "base64") as unknown as Parameters<typeof book.xlsx.load>[0]);
  expect(book.worksheets.map((sheet) => sheet.name)).toEqual([
    "薪资总览", "周期工作记录", "工资组成", "报销明细",
  ]);
  const sheet = book.getWorksheet("薪资总览")!;
  const column = (name: string) => { let found = 0; sheet.getRow(1).eachCell((cell, index) => { if (cell.value === name) found = index; }); expect(found).toBeGreaterThan(0); return found; };
  const value = (name: string) => sheet.getCell(2, column(name)).value;
  expect(value("工作工资")).toBe("100.00"); expect(value("补贴")).toBe("30.00");
  expect(value("已批准报销")).toBe("128.35"); expect(value("其他调整")).toBe("-5.00");
  expect(value("最终金额")).toBe("253.35"); expect(value("薪资周期")).toBe("九月");
  expect(JSON.stringify(book.getWorksheet("周期工作记录")!.getSheetValues())).toContain("九月完整工作提交单");
  expect(JSON.stringify(sheet.getSheetValues())).not.toContain("九月完整工作提交单");
  expect(captured.workRowCount).toBe(1);
  expect(JSON.stringify(book.getWorksheet("周期工作记录")!.getSheetValues())).not.toContain("周期之前");
  expect(JSON.stringify(book.getWorksheet("周期工作记录")!.getSheetValues())).not.toContain("周期之后");
  expect(JSON.stringify(book.getWorksheet("报销明细")!.getSheetValues())).toContain("九月交通报销");
});

const afterWindow = () => new Date(Date.now()+16*60_000);
function reviewConfig(){
  return loadServerConfig({NODE_ENV:"test",SESSION_SECRET:"review-test-secret-with-at-least-32-characters",
    DATABASE_URL:"postgresql://test:test@localhost/test",AI_ENABLED:"true",AI_MODEL:"test-model",
    S3_BUCKET:"test-only",S3_ACCESS_KEY_ID:"test-only",S3_SECRET_ACCESS_KEY:"test-only",
    AI_API_KEY:"test-only",AI_API_BASE_URL:"https://model.example.test/v1"});
}
async function submitWork({employee,db,evidence}:Awaited<ReturnType<typeof fixture>>,hour:number){
  const startAt=new Date("2026-09-08T0"+hour+":00Z");
  const [draft]=await db.insert(workSessions).values({organizationId:employee.organizationId,membershipId:employee.membershipId,
    startAt,endAt:new Date(+startAt+3600000),timezone:"UTC",grossSeconds:3600,netSeconds:3600,source:"manual",
    content:"完成联调 "+hour,result:"",visibility:"management_only"}).returning();
  await evidence.createReference(employee,draft!.id,{kind:"text",textContent:"联调已完成并提交结果",visibility:"management_only"});
  await evidence.createReference(employee,draft!.id,{kind:"text",textContent:"绝不发送私密草稿",visibility:"private"});
  return new WorkSessionService(db).submit(employee,draft!.id,draft!.version);
}
function indexedDecision(packet: { materials: {parts: {excerpts:{ref:string;text:string}[]}[]}[] },
  decision: string, explanation: string, bill: Record<string, string> | null = null, excerpt?: string) {
  const supports = packet.materials.map(m => m.parts.flatMap(p => p.excerpts)
    .find(entry => !excerpt || entry.text.includes(excerpt))?.ref ?? "M99.9");
  return JSON.stringify({ claimRef:"C1", supports, unknown:[], contradicts:[], decision,
    workload:"consistent", explanation, nextStep:"", alternative:"可核对本次交付", bill });
}
function fakeModel(onSend:(content:string)=>void,quote="联调已完成"):typeof fetch{
  return async(_url,init)=>{
    const prompt=JSON.parse(String(init!.body)).messages[1].content;
    onSend(prompt);
    const content=indexedDecision(JSON.parse(prompt), "missing_result", "联调材料已读取，工作结果栏为空", null, quote);
    return Response.json({id:"local",choices:[{message:{role:"assistant",content},finish_reason:"stop"}],usage:{prompt_tokens:120,completion_tokens:60,total_tokens:180}});
  };
}
it("checks two independent readings, excludes private evidence and lets a human correct just the current version",async()=>{
  const fx=await fixture(),{db,reviewer,employee}=fx;
  await db.insert(reviewPolicies).values({organizationId:employee.organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",rollout:100,requireResult:true,returnMissing:true}});
  const work=await submitWork(fx,7);
  const calls:string[]=[];
  const engine=new ReviewEngine(db,reviewConfig(),fakeModel(v=>calls.push(v)));
  await engine.tick();
  expect(calls).toHaveLength(0);
  expect(await db.select().from(reviewCases)).toMatchObject([{state:"queued",attempts:0}]);
  const due = new ReviewEngine(db,reviewConfig(),fakeModel(v=>calls.push(v)),afterWindow);
  await Promise.all([due.tick(),due.tick()]);
  const [returned]=await db.select().from(reviewCases);
  expect(returned,JSON.stringify(returned)).toMatchObject({state:"returned",round:1,attempts:1});
  expect(calls).toHaveLength(2);
  expect(calls.join("")).not.toContain("绝不发送私密草稿");
  expect(await db.select().from(reviewUsage)).toMatchObject([{input:120,output:60},{input:120,output:60}]);
  expect(await db.select().from(notifications)).toMatchObject([{title:"缺少工作结果",readAt:null}]);
  expect(await hasGrace(db,employee.organizationId,work.id,work.startAt,work.endAt)).toBe(true);
  expect(await hasGrace(db,employee.organizationId,work.id,new Date(+work.startAt-1),work.endAt)).toBe(false);
  const human:AuthContext={...reviewer,grants:[{permission:"work.review",scopeKind:"organization",scopeId:null}]};
  const overturn=()=>new ApprovalService(db).decide(human,returned!.requestId!,"approved","已核对交付",{restore:true,expectedVersion:work.version+1});
  await overturn();
  await expect(overturn()).rejects.toThrow();
  expect(await db.select().from(workSessions)).toMatchObject([{approvalStatus:"approved",submissionStatus:"submitted"}]);
  const messages=await db.select().from(notifications);
  expect(messages.filter(n=>!n.handledAt)).toMatchObject([{title:"审批结果更正"}]);
  expect(await db.select().from(approvalRequests)).toHaveLength(1);
});
it("keeps a gateway 504 out of employee corrections and backs off without approving the work", async () => {
  const fx = await fixture(), { db, employee, reviewer } = fx;
  await db.insert(reviewPolicies).values({
    organizationId: employee.organizationId, membershipId: reviewer.membershipId, generation: 1,
    policy: { mode: "active", rollout: 100, requireResult: true, returnMissing: true },
  });
  await submitWork(fx, 7);
  let now = +afterWindow(), calls = 0;
  const engine = new ReviewEngine(db, reviewConfig(), async () => {
    calls++;
    return new Response("untrusted upstream detail", { status: 504 });
  }, () => new Date(now));
  for (const delay of [30000, 60000]) {
    await engine.tick();
    const [row] = await db.select().from(reviewCases);
    expect(row).toMatchObject({ state: "queued", decision: null,
      facts: { reviewFinishedAt: null, retryAt: new Date(now + delay).toISOString() } });
    expect(row?.reason).toContain("504");
    now += delay - 1;
    const before = calls;
    await engine.tick();
    expect(calls).toBe(before);
    now++;
  }
  await engine.tick();
  expect(calls).toBe(3);
  expect(await db.select().from(reviewCases)).toMatchObject([
    { state: "queued", decision: null, attempts: 3,
      facts: { serviceIncident: true, retryAt: new Date(now + 300000).toISOString() } },
  ]);
  expect(await db.select().from(workSessions)).toMatchObject([{ approvalStatus: "pending_review" }]);
  expect(await db.select().from(notifications)).toHaveLength(0);
  const retry = new ReviewEngine(db, reviewConfig(), fakeModel(() => { calls++; }), () => new Date(now));
  now += 299999;
  await retry.tick();
  expect(calls).toBe(3);
  now++;
  await Promise.all([retry.tick(), retry.tick()]);
  expect(calls).toBe(5);
  expect(await db.select().from(reviewCases)).toMatchObject([
    { state: "returned", decision: "returned", attempts: 4, facts: { serviceIncident: false, retryAt: null } },
  ]);
  expect(await db.select().from(notifications)).toHaveLength(1);
});
it("falls back on fabricated citations and on a hard budget, without writing any decision",async()=>{
  const fx=await fixture(),{db,employee,reviewer}=fx;
  await db.insert(reviewPolicies).values({organizationId:employee.organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",rollout:100,approve:true,requireResult:true,returnMissing:true,dailyCalls:1}});
  await submitWork(fx,4);
  const calls:string[]=[];
  const engine=new ReviewEngine(db,reviewConfig(),fakeModel(v=>calls.push(v),"根本不存在"),afterWindow);
  await engine.tick();
  await submitWork(fx,7);await engine.tick();
  expect(calls).toHaveLength(1);
  const cases=await db.select().from(reviewCases);
  expect(cases.every(c=>c.state==="queued" && c.decision===null && !!(c.facts as {retryAt?: string}).retryAt)).toBe(true);
  expect(cases.some(c=>c.reason?.includes("预算"))).toBe(true);
  expect((await db.select().from(workSessions)).every(w=>w.approvalStatus==="pending_review")).toBe(true);
  expect(await db.select().from(notifications)).toHaveLength(0);
});
it.each([true, false])("repairs a malformed packet once without replaying evidence; repair succeeds=%s", async success => {
  const fx = await fixture(), { db, employee, reviewer } = fx;
  await db.insert(reviewPolicies).values({organizationId:employee.organizationId, membershipId:reviewer.membershipId,
    generation:1, policy:{mode:"active",rollout:100,requireResult:true,returnMissing:true}});
  await submitWork(fx, 4);
  const calls: string[] = [], systems: string[] = [];
  const model: typeof fetch = async (_url, init) => {
    const [system, question] = JSON.parse(String(init!.body)).messages;
    calls.push(question.content);
    systems.push(system.content);
    const content = success && calls.length > 1
      ? indexedDecision(JSON.parse(question.content), "missing_result", "联调已完成，但缺少结果栏")
      : JSON.stringify({ supports: [{decision: "override", text: "DO_NOT_ECHO"}] });
    return Response.json({choices:[{message:{content},finish_reason:"stop"}],usage:{prompt_tokens:120,completion_tokens:32}});
  };
  await new ReviewEngine(db, reviewConfig(), model, afterWindow).tick();
  const [row] = await db.select().from(reviewCases);
  expect(calls).toHaveLength(success ? 3 : 2);
  expect(calls[1]).toBe(calls[0]);
  expect(systems[1]).toContain("校验");
  expect(systems[1]).not.toContain("DO_NOT_ECHO");
  expect(row?.reason).not.toContain("DO_NOT_ECHO");
  const usage = await db.select().from(reviewUsage);
  expect(usage.filter(t => t.purpose === "repair")).toHaveLength(1);
  expect(row).toMatchObject(success ? {state:"returned",attempts:1} :
    {state:"queued",decision:null,attempts:1,facts:{serviceIncident:true,retryAt:expect.any(String)}});
  if (!success) {
    expect(await db.select().from(notifications)).toHaveLength(0);
    expect(row?.reason).toContain("字段不符合");
  }
});

it("returns a claim for revision, rejects stale overrides and posts the corrected amount only once",async()=>{
  const {db,expense,employee,reviewer,evidence,period}=await fixture();
  const input={title:"交通凭证",description:"测试行程",expenseDate:"2026-09-08",amount:"28.50",currency:"CNY"};
  const claim=await expense.create(employee,input);
  await evidence.createReference(employee,claim.id,{kind:"text",textContent:"发票号 TEST-101 金额 27.50",visibility:"management_only"});
  const act=(action:"submit"|"approve"|"return"|"overturn",expectedVersion:number)=>expense.act(action==="submit"?employee:reviewer,claim.id,
    {action,expectedVersion,note:"核对金额",payPeriodId:period.id});
  await act("submit",1);await act("return",2);
  await expect(expense.revise(reviewer,claim.id,3,input)).rejects.toThrow();
  await expense.revise(employee,claim.id,3,{...input,amount:"27.50"});
  await expect(act("overturn",3)).rejects.toThrow();
  await act("submit",4);
  await act("approve",5);
  await expect(act("approve",5)).rejects.toThrow();
  expect(await db.select().from(payrollAdjustments)).toMatchObject([{amount:"27.500000"}]);
  expect((await db.select().from(notifications)).filter(n=>!n.handledAt)).toMatchObject([{title:"报销复审已通过"}]);
  expect((await db.select().from(reviewCases)).map(c=>c.round).sort()).toEqual([1,2]);
});
it("restores a returned work request to a new human-only request and prevents the old request from winning a race",async()=>{
  const fx=await fixture(),{db,reviewer}=fx;
  const work=await submitWork(fx,4);
  const [request]=await db.select().from(approvalRequests);
  const human:AuthContext={...reviewer,grants:[{permission:"work.review",scopeKind:"organization",scopeId:null}]};
  const service=new ApprovalService(db);
  await service.decide(human,request!.id,"returned","请明确结果");
  await service.decide(human,request!.id,"returned","原件已齐",{restore:true,resume:true,expectedVersion:work.version+1});
  await expect(service.decide(human,request!.id,"approved","已确认",{restore:true,expectedVersion:work.version+1})).rejects.toThrow();
  expect((await db.select().from(approvalRequests)).map(r=>r.status).sort()).toEqual(["cancelled","pending"]);
  expect((await db.select().from(reviewCases)).map(r=>r.state).sort()).toEqual(["manual","restored"]);
  expect((await db.select().from(notifications)).filter(n=>!n.handledAt)).toMatchObject([{title:"退回已撤销"}]);
});
it("requires all receipt amounts to be independently labelled in the same original",()=>{
  const bill={invoice:"1234567890",date:"2026-09-08",currency:"CNY",total:"89",refund:"0",allocated:"0"};
  const text="发票号：1234567890；日期：2026-09-08；币种：CNY；总额：89";
  expect(matchesReceipt(text,bill)).toBe(false);
  expect(matchesReceipt(text+"；退款：0；已分摊：0",bill)).toBe(true);
  expect(matchesReceipt(text+"；退款：0；已分摊：0；总额：89",bill)).toBe(false);
});

async function checkedDocument(db:Database,employee:AuthContext,entityType:"work_session"|"reimbursement",entityId:string,text:string,projectIds:string[]=[]){
  const sha256=digest(text);
  const [proof]=await db.insert(attachments).values({organizationId:employee.organizationId,
    uploadedBy:employee.membershipId,kind:"file",status:"available",visibility:"management_only",sha256,
    sizeBytes:256,originalName:"source.pdf",mimeType:"application/pdf",objectKey:"review-tests/"+entityId}).returning();
  await db.insert(attachmentLinks).values({attachmentId:proof!.id,createdBy:employee.membershipId,entityType,entityId});
  const parts=[{at:"p1",text}];
  await db.insert(evidenceReadings).values({organizationId:employee.organizationId,expires:new Date(Date.now()+600000),
    key:digest(["v2",proof!.id,proof!.version,sha256,proof!.visibility,employee.membershipId,projectIds]),
    reading:{id:proof!.id,version:proof!.version,source:"附件正文或识别结果",weak:false,parts,fingerprint:digest(parts)}});
}
function supported(beforeReply:()=>Promise<void>,bill:Record<string,string>|null=null):typeof fetch{
  return async(_url,init)=>{
    const body=JSON.parse(JSON.parse(String(init!.body)).messages[1].content);
    await beforeReply();
    const content=indexedDecision(body, "supported", "逐项核对了原件与申报", bill);
    return Response.json({id:"local",choices:[{message:{role:"assistant",content},finish_reason:"stop"}],usage:{prompt_tokens:120,completion_tokens:60,total_tokens:180}});
  };
}
it.each(["active","shadow","stop","race"] as const)("allows only the live, current decision with matching evidence and no intervening change (%s)",async mode=>{
  const {db,employee,reviewer}=await fixture();
  const organizationId=employee.organizationId,membershipId=employee.membershipId;
  await db.insert(reviewPolicies).values({organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:mode==="shadow"?"shadow":"active",approve:true,rollout:100}});
  const [work]=await db.insert(workSessions).values({organizationId,membershipId,startAt:new Date("2026-09-08T04:00Z"),
    endAt:new Date("2026-09-08T05:00Z"),timezone:"UTC",grossSeconds:3600,netSeconds:3600,source:"manual",content:"订单搜索表单联调与回归",
    result:"空输入提示已经显示",visibility:"management_only"}).returning();
  await checkedDocument(db,employee,"work_session",work!.id,"订单搜索表单联调与回归，空输入提示已经显示");
  await new WorkSessionService(db).submit(employee,work!.id,work!.version);
  const engine=new ReviewEngine(db,reviewConfig(),supported(async()=>{
    if(mode==="stop")await db.insert(reviewPolicies).values({organizationId,membershipId:reviewer.membershipId,generation:2,policy:{mode:"off"}});
    if(mode==="race")await db.insert(workSessions).values({organizationId,membershipId,startAt:new Date("2026-09-08T05:00Z"),
      endAt:new Date("2026-09-08T06:00Z"),timezone:"UTC",grossSeconds:3600,netSeconds:3600,source:"manual",
      approvalStatus:"approved",submissionStatus:"submitted",content:"紧邻的新工作",visibility:"management_only"});
  }),afterWindow);
  await engine.tick();
  const [event]=await db.select().from(reviewCases);
  expect(event!.facts).toMatchObject({reviewStartedAt:expect.any(String),reviewFinishedAt:expect.any(String)});
  expect(event,JSON.stringify(event)).toMatchObject({state:mode==="active"?"approved":mode==="shadow"?"shadow":"manual"});
  expect(await db.select().from(workSessions).where(eq(workSessions.id,work!.id))).toMatchObject([{approvalStatus:mode==="active"?"approved":"pending_review"}]);
  expect(await db.select().from(notifications)).toHaveLength(0);
});
it("requires an open authorised period and two matching original readings to account for one reimbursement",async()=>{
  const {db,employee,reviewer,expense,period}=await fixture();
  const organizationId=employee.organizationId;
  await db.insert(reviewPolicies).values({organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",rollout:100,expense:true,expenseCategory:"交通",periodId:period.id,expenseLimit:"50"}});
  const bill={invoice:"TR48278",date:"2026-09-08",total:"40.55",refund:"10.00",allocated:"0.55",currency:"CNY"};
  for(let i=0;i<2;i++){
    const claim=await expense.create(employee,{title:"【交通】差旅",description:"现场办理",amount:"30.00",expenseDate:bill.date,currency:bill.currency});
    await checkedDocument(db,employee,"reimbursement",claim.id,"发票号：TR48278；日期：2026-09-08；总额：40.55；退款：10.00；已分摊：0.55；币种：CNY；行程 "+i);
    await expense.act(employee,claim.id,{action:"submit",expectedVersion:claim.version});
    await new ReviewEngine(db,reviewConfig(),supported(async()=>{},bill),afterWindow).tick();
    const [event]=await db.select().from(reviewCases).where(eq(reviewCases.entityId,claim.id));
    expect(event,JSON.stringify(event)).toMatchObject({state:i?"manual":"approved"});
  }
  expect(await db.select().from(reviewUsage)).toHaveLength(4);
  expect(await db.select().from(payrollAdjustments)).toMatchObject([{amount:"30.000000",approvedBy:null,automationCaseId:expect.any(String)}]);
});

it("honors a 60-minute personal review window and spends nothing if a manager approves first",async()=>{
  const fx=await fixture(),{db,employee,reviewer}=fx;
  await db.insert(reviewPolicies).values({organizationId:employee.organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",rollout:100,approve:true,delayMinutes:60}});
  const work=await submitWork(fx,7);
  const [review]=await db.select().from(reviewCases);
  expect(+review!.eligibleAt! - +review!.createdAt).toBeGreaterThanOrEqual(3599000);
  const calls:string[]=[];
  const run=(minutes:number)=>new ReviewEngine(db,reviewConfig(),fakeModel(v=>calls.push(v)),()=>new Date(+review!.createdAt+minutes*60000)).tick();
  await run(59);
  const human:AuthContext={...reviewer,grants:[{permission:"work.review",scopeKind:"organization",scopeId:null}]};
  await new ApprovalService(db).decide(human,review!.requestId!,"approved","本人已核验",{expectedVersion:work.version});
  await run(62);
  expect(calls).toHaveLength(0);
  expect(await db.select().from(reviewCases)).toMatchObject([{state:"approved",attempts:0}]);
  expect(await db.select().from(notifications)).toHaveLength(0);
});
it("inspects a content-only report and never auto-passes it even if the provider endorses the claim",async()=>{
  const fx=await fixture(),{db,employee,reviewer}=fx;
  const organizationId=employee.organizationId,membershipId=employee.membershipId;
  await db.insert(reviewPolicies).values({organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",approve:true,rollout:100}});
  const [work]=await db.insert(workSessions).values({organizationId,membershipId,startAt:new Date("2026-09-08T04:00Z"),
    endAt:new Date("2026-09-08T05:00Z"),timezone:"UTC",grossSeconds:3600,netSeconds:3600,source:"manual",
    content:"订单搜索表单联调",result:"空输入提示已经显示",visibility:"management_only"}).returning();
  await new WorkSessionService(db).submit(employee,work!.id,work!.version);
  const model:typeof fetch=async(_url,init)=>{
    const packet=JSON.parse(JSON.parse(String(init!.body)).messages[1].content);
    const content=indexedDecision(packet, "supported", "本人陈述包含搜索表单联调");
    return Response.json({choices:[{message:{content},finish_reason:"stop"}]});
  };
  await new ReviewEngine(db,reviewConfig(),model,afterWindow).tick();
  const [row]=await db.select().from(reviewCases);
  expect(row).toMatchObject({state:"manual",decision:"manual",facts:{read:0,evidenceLog:[{source:"申报正文"}]}});
  expect(row?.reason).toContain("缺少独立材料");
});

it("returns a verified first-round overclaim without accounting it and allows a manager to correct the decision",async()=>{
  const {db,employee,reviewer,expense,period}=await fixture();
  const organizationId=employee.organizationId;
  await db.insert(reviewPolicies).values({organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",rollout:100,expense:true,returnOverclaim:true,expenseCategory:"交通",periodId:period.id,expenseLimit:"50"}});
  const bill={invoice:"TR48280",date:"2026-09-08",total:"40.55",refund:"10.00",allocated:"0.55",currency:"CNY"};
  const claim=await expense.create(employee,{title:"【交通】差旅",description:"现场办理",amount:"30.01",expenseDate:bill.date,currency:bill.currency});
  await checkedDocument(db,employee,"reimbursement",claim.id,"发票号：TR48280；日期：2026-09-08；总额：40.55；退款：10.00；已分摊：0.55；币种：CNY");
  const submitted=await expense.act(employee,claim.id,{action:"submit",expectedVersion:claim.version});
  await new ReviewEngine(db,reviewConfig(),supported(async()=>{},bill),afterWindow).tick();
  const [row]=await db.select().from(reviewCases);
  expect(row).toMatchObject({state:"returned",decision:"returned",facts:{reconciliation:{balance:"30.00",difference:"0.01"}}});
  expect(await db.select().from(payrollAdjustments)).toHaveLength(0);
  const restored=await expense.act(reviewer,claim.id,{action:"restore",expectedVersion:submitted.version+1,note:"转交人工核验"});
  expect(restored.status).toBe("pending");
  expect(await db.select().from(payrollAdjustments)).toHaveLength(0);
});

it("recovers a legacy queue once and observes each submitted minute across two reviewers", async () => {
  const fx = await fixture(), { db, reviewer, employee } = fx;
  const org = employee.organizationId;
  const older = await submitWork(fx, 4);
  const newer = await submitWork(fx, 7);
  const now = Date.now() + 1000;
  await db.delete(reviewCases).where(eq(reviewCases.entityId, older.id));
  await db.update(workSessions).set({submittedAt: new Date(now - 3600000)}).where(eq(workSessions.id, older.id));
  await db.update(workSessions).set({submittedAt: new Date(now - 3500000)}).where(eq(workSessions.id, newer.id));
  await db.insert(reviewPolicies).values({organizationId:org,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",delayMinutes:60,rollout:100,requireResult:true,returnMissing:true}});
  let time = now;
  const calls: string[] = [];
  const engine = () => new ReviewEngine(db, reviewConfig(), fakeModel(v=>calls.push(v)), () => new Date(time));
  await Promise.all([engine().tick(), engine().tick()]);
  const rows = await db.select().from(reviewCases);
  expect(rows).toHaveLength(2);
  expect(rows.find(r=>r.entityId===older.id)).toMatchObject({state:"returned",attempts:1,eligibleAt:new Date(now)});
  expect(rows.find(r=>r.entityId===newer.id)).toMatchObject({state:"queued",attempts:0,eligibleAt:new Date(now+100000)});
  expect(calls).toHaveLength(2);
  time += 99999;
  await engine().tick();
  expect(calls).toHaveLength(2);
  time++;
  await engine().tick();
  expect(calls).toHaveLength(4);
  expect((await db.select().from(reviewCases)).every(r=>r.state==="returned" && r.attempts===1)).toBe(true);
});

it.each(["legacy", "citation", "schema","v9","thin"] as const)("rechecks %s once, follows tool calls and binds the discovered proof to the original pending request", async category => {
  const { db, employee, reviewer } = await fixture();
  const thin = category === "thin";
  const migrated = thin || category === "v9";
  const { organizationId: org, membershipId: member } = employee;
  const tenant = { org, repo: "company/authorized", installation: "123", repositoryId: 42 };
  const sha = "abcd".repeat(10);
  const title = "订单搜索表单联调，空输入提示已经显示";
  const when = "2026-09-08T04:21:01Z";
  const entry = { sha, author: { login: "alice", id: 201 },
    commit: { message: title, author: { date: when }, committer: { date: when } } };
  await db.insert(reviewPolicies).values({ organizationId: org, membershipId: reviewer.membershipId,
    generation: 1, policy: { mode: "active", external: true, approve: true, rollout: 100, contextTokens: 100000 } });
  const [work] = await db.insert(workSessions).values({organizationId: org, membershipId: member,
    startAt: new Date("2026-09-08T04:00Z"), endAt: new Date(thin?"2026-09-08T10:00Z":"2026-09-08T05:00Z"), timezone:"UTC",
    grossSeconds:thin?21600:3600,netSeconds:thin?21600:3600,source:"manual",content:"订单搜索表单联调",result:"空输入提示已经显示",visibility:"management_only"}).returning();
  await new WorkSessionService(db).submit(employee, work!.id, work!.version);
  const [original] = await db.select().from(reviewCases);
  await db.update(reviewCases).set({ state:"manual", decision:migrated || category === "legacy" ? "manual" : null, attempts:1,
    reason:category === "citation" ? "引用位置、主张或材料覆盖无法核实" : "原先未检索到",
    facts: { ...original!.facts as object, referenceVersion:migrated?1:undefined, prompt:migrated ? "review-v9-materials" : category === "legacy" ? "review-v5-work-history" : "review-v7-explained",
      serviceIncident:category === "schema", explanationVersion: category === "legacy" ? undefined : 1, reviewFinishedAt:new Date().toISOString() } });
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  vi.stubEnv("REVIEW_GITHUB_TENANT", JSON.stringify(tenant));
  vi.stubEnv("REVIEW_GITHUB_INSTALLATIONS", JSON.stringify([{ org, installation: "123" }]));
  vi.stubEnv("REVIEW_GITHUB_BINDINGS", JSON.stringify([{ ...tenant, project:org, accounts:{[member]:"alice"}, accountIds:{[member]:201} }]));
  vi.stubEnv("REVIEW_GITHUB_APP_ID", "1234");
  vi.stubEnv("REVIEW_GITHUB_KEY_PATH", "");
  vi.stubEnv("REVIEW_GITHUB_APP_KEY_BASE64", Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"));
  const observed: string[] = [];
  const api = vi.fn(async (url: string) => {
    const u = new URL(url);
    observed.push(u.pathname);
    if (u.pathname.endsWith("/access_tokens")) return Response.json({token:"mock-credential",permissions:{contents:"read",checks:"read"}});
    if (u.pathname.endsWith("/company/authorized")) return Response.json({id:42,full_name:tenant.repo,private:true,archived:false,disabled:false});
    if (u.pathname.endsWith("/branches")) return Response.json([{name:"main",commit:{sha}},{name:"feature/form",commit:{sha}}]);
    if (u.pathname.endsWith("/commits") && u.searchParams.get("author")==="alice") return Response.json([entry]);
    if (u.pathname.endsWith("/check-runs")) return Response.json({total_count:1,check_runs:[{conclusion:"success"}]});
    if (u.pathname.endsWith("/"+sha)) return Response.json({...entry,files:[{filename:"orders.ts",patch:"+订单搜索 SECRET_SOURCE",status:"modified",additions:1,deletions:0}]});
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch", api);
  const bodies: string[] = [];
  const model: typeof fetch = async (_url, init) => {
    const body = String(init!.body);
    bodies.push(body);
    const { tools, messages } = JSON.parse(body);
    const step = bodies.length;
    const call = (name: string) => ({id:"step"+step,type:"function",function:{name,arguments:"{}"}});
    if (tools) {
      const tool_calls = step === 1 ? [call("find_my_github_commits")] : step === 2 ? [call("inspect_commit_changes")] : [];
      return Response.json({ choices:[{message:{tool_calls}}], usage:{prompt_tokens:30,completion_tokens:10} });
    }
    const content=indexedDecision(JSON.parse(messages[1].content), "supported", "订单搜索表单的空输入提示已在改动中定位", null, title);
    return Response.json({choices:[{message:{content},finish_reason:"stop"}],usage:{prompt_tokens:500,completion_tokens:120}});
  };
  try {
    const engine = () => new ReviewEngine(db, reviewConfig(), model, afterWindow);
    await Promise.all(Array.from({length: 6}, () => engine().tick()));
    await engine().tick();
    const [row] = await db.select().from(reviewCases);
    if(thin){
      expect(row).toMatchObject({id:original!.id,state:"manual",attempts:1,
        facts:{workloadVersion:10,investigation:{github:{pace:{thin:true,substantiveCommits:1,lines:1}}}}});
      expect(row?.reason).toMatch(/投入|申报|改动/);
      expect(await db.select().from(workSessions)).toMatchObject([{id:work!.id,approvalStatus:"pending_review"}]);
      await engine().tick();
      expect(await db.select().from(reviewCases)).toMatchObject([{state:"manual",attempts:1}]);
      return;
    }
    expect(row, JSON.stringify(row)).toMatchObject({ id: original!.id, state:"approved", decision:"approved", attempts:1,
      facts:{ previousAssessment:{reason:category === "citation" ? "引用位置、主张或材料覆盖无法核实" : "原先未检索到"}, investigation: {
        github:{ count:1, inspected:1, branchCount:2, complete:true },
        tools:[{tool:"find_my_github_commits",via:"model"},{tool:"inspect_commit_changes",via:"model"}] } } });
    expect(observed.filter(p=>p.endsWith("/commits"))).toHaveLength(1);
    expect(bodies.join("")).not.toMatch(/SECRET_SOURCE|mock-credential/);
    expect(JSON.parse(bodies[1]!).messages.at(-1)).toMatchObject({role:"tool", tool_call_id:"step1"});
    expect(await db.select().from(reviewUsage)).toHaveLength(4);
    expect(await db.select().from(approvalRequests)).toHaveLength(1);
    expect(await db.select().from(workSessions)).toMatchObject([{id:work!.id,approvalStatus:"approved"}]);
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
}, 30000);

it.each([0.98, 0.52])("uses the submitted screenshot without a repository and verifies both cited lines, OCR=%s", async score => {
  const { db, employee, reviewer } = await fixture();
  const { organizationId, membershipId } = employee;
  await db.insert(reviewPolicies).values({ organizationId, membershipId:reviewer.membershipId, generation:1,
    policy:{mode:"active", rollout:100, external:true, approve:true, requireResult:true, returnMissing:true} });
  const [work] = await db.insert(workSessions).values({organizationId,membershipId,startAt:new Date("2026-09-08T04:00Z"),
    endAt:new Date("2026-09-08T05:00Z"),timezone:"UTC",grossSeconds:3600,netSeconds:3600,source:"manual",
    content:"订单搜索表单前端联调",result:"空输入提示已经显示",visibility:"management_only"}).returning();
  await checkedDocument(db, employee, "work_session", work!.id, "界面联调截图");
  const [proof] = await db.select().from(attachments);
  const parts = ["订单搜索表单", "空输入提示已经显示"].map(text => ({ at: "image", text, score }));
  await db.update(evidenceReadings).set({reading:{ id:proof!.id, version:proof!.version, source:"附件正文或识别结果",
    weak:true, parts, fingerprint:digest(parts) }});
  await new WorkSessionService(db).submit(employee,work!.id,work!.version);
  const tools:string[] = [], scopes:string[] = [];
  const model:typeof fetch = async (_url, init) => {
    const packet = JSON.parse(String(init!.body));
    if (packet.tools) {
      tools.push(...packet.tools.map((t:{function:{name:string}}) => t.function.name));
      return Response.json({choices:[{message:{tool_calls:[]}}]});
    }
    const parsed = JSON.parse(packet.messages[1].content);
    scopes.push(parsed.facts.investigation.scope);
    const content = JSON.stringify({...JSON.parse(indexedDecision(parsed,"supported","订单搜索表单出现了空输入提示")),
      supports:["M1.1","M1.2"]});
    return Response.json({choices:[{message:{content},finish_reason:"stop"}],usage:{prompt_tokens:50,completion_tokens:12}});
  };
  await new ReviewEngine(db,reviewConfig(),model,afterWindow).tick();
  expect(tools).toContain("search_evidence");
  expect(tools).not.toContain("find_my_github_commits");
  expect(scopes).toEqual(["submitted","submitted"]);
  const [event]=await db.select().from(reviewCases);
  expect(event,JSON.stringify(event)).toMatchObject({state:score>0.9?"approved":"manual"});
  expect(event!.reason).not.toMatch(/分支|GitHub/i);
});

it.each([true,false])("rechecks a missed execution record once and requires actual feedback, present=%s", async measured => {
  const { db, employee, reviewer } = await fixture();
  const { organizationId, membershipId } = employee;
  await db.insert(reviewPolicies).values({organizationId,membershipId:reviewer.membershipId,generation:1,
    policy:{mode:"active",rollout:100,approve:true,requireResult:true,returnMissing:true}});
  const [work] = await db.insert(workSessions).values({organizationId,membershipId,startAt:new Date("2026-09-08T04:00Z"),
    endAt:new Date("2026-09-08T05:00Z"),timezone:"UTC",grossSeconds:3600,netSeconds:3600,source:"manual",
    content:"排查订单导出字段错位",result:"订单导出表头顺序已修正",visibility:"management_only"}).returning();
  await checkedDocument(db, employee, "work_session", work!.id, "订单导出回归记录");
  const [proof] = await db.select().from(attachments);
  const parts = ["订单导出调整前：空值时会错位", "订单导出调整后：列按字段名映射",
    measured ? "订单导出回归测试 36/36 通过，空值行列顺序正确" : "计划随后检查所有列的顺序"]
    .map((text,i)=>({ at:"文本第 "+(i+1)+" 段",text }));
  await db.update(evidenceReadings).set({reading:{id:proof!.id,version:proof!.version,source:"附件正文或识别结果",
    weak:true,parts,fingerprint:digest(parts)}});
  await new WorkSessionService(db).submit(employee,work!.id,work!.version);
  const rounds:boolean[]=[];
  const model:typeof fetch=async (_url,init)=>{
    const request=JSON.parse(String(init!.body));
    if(request.tools) return Response.json({choices:[{message:{tool_calls:[]}}]});
    const packet=JSON.parse(request.messages[1].content);
    rounds.push(!!packet.facts.focusedCheck);
    const ids=rounds.length===1?["M1.1"]:["M1.2","M1.3"];
    const content=JSON.stringify({claimRef:"C1",outcome:"verified",workload:"consistent",gapTaskRef:null,
      tasks:[{ref:"T1",status:"supports",reason:"列映射和空值表现可定位",evidence:ids.map(ref=>({ref,status:"supports"}))}],
      background:[],explanation:"按字段名映射后，空值行的表头和列位置一致。",nextStep:""});
    return Response.json({choices:[{message:{content},finish_reason:"stop"}],usage:{prompt_tokens:95,completion_tokens:60}});
  };
  await new ReviewEngine(db,reviewConfig(),model,afterWindow).tick();
  const [event]=await db.select().from(reviewCases);
  expect(event,JSON.stringify(event)).toMatchObject({state:measured?"approved":"manual"});
  expect(rounds).toEqual(measured?[false,false,true]:[false,false]);
  expect(await db.select().from(workSessions)).toMatchObject([{id:work!.id,approvalStatus:measured?"approved":"pending_review"}]);
});

it("returns only the current original when both readers locate swapped results despite a separate effort doubt", async () => {
  const { db, employee, reviewer } = await fixture();
  const { organizationId, membershipId } = employee;
  await db.insert(reviewPolicies).values({organizationId, membershipId:reviewer.membershipId, generation:1,
    policy:{mode:"active",rollout:100,approve:true,returnMissing:true,requireResult:true}});
  const [project] = await db.insert(projects).values({organizationId,createdBy:membershipId,key:"REVIEW",name:"原单测试"}).returning();
  const projectId = project!.id;
  await db.insert(projectMembers).values({projectId,membershipId});
  const [branch] = await db.insert(projectBranches).values({projectId,name:"项目主线",createdBy:membershipId}).returning();
  const [node] = await db.insert(projectNodes).values({projectId,branchId:branch!.id,createdBy:membershipId,title:"交付校验"}).returning();
  const first = "核对导出订单中中文列名的顺序和空字段提示文字";
  const second = "修复搜索页面输入特殊符号后无限加载的问题";
  async function create(hour:number,content:string,result:string) {
    const startAt = new Date(Date.UTC(2026,8,8,hour));
    const [item] = await db.insert(workSessions).values({organizationId,membershipId,startAt,
      endAt:new Date(+startAt+3600000),timezone:"UTC",grossSeconds:3600,netSeconds:3600,
      source:"manual",content,result,visibility:"management_only"}).returning();
    await db.insert(workSessionProjectLinks).values({workSessionId:item!.id,projectId,
      projectNodeId:node!.id,projectBranchId:branch!.id,isPrimary:true});
    await checkedDocument(db,employee,"work_session",item!.id,content+"，已核对页面反馈",[projectId]);
    return new WorkSessionService(db).submit(employee,item!.id,item!.version);
  }
  const target = await create(3,first,second);
  vi.advanceTimersByTime(1000);
  const peer = await create(6,second,first);
  let count = 0;
  const model:typeof fetch = async (_url,init) => {
    const body = JSON.parse(String(init!.body));
    if (body.tools) return Response.json({choices:[{message:{tool_calls:[]}}]});
    const packet = JSON.parse(body.messages[1].content);
    expect(packet.placementFields).toMatchObject({taskRef:["C1"],resultRef:["C2"]});
    const content = JSON.stringify({claimRef:"C1",outcome:"evidence",workload:"uncertain",
      placement:{taskRef:"C1",resultRef:"C2",status:"misplaced"},
      tasks:[{ref:"T1",status:"supports",reason:"导出的中文列名和空字段可见",
        evidence:[{ref:packet.materials[0].parts[0].excerpts[0].ref,status:"supports"}]}],
      explanation:++count === 1 ? "实际核对了导出表，工作结果写的是另一时段的搜索。无法据此确认工作规模与实际投入。" :
        "导出列可核对，结果栏的搜索修复对应另一组工作。因此不能认定本单工作与投入完全相符。",
      nextStep:"请在本单结果栏写回导出表的核对结果。",background:[]});
    return Response.json({choices:[{message:{content},finish_reason:"stop"}],usage:{prompt_tokens:50,completion_tokens:12}});
  };
  await new ReviewEngine(db, reviewConfig(),model,afterWindow).tick();
  const [review] = await db.select().from(reviewCases).where(eq(reviewCases.entityId,target.id));
  expect(review,JSON.stringify(review)).toMatchObject({state:"returned",attempts:1,facts:{correction:"placement",citationProtocol:5}});
  expect(review!.reason).toMatch(/工作结果。.*搜索.*03:00.*06:00.*衔接点/);
  expect(review!.reason).not.toContain("投入完全相符");
  expect(count).toBe(2);
  expect(await db.select().from(reviewCases).where(eq(reviewCases.entityId,peer.id))).toMatchObject([{state:"queued",attempts:0}]);
  expect(await db.select().from(workSessions).where(eq(workSessions.id,peer.id)))
    .toMatchObject([{version:peer.version,approvalStatus:"pending_review",content:second,result:first}]);
  expect(await db.select().from(notifications)).toHaveLength(1);
});

it("does not restart after human approval during provider backoff", async () => {
  const fx = await fixture(), { db, employee, reviewer } = fx;
  await db.insert(reviewPolicies).values({ organizationId:employee.organizationId,membershipId:reviewer.membershipId,
    generation:1,policy:{mode:"active",rollout:100,returnMissing:true,requireResult:true} });
  const work=await submitWork(fx,7);
  let now = +afterWindow();
  const send=vi.fn(async()=>new Response(null,{status:503}));
  const engine=new ReviewEngine(db,reviewConfig(),send,()=>new Date(now));
  await engine.tick();
  const [row]=await db.select().from(reviewCases);
  expect(row!.state).toBe("queued");
  const human:AuthContext={...reviewer,grants:[{permission:"work.review",scopeKind:"organization",scopeId:null}]};
  await new ApprovalService(db).decide(human,row!.requestId!,"approved","人工已核实",{expectedVersion:work.version});
  now+=86400000;
  await engine.tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await db.select().from(reviewCases)).toMatchObject([{state:"approved",facts:{automation:false,retryAt:null}}]);
});

it("resumes only the failed second pass on the original after an adjustable 504 backoff", async()=>{
  const fx=await fixture(),{db,employee,reviewer}=fx;
  await db.insert(reviewPolicies).values({organizationId:employee.organizationId,membershipId:reviewer.membershipId,
    generation:1,policy:{mode:"active",requireResult:true,returnMissing:true,rollout:100,delayMinutes:23,retrySeconds:"47,90"}});
  const work=await submitWork(fx,7);
  let now=+work.submittedAt!+23*60000-1;
  let calls=0;
  const model:typeof fetch=async(...args)=>{
    if(++calls===2)return new Response("not an employee issue",{status:504});
    return fakeModel(()=>{})(...args);
  };
  const engine=new ReviewEngine(db,reviewConfig(),model,()=>new Date(now));
  await engine.tick(); expect(calls).toBe(0);
  now++; await engine.tick();expect(calls).toBe(2);
  const [first]=await db.select().from(reviewCases);
  expect(first).toMatchObject({state:"queued",facts:{retryAt:new Date(now+47000).toISOString()}});
  now+=46999;await engine.tick();expect(calls).toBe(2);
  now++;await engine.tick();
  expect(calls).toBe(3);
  expect(await db.select().from(reviewCases)).toMatchObject([{id:first!.id,state:"returned",attempts:2,
    facts:{progress:{reused:1,packets:2}}}]);
  expect(await db.select().from(notifications)).toHaveLength(1);
});
