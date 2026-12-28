import { z } from "zod";
import { and, asc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type { Database } from "@workbench/db";
import {
  assistantMeetings as meetings,
  projectNodes,
  projectMembers,
  projects,
  projectEdges,
  projectNodeAssignees,
  users,
  orgMemberships,
  workSessions,
  auditLogs,
  notifications,
} from "@workbench/db/schema";
import { createWorkSessionSchema, zonedCalendarTime } from "@workbench/shared";
import { WorkSessionService } from "../work/service.js";
import { lockPayrollInputs } from "../payroll/input-lock.js";
import { isAuthorized } from "../auth/authorization.js";
import { digest, notice, policyFor, retire, ReviewConflict, type Store } from "./lifecycle.js";
import type { AuthContext } from "../auth/service.js";

const preference = z
  .object({
    minutes: z.coerce.number().int().min(15).max(180).default(45),
    start: z.coerce.number().int().min(0).max(22).default(9),
    end: z.coerce.number().int().min(1).max(24).default(18),
  })
  .refine((v) => v.end > v.start);
// Do not infer ownership from a name mentioned in an unrelated sentence.
export function explicitActions(minutes: string, displayName: string) {
  const name = displayName.trim();
  if (!name) return [];
  return minutes
    .split(/[\n；;。]+/)
    .map((line) => line.trim())
    .filter((line) => {
      const clean = line.replace(/^(?:[-*•]\s*|\d{1,3}[、.）)]\s*)?(?:由|请)?\s*@?\s*/, "");
      if (!clean.startsWith(name)) return false;
      return /^[：:\s]*(?:负责|跟进|复测|提交|交付|需完成|需要完成|完成)(?!了|情况|时间|度|率|后)/.test(
        clean.slice(name.length),
      );
    });
}

