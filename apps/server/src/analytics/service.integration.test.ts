import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { Database } from "@workbench/db";
import {
  memberIdentities,
  organizations,
  orgMemberships,
  orgUnits,
  professionalIdentities,
  projectBranches,
  projectMembers,
  projectNodes,
  projects,
  users,
  workSessionProjectLinks,
  workSessions,
  workBreaks,
} from "@workbench/db/schema";

import { ProjectService } from "../projects/service.js";
import { AnalyticsService, type AnalyticsActor } from "./service.js";

const clients: PGlite[] = [];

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

async function seedVisibilityScenario(db: Database) {
  const [organization] = await db
    .insert(organizations)
    .values({ name: "权限隔离组织", timezone: "Asia/Shanghai" })
    .returning();
  const createdUsers = await db
    .insert(users)
    .values([
      { displayName: "普通成员" },
      { displayName: "公开协作者" },
      { displayName: "关闭动态成员" },
    ])
    .returning();
  const memberships = await db
    .insert(orgMemberships)
    .values(
      createdUsers.map((user, index) => ({
        organizationId: organization!.id,
        userId: user.id,
        status: "active" as const,
        positionTitle: ["前端工程师", "产品经理", "财务"][index],
        joinedAt: new Date("2026-01-01T00:00:00.000Z"),
      })),
    )
    .returning();
  const [actor, coworker, hidden] = memberships;
  const [project] = await db
    .insert(projects)
    .values({
      organizationId: organization!.id,
      key: "PRIVACY",
      name: "权限项目",
      status: "active",
      createdBy: actor!.id,
    })
    .returning();
  await db.insert(projectMembers).values([
    { projectId: project!.id, membershipId: actor!.id, role: "member" },
    { projectId: project!.id, membershipId: coworker!.id, role: "member" },
    {
      projectId: project!.id,
      membershipId: hidden!.id,
      role: "member",
      publicActivityVisible: false,
    },
  ]);
  const [branch] = await db
    .insert(projectBranches)
    .values({
      projectId: project!.id,
      name: "主线",
      isDefault: true,
      createdBy: actor!.id,
    })
    .returning();
  const [node] = await db
    .insert(projectNodes)
    .values({
      projectId: project!.id,
      branchId: branch!.id,
      title: "交付节点",
      createdBy: actor!.id,
    })
    .returning();
  const [identity] = await db
    .insert(professionalIdentities)
    .values({
      organizationId: organization!.id,
      name: "产品设计",
      normalizedName: "产品设计",
    })
    .returning();
  await db.insert(memberIdentities).values({
    membershipId: coworker!.id,
    identityId: identity!.id,
    source: "organization",
  });

  const sessionInputs = [
    {
      membershipId: actor!.id,
      content: "本人私密记录",
      visibility: "private" as const,
      startAt: new Date("2026-09-04T00:00:00.000Z"),
      endAt: new Date("2026-09-04T01:00:00.000Z"),
      seconds: 3_600,
    },
    {
      membershipId: actor!.id,
      content: "本人公开记录",
      visibility: "project_visible" as const,
      startAt: new Date("2026-09-04T02:00:00.000Z"),
      endAt: new Date("2026-09-04T02:30:00.000Z"),
      seconds: 1_800,
    },
    {
      membershipId: coworker!.id,
      content: "协作者公开记录",
      visibility: "project_visible" as const,
      startAt: new Date("2026-09-04T03:00:00.000Z"),
      endAt: new Date("2026-09-04T05:00:00.000Z"),
      seconds: 7_200,
    },
    {
      membershipId: coworker!.id,
      content: "协作者私密记录",
      visibility: "private" as const,
      startAt: new Date("2026-09-04T06:00:00.000Z"),
      endAt: new Date("2026-09-04T07:00:00.000Z"),
      seconds: 3_600,
    },
    {
      membershipId: hidden!.id,
      content: "关闭公开动态后的记录",
      visibility: "project_visible" as const,
      startAt: new Date("2026-09-04T08:00:00.000Z"),
      endAt: new Date("2026-09-04T09:00:00.000Z"),
      seconds: 3_600,
    },
  ];
  const sessions = await db
    .insert(workSessions)
    .values(
      sessionInputs.map((input) => ({
        organizationId: organization!.id,
        membershipId: input.membershipId,
        startAt: input.startAt,
        endAt: input.endAt,
        timezone: "Asia/Shanghai",
        grossSeconds: input.seconds,
        netSeconds: input.seconds,
        source: "manual" as const,
        content: input.content,
        result: `${input.content}结果`,
        primaryProjectNodeId: node!.id,
        visibility: input.visibility,
        submissionStatus: "submitted" as const,
      })),
    )
    .returning();
  await db.insert(workSessionProjectLinks).values(
    sessions.map((session) => ({
      workSessionId: session.id,
      projectId: project!.id,
      projectNodeId: node!.id,
      projectBranchId: branch!.id,
      isPrimary: true,
    })),
  );

  const employeeActor: AnalyticsActor = {
    organizationId: organization!.id,
    membershipId: actor!.id,
    grants: [
      {
        permission: "work.view_own",
        scopeKind: "self",
        scopeId: actor!.id,
      },
      {
        permission: "work.view_project_public",
        scopeKind: "organization",
        scopeId: null,
      },
    ],
  };
  const ownerActor: AnalyticsActor = {
    organizationId: organization!.id,
    membershipId: actor!.id,
    grants: [
      {
        permission: "work.view_full_scope",
        scopeKind: "organization",
        scopeId: null,
      },
    ],
  };
  return {
    organization: organization!,
    actor: actor!,
    coworker: coworker!,
    hidden: hidden!,
    project: project!,
    node: node!,
    employeeActor,
    ownerActor,
  };
}