// One actionable pre-meeting digest per person in a rolling day. No model
// call, no polling of external meeting links, no reminder after cancellation.
export async function remindUpcomingActions(db: Database, now = new Date()) {
  const pending = await db
    .select({
      id: meetings.id,
      org: meetings.organizationId,
      member: meetings.membershipId,
      minutes: meetings.minutes,
      name: users.displayName,
      version: meetings.version,
    })
    .from(meetings)
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.id, meetings.membershipId),
        eq(orgMemberships.organizationId, meetings.organizationId),
        eq(orgMemberships.status, "active"),
      ),
    )
    .innerJoin(users, and(eq(users.id, orgMemberships.userId), eq(users.status, "active")))
    .where(
      and(
        isNull(meetings.cancelledAt),
        gt(meetings.startAt, now),
        lt(meetings.startAt, new Date(+now + 7200000)),
        sql`not exists (select 1 from notifications n where n.recipient_membership_id=${meetings.membershipId}
        and n.dedupe_key like 'review:' || ${meetings.id}::text || ':' || ${meetings.version}::text || ':%')`,
      ),
    )
    .orderBy(asc(meetings.startAt));
  for (const row of pending) {
    if (!explicitActions(row.minutes, row.name).length) continue;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"meeting-reminder:" + row.member}))`);
      if (!(await policyFor(tx, row.org)).policy.planning) return;
      const [sent] = await tx
        .select({ id: notifications.id })
        .from(notifications)
        .where(
          and(
            eq(notifications.recipientMembershipId, row.member),
            sql`${notifications.dedupeKey} like 'review:%:summary'`,
            gt(notifications.createdAt, new Date(+now - 86400000)),
          ),
        )
        .limit(1);
      if (sent) return;
      const [meeting] = await tx
        .select()
        .from(meetings)
        .where(
          and(
            eq(meetings.id, row.id),
            eq(meetings.version, row.version),
            isNull(meetings.cancelledAt),
            gt(meetings.startAt, now),
          ),
        )
        .for("update");
      if (!meeting) return;
      await notice(tx, meeting, "summary", "work_session", undefined, meeting.startAt);
    });
  }
}

export async function plan(
  db: Store,
  a: Pick<AuthContext, "organizationId" | "membershipId" | "timezone" | "displayName">,
  p: z.infer<typeof preference>,
) {
  const now = new Date(),
    end = new Date(+now + 8 * 86400000);
  const mine = and(
    eq(workSessions.organizationId, a.organizationId),
    eq(workSessions.membershipId, a.membershipId),
    isNull(workSessions.deletedAt),
  );
  const busy = await db
    .select({
      id: workSessions.id,
      startAt: workSessions.startAt,
      endAt: workSessions.endAt,
      version: workSessions.version,
    })
    .from(workSessions)
    .where(and(mine, gt(workSessions.endAt, now), lt(workSessions.startAt, end)))
    .orderBy(workSessions.id);
  const calls = await db
    .select()
    .from(meetings)
    .where(
      and(
        eq(meetings.organizationId, a.organizationId),
        eq(meetings.membershipId, a.membershipId),
        isNull(meetings.cancelledAt),
        gt(meetings.endAt, new Date(+now - 7 * 86400000)),
        lt(meetings.startAt, end),
      ),
    )
    .orderBy(asc(meetings.startAt), meetings.id);
  const nodes = await db
    .select({
      id: projectNodes.id,
      version: projectNodes.version,
      title: projectNodes.title,
      project: projects.name,
      projectId: projects.id,
      due: projectNodes.dueAt,
      progress: projectNodes.progress,
      status: projectNodes.status,
      member: projectNodeAssignees.membershipId,
      name: users.displayName,
    })
    .from(projectMembers)
    .innerJoin(projects, eq(projectMembers.projectId, projects.id))
    .innerJoin(projectNodes, eq(projectNodes.projectId, projects.id))
    .leftJoin(projectNodeAssignees, eq(projectNodeAssignees.nodeId, projectNodes.id))
    .leftJoin(orgMemberships, eq(orgMemberships.id, projectNodeAssignees.membershipId))
    .leftJoin(users, eq(users.id, orgMemberships.userId))
    .where(
      and(
        eq(projectMembers.membershipId, a.membershipId),
        isNull(projectMembers.leftAt),
        eq(projects.organizationId, a.organizationId),
        isNull(projects.deletedAt),
        isNull(projects.archivedAt),
        isNull(projectNodes.deletedAt),
        ne(projectNodes.status, "cancelled"),
      ),
    )
    .orderBy(asc(projectNodes.dueAt), projectNodes.id, projectNodeAssignees.id);
  const ids = [...new Set(nodes.map((n) => n.id))];
  const edges = ids.length
    ? await db
        .select()
        .from(projectEdges)
        .where(and(inArray(projectEdges.sourceNodeId, ids), inArray(projectEdges.targetNodeId, ids)))
    : [];
  const open = nodes.filter((n) => n.status !== "completed"),
    pending = new Set(open.map((n) => n.id));
  const tasks = open.map((n) => ({
    ...n,
    waiting:
      n.status === "blocked" ||
      edges.some(
        (e) =>
          (e.type === "depends_on" && e.sourceNodeId === n.id && pending.has(e.targetNodeId)) ||
          (e.type === "blocks" && e.targetNodeId === n.id && pending.has(e.sourceNodeId)),
      ),
  }));
  const mineOpen = tasks.filter((n) => n.member === a.membershipId);
  const todo = mineOpen.find((n) => !n.waiting),
    waiting = mineOpen.find((n) => n.waiting);
  const options: { startAt: Date; endAt: Date }[] = [];
  const local = new Date(new Intl.DateTimeFormat("sv-SE", { timeZone: a.timezone }).format(now));
  const occupied = [...busy, ...calls];
  for (let i = 0; i < 7 && options.length < 2; i++) {
    const date = new Date(+local + i * 86400000);
    if ([0, 6].includes(date.getUTCDay())) continue;
    const at = (hour: number) =>
      +zonedCalendarTime(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, 0, a.timezone);
    const boundary = at(p.end);
    for (let t = at(p.start); t + p.minutes * 60000 <= boundary && options.length < 2; t += 900000) {
      const until = t + p.minutes * 60000;
      if (
        t < +now + 300000 ||
        (t < at(13) && until > at(12)) ||
        occupied.some((b) => +b.startAt < until + 600000 && +b.endAt > t - 600000)
      )
        continue;
      options.push({ startAt: new Date(t), endAt: new Date(until) });
      t += p.minutes * 60000;
    }
  }
  const actions = calls.flatMap((c) =>
    explicitActions(c.minutes, a.displayName).map((text) => ({ id: c.id, title: c.title, text })),
  );
  const { policy } = await policyFor(db, a.organizationId);
  return {
    enabled: policy.planning,
    options,
    meetings: calls.map((c) => ({ ...c, conflict: busy.some((b) => b.startAt < c.endAt && b.endAt > c.startAt) })),
    actions,
    tasks,
    todo,
    waiting,
    version: digest([busy, calls, nodes, options, p]),
  };
}
export function registerPlanning(app: FastifyInstance, db: Database, auth: preHandlerHookHandler) {
  const write = { preHandler: [app.csrfProtection, auth] };
  const permit = (actor: AuthContext) => {
    if (!isAuthorized(actor.grants, "work.view_own", { scopeKind: "self", scopeId: actor.membershipId }))
      throw Object.assign(new Error("无个人日历权限"), { statusCode: 403 });
  };
  app.get("/api/assistant/today", { preHandler: auth }, (req) => {
    permit(req.auth!);
    return plan(db, req.auth!, preference.parse(req.query));
  });
  app.post("/api/assistant/meetings", write, async (req) => {
    const a = req.auth!;
    permit(a);
    const v = z
      .object({
        source: z.string().trim().min(1).max(1000),
        title: z.string().trim().min(1).max(120),
        minutes: z.string().max(12000),
        startAt: z.coerce.date(),
        endAt: z.coerce.date(),
        version: z.number().int().min(0),
        cancel: z.boolean().optional(),
      })
      .refine((m) => m.startAt < m.endAt)
      .parse(req.body);
    return db.transaction(async (tx) => {
      await lockPayrollInputs(tx, a.organizationId);
      const [old] = await tx
        .select()
        .from(meetings)
        .where(and(eq(meetings.membershipId, a.membershipId), eq(meetings.source, v.source)))
        .for("update");
      if ((old?.version ?? 0) !== v.version || (v.cancel && !old))
        throw new ReviewConflict("会议已更新，请查看最新日程。");
      const values = {
        title: v.title,
        minutes: v.cancel ? "" : v.minutes,
        startAt: v.startAt,
        endAt: v.endAt,
        version: v.version + 1,
        cancelledAt: v.cancel ? new Date() : null,
      };
      const [saved] = old
        ? await tx.update(meetings).set(values).where(eq(meetings.id, old.id)).returning()
        : await tx
            .insert(meetings)
            .values({
              ...values,
              organizationId: a.organizationId,
              membershipId: a.membershipId,
              source: v.source,
            })
            .returning();
      if (old) {
        await retire(tx, a.organizationId, "work_session", old.id);
        const [collision] = await tx
          .select()
          .from(workSessions)
          .where(
            and(
              eq(workSessions.membershipId, a.membershipId),
              eq(workSessions.recordKind, "plan"),
              isNull(workSessions.deletedAt),
              lt(workSessions.startAt, v.endAt),
              gt(workSessions.endAt, v.startAt),
            ),
          )
          .limit(1);
        if (
          !v.cancel &&
          collision &&
          (await policyFor(tx, a.organizationId)).policy.planning &&
          (+old.startAt !== +v.startAt || +old.endAt !== +v.endAt)
        )
          await notice(tx, saved!, "meeting", "work_session");
      }
      return saved;
    });
  });
  app.post("/api/assistant/plans", write, async (req) => {
    const a = req.auth!;
    permit(a);
    const v = z
      .object({
        version: z.string(),
        indices: z.array(z.number().int().min(0).max(1)).min(1).max(2),
        preferences: preference,
        title: z.string().trim().min(2).max(250),
      })
      .parse(req.body);
    return db.transaction(async (tx) => {
      await lockPayrollInputs(tx, a.organizationId);
      const preview = await plan(tx, a, v.preferences);
      if (!preview.enabled || preview.version !== v.version)
        throw new ReviewConflict("可用时间已变化，请重新预览。");
      const work = new WorkSessionService(tx as unknown as Database);
      const plans = [];
      for (const i of new Set(v.indices)) {
        const opt = preview.options[i];
        if (!opt) throw new ReviewConflict("备选时段不再可用。");
        const item = await work.createPlan(
          a,
          createWorkSessionSchema.parse({
            source: "manual",
            timezone: a.timezone,
            visibility: "private",
            content: v.title,
            startAt: opt.startAt.toISOString(),
            endAt: opt.endAt.toISOString(),
          }),
        );
        plans.push({ id: item.id, version: item.version });
      }
      const [batch] = await tx
        .insert(auditLogs)
        .values({
          organizationId: a.organizationId,
          actorMembershipId: a.membershipId,
          action: "assistant.plans",
          entityType: "plan_batch",
          entityId: crypto.randomUUID(),
          after: plans,
        })
        .returning();
      return { batch: batch!.id, plans };
    });
  });
  app.post("/api/assistant/undo", write, async (req) => {
    const a = req.auth!;
    permit(a);
    const { batch } = z.object({ batch: z.uuid() }).parse(req.body);
    return db.transaction(async (tx) => {
      await lockPayrollInputs(tx, a.organizationId);
      const [original] = await tx
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.id, batch),
            eq(auditLogs.action, "assistant.plans"),
            eq(auditLogs.organizationId, a.organizationId),
            eq(auditLogs.actorMembershipId, a.membershipId),
          ),
        );
      if (!original) throw new ReviewConflict("没有可撤销的计划批次。");
      const work = new WorkSessionService(tx as unknown as Database);
      let skipped = 0,
        removed = 0;
      for (const item of original.after as { id: string; version: number }[]) {
        const [valid] = await tx
          .select()
          .from(workSessions)
          .where(
            and(
              eq(workSessions.id, item.id),
              eq(workSessions.version, item.version),
              eq(workSessions.membershipId, a.membershipId),
              eq(workSessions.recordKind, "plan"),
              isNull(workSessions.deletedAt),
            ),
          );
        if (valid) {
          await work.archiveDraftOwn(a, item.id, item.version);
          removed++;
        } else skipped++;
      }
      return { removed, skipped };
    });
  });
}