function expectContentOnly(result: Awaited<ReturnType<AnalyticsService["teamActivity"]>>) {
  expect(result.canViewTiming).toBe(false);
  const expectedKeys = ["id", "membershipId", "displayName", "content", "result", "projectName"].sort();
  for (const item of [...result.items, ...result.members.flatMap((member) => member.lastActivity ? [member.lastActivity] : [])]) {
    expect(Object.keys(item).sort()).toEqual(expectedKeys);
  }
  expect(JSON.stringify(result)).not.toMatch(/activityAt|startAt|endAt|createdAt|updatedAt|submittedAt|netSeconds|grossSeconds|hasFullTiming/);
}

describe("analytics and project work visibility", () => {
  it("keeps employee analytics strictly on the employee's own fact rows", async () => {
    const db = await createTestDatabase();
    const seeded = await seedVisibilityScenario(db);
    const summary = await new AnalyticsService(db).summary(
      seeded.employeeActor,
      new Date("2026-09-03T16:00:00.000Z"),
      new Date("2026-09-05T16:00:00.000Z"),
    );

    expect(summary.totals).toMatchObject({
      sessionCount: 2,
      totalSeconds: 5_400,
    });
    expect(summary.byMember).toEqual([
      expect.objectContaining({
        membershipId: seeded.actor.id,
        displayName: "普通成员",
        seconds: 5_400,
      }),
    ]);
    expect(JSON.stringify(summary)).not.toContain("协作者私密记录");
  });

  it("shares submitted content with every member, independent of project membership and grants", async () => {
    const db = await createTestDatabase();
    const seeded = await seedVisibilityScenario(db);
    await db.delete(projectMembers).where(eq(projectMembers.membershipId, seeded.actor.id));
    const result = await new AnalyticsService(db).teamActivity(
      { ...seeded.employeeActor, grants: [] },
      50,
    );

    expect(result.scope).toBe("organization");
    expect(result.items.map((item) => item.content)).toEqual([
      "关闭公开动态后的记录",
      "协作者私密记录",
      "协作者公开记录",
      "本人公开记录",
      "本人私密记录",
    ]);
    expect(result.members).toHaveLength(3);
    expect(result.members.find((member) => member.membershipId === seeded.coworker.id))
      .toMatchObject({
        displayName: "公开协作者",
        professionalIdentities: ["产品设计"],
        projectNames: ["权限项目"],
        lastActivity: { content: "协作者私密记录" },
      });
    expect(result.members.find((member) => member.membershipId === seeded.hidden.id)
      ?.lastActivity?.content).toBe("关闭公开动态后的记录");
    expectContentOnly(result);
  });

  it("restricts timing to the full-work grant and applies its department scope", async () => {
    const db = await createTestDatabase();
    const seeded = await seedVisibilityScenario(db);
    const [unit] = await db.insert(orgUnits).values({ organizationId: seeded.organization.id, name: "审核组" }).returning();
    await db.update(orgMemberships).set({ orgUnitId: unit!.id }).where(eq(orgMemberships.id, seeded.coworker.id));
    const service = new AnalyticsService(db);
    const analyticsOnly = {
      ...seeded.employeeActor,
      timezone: seeded.organization.timezone,
      grants: [...seeded.employeeActor.grants, { permission: "analytics.view_team", scopeKind: "organization", scopeId: null } as const],
    };
    const employeeFeed = await service.teamActivity(analyticsOnly);
    expectContentOnly(employeeFeed);
    expect(await service.teamActivityTimeline(analyticsOnly, "2026-09-04")).toBeNull();

    const ownerFeed = await service.teamActivity(seeded.ownerActor);
    expect(ownerFeed.canViewTiming).toBe(true);
    expect(ownerFeed.items.map((item) => item.content)).toEqual(employeeFeed.items.map((item) => item.content));
    expect(ownerFeed.items.every((item) => "timing" in item)).toBe(true);
    expect(ownerFeed.items.find((item) => item.content === "协作者公开记录"))
      .toMatchObject({ timing: { startAt: expect.any(String), endAt: expect.any(String), netSeconds: 7_200 } });
    const managerActor = {
      ...analyticsOnly,
      grants: [...analyticsOnly.grants, { permission: "work.view_full_scope", scopeKind: "org_unit", scopeId: unit!.id } as const],
    };
    const managerFeed = await service.teamActivity(managerActor);
    expect(managerFeed.canViewTiming).toBe(true);
    expect(managerFeed.items.map((item) => item.content)).toEqual(employeeFeed.items.map((item) => item.content));
    expect(managerFeed.items.filter((item) => "timing" in item).map((item) => item.membershipId)).toEqual([seeded.coworker.id, seeded.coworker.id]);
    expect(managerFeed.members.find((member) => member.membershipId === seeded.hidden.id)?.lastActivity).not.toHaveProperty("timing");
    const timeline = await service.teamActivityTimeline(managerActor, "2026-09-04");
    expect(timeline?.items.map((item) => item.content)).toEqual(["协作者公开记录", "协作者私密记录"]);
  });

  it("includes unlinked submitted work but excludes drafts, plans, deleted records and other organizations", async () => {
    const db = await createTestDatabase();
    const seeded = await seedVisibilityScenario(db);
    const other = await seedVisibilityScenario(db);
    const base = {
      organizationId: seeded.organization.id,
      membershipId: seeded.coworker.id,
      startAt: new Date("2026-09-04T15:30:00Z"),
      endAt: new Date("2026-09-04T16:30:00Z"),
      timezone: "Asia/Shanghai",
      grossSeconds: 3600,
      netSeconds: 3600,
      source: "manual" as const,
      submissionStatus: "submitted" as const,
    };
    await db.insert(workSessions).values([
      { ...base, content: "未关联项目的已提交工作" },
      { ...base, content: "不可见的草稿", submissionStatus: "draft" },
      { ...base, content: "不可见的计划", recordKind: "plan" },
      { ...base, content: "不可见的删除记录", deletedAt: new Date() },
      { ...base, organizationId: other.organization.id, membershipId: other.actor.id, content: "不可见的其他组织记录" },
    ]);
    const service = new AnalyticsService(db);
    const result = await service.teamActivity({ ...seeded.employeeActor, grants: [] }, 100);
    expect(result.items).toHaveLength(6);
    expect(result.items[0]).toMatchObject({ content: "未关联项目的已提交工作", projectName: null });
    expect(JSON.stringify(result)).not.toContain("不可见的");
    expect(result.members).toHaveLength(3);
    expect((await service.teamActivity(seeded.employeeActor, 100, { memberId: other.actor.id })).items).toEqual([]);
    expect((await service.teamActivity(seeded.employeeActor, 100, { project: "__unlinked" })).items).toHaveLength(1);
    expectContentOnly(result);

    const owner = { ...seeded.ownerActor, timezone: seeded.organization.timezone };
    const dayOne = await service.teamActivityTimeline(owner, "2026-09-04");
    const dayTwo = await service.teamActivityTimeline(owner, "2026-09-05");
    expect(dayOne?.items).toHaveLength(6);
    expect(dayTwo?.items).toHaveLength(1);
    const crossing = dayTwo!.items[0]!;
    expect(crossing.content).toBe("未关联项目的已提交工作");
    expect(new Date(crossing.startAt).toISOString()).toBe("2026-09-04T15:30:00.000Z");
    expect(new Date(crossing.endAt).toISOString()).toBe("2026-09-04T16:30:00.000Z");
    expect(crossing.netSeconds).toBe(3600);
    expect(dayOne!.items.at(-1)).toEqual(crossing);
    const unlinked = await service.teamActivityTimeline(owner, "2026-09-05", { project: "__unlinked" });
    expect(unlinked?.totals).toEqual([{ membershipId: seeded.coworker.id, daySeconds: 1800, monthSeconds: 3600 }]);
    expect((await service.teamActivityTimeline({ ...owner, grants: [] }, "2026-09-05"))).toBeNull();
    const [monthBoundary] = await db.insert(workSessions).values({
      ...base, content: "跨月休息", startAt: new Date("2026-09-30T15:30:00Z"), endAt: new Date("2026-09-30T16:30:00Z"),
      breakSeconds: 900, netSeconds: 2700,
    }).returning();
    await db.insert(workBreaks).values({
      workSessionId: monthBoundary!.id, startAt: new Date("2026-09-30T15:50:00Z"), endAt: new Date("2026-09-30T16:05:00Z"),
    });
    expect((await service.teamActivityTimeline(owner, "2026-09-30", { project: "__unlinked" }))?.totals)
      .toEqual([{ membershipId: seeded.coworker.id, daySeconds: 1200, monthSeconds: 4800 }]);
    expect((await service.teamActivityTimeline(owner, "2026-10-01", { q: "跨月" }))?.totals)
      .toEqual([{ membershipId: seeded.coworker.id, daySeconds: 1500, monthSeconds: 1500 }]);

    const projectManager = { ...owner, grants: [{ permission: "work.view_full_scope", scopeKind: "project", scopeId: seeded.project.id } as const] };
    expect((await service.teamActivity(projectManager)).items[0]).not.toHaveProperty("timing");
    expect((await service.teamActivityTimeline(projectManager, "2026-09-04"))?.items).toHaveLength(5);
    expect((await service.teamActivityTimeline(projectManager, "2026-09-05"))?.items).toEqual([]);
  });

  it("filters older content before applying the limit without revealing time", async () => {
    const db = await createTestDatabase();
    const seeded = await seedVisibilityScenario(db);
    const service = new AnalyticsService(db);
    const filtered = await service.teamActivity(seeded.employeeActor, 1, {
      memberId: seeded.coworker.id, q: "协作者公开", project: "权限项目",
    });
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]).toMatchObject({ content: "协作者公开记录" });
    expectContentOnly(filtered);
    expect((await service.teamActivity(seeded.employeeActor, 100, { q: "协作者私密记录" })).items).toHaveLength(1);
    expect((await service.teamActivity(seeded.ownerActor, 100, { q: "%" })).items).toEqual([]);
  });

  it("redacts other members' node timing and respects their public-activity switch", async () => {
    const db = await createTestDatabase();
    const seeded = await seedVisibilityScenario(db);
    const service = new ProjectService(db);
    const employeeRows = await service.nodeWorkSessions(
      seeded.employeeActor,
      seeded.project.id,
      seeded.node.id,
      false,
    );

    expect(employeeRows.map((row) => row.content)).toEqual([
      "协作者公开记录",
      "本人公开记录",
      "本人私密记录",
    ]);
    expect(
      employeeRows.find((row) => row.content === "协作者公开记录"),
    ).toMatchObject({
      hasFullTiming: false,
      startAt: null,
      endAt: null,
      netSeconds: null,
      source: null,
    });
    expect(
      employeeRows.find((row) => row.content === "本人私密记录"),
    ).toMatchObject({ hasFullTiming: true, netSeconds: 3_600 });
    expect(JSON.stringify(employeeRows)).not.toContain("协作者私密记录");
    expect(JSON.stringify(employeeRows)).not.toContain("关闭公开动态后的记录");

    const employeeMembers = await service.members(
      seeded.employeeActor,
      seeded.project.id,
      false,
    );
    expect(
      employeeMembers.find((member) => member.membershipId === seeded.actor.id)
        ?.lastActivityAt,
    ).toEqual(new Date("2026-09-04T02:30:00.000Z"));
    expect(
      employeeMembers.find((member) => member.membershipId === seeded.coworker.id)
        ?.lastActivityAt,
    ).toEqual(new Date("2026-09-04T05:00:00.000Z"));
    expect(
      employeeMembers.find((member) => member.membershipId === seeded.hidden.id)
        ?.lastActivityAt,
    ).toBeNull();

    const ownerRows = await service.nodeWorkSessions(
      seeded.ownerActor,
      seeded.project.id,
      seeded.node.id,
      true,
    );
    expect(ownerRows).toHaveLength(5);
    expect(ownerRows.every((row) => row.hasFullTiming)).toBe(true);
    const ownerMembers = await service.members(
      seeded.ownerActor,
      seeded.project.id,
      true,
    );
    expect(
      ownerMembers.find((member) => member.membershipId === seeded.hidden.id)
        ?.lastActivityAt,
    ).toEqual(new Date("2026-09-04T09:00:00.000Z"));
  });
});
