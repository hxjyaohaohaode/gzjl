import type { Database } from "@workbench/db";
import { annual2026 as edition, annualPhase, roundMoney } from "@workbench/shared";
import { makeYear, occasion, type ProjectTree } from "@workbench/shared/annual";
import { ProjectService } from "./projects/service.js";
import { isAuthorized } from "./auth/authorization.js";
import { sql } from "drizzle-orm";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { z } from "zod";
import { clipIntervalsToRange, subtractBreaks } from "./analytics/service.js";
import type { AuthContext } from "./auth/service.js";

type Work = {
  id: string;
  startAt: string;
  endAt: string;
  breaks: [string, string][];
  netSeconds: number;
  status: string;
  source: string;
  content: string;
  result: string;
  projectId: string | null;
  projectName: string;
  workTypeId: string | null;
  workTypeName: string;
  projectLinks: {
    projectNodeId: string;
    projectId: string;
    projectNodeTitle: string;
    reportedProgress: number | null;
  }[];
};
type Entry = { membership_id: string } & (
  | { kind: "work"; body: Work }
  | { kind: "profile"; body: { name: string; joinedAt: string | null; activity: [string, number][] } }
  | { kind: "pay"; body: { end: string; currency: string; amount: string; support: (string | null)[] } }
  | { kind: "expense"; body: { date: string } }
);
const hour = 3600000;
const dayOf = (ms: number) => new Date(ms + 8 * hour).toISOString().slice(0, 10);
const descending = (a: { seconds: number }, b: { seconds: number }) => b.seconds - a.seconds;
function add<K>(map: Map<K, number>, key: K, value: number) {
  map.set(key, (map.get(key) ?? 0) + value);
}
function count(map: Map<string, { seconds: number; count: number }>, key: string, seconds: number) {
  const row = map.get(key) ?? { seconds: 0, count: 0 };
  row.count++;
  row.seconds += seconds;
  map.set(key, row);
}
function daily(map: Map<string, number>) {
  return Array.from(map, ([date, seconds]) => ({ date, seconds })).sort((a, b) =>
    a.date.localeCompare(b.date),
  );
}
function sumMoney(micros: bigint) {
  const abs = micros < 0n ? -micros : micros;
  return roundMoney(
    (micros < 0n ? "-" : "") + String(abs / 1000000n) + "." + String(abs % 1000000n).padStart(6, "0"),
  );
}

export async function annualData(db: Database, actor: AuthContext, now: number, org: boolean) {
  const phase = annualPhase(now);
  const has = (permission: string) => actor.grants.some((g) => g.permission === permission);
  const team = actor.grants.some(
    (g) => g.permission === "analytics.view_team" && g.scopeKind === "organization",
  );
  if (phase === "closed" || (org && !(actor.isOwner && team))) return null;
  const me = actor.membershipId,
    detail = !org && has("work.view_own"),
    benefits = !org && has("payroll.view_own");
  const sealed = phase === "sealed";
  if (sealed) await db.execute(sql`select seal_yearbook_2026()`);
  const source = sealed ? sql`yearbook_2026_snapshot` : sql`yearbook_2026_live`;
  const result = await db.execute(sql`select membership_id, kind,
      case when kind='work' and not (${detail} and membership_id=${me})
        then body - 'content' - 'result' - 'projectLinks' else body end as body
    from ${source} where organization_id=${actor.organizationId}
      and ((kind='work' and ${team ? sql`true` : sql`membership_id=${me}`})
      or (membership_id=${me} and (kind='profile' or (${benefits} and kind in ('pay','expense')))))
    order by kind, membership_id, body->>'id'`);
  // postgres-js and the PGlite integration harness return different wrappers.
  const rows = (
    Array.isArray(result) ? result : (result as unknown as { rows: Entry[] }).rows
  ) as Entry[];
  const from = new Date(edition.start),
    to = new Date(Math.min(now, edition.freeze));
  const cutoff = dayOf(to.getTime() - Number(sealed));
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, seconds: 0 })),
    days = new Map<string, number>(),
    peers = new Map<string, number>();
  const members = new Map<string, number>(),
    project = new Map<string, number>(),
    types = new Map<string, number>(),
    names = new Map<string, string>();
  const sources = new Map<string, { seconds: number; count: number }>(),
    approvals = new Map<string, { seconds: number; count: number }>();
  const work = [],
    totals = { sessionCount: 0, totalSeconds: 0 };
  const pay = new Map<string, bigint>(),
    support = new Set<string>();
  let expenses = 0,
    name = "",
    usage: { joinedAt: string | null; days: number; reviews: number } | undefined;
  let i = 0;
  for (const row of rows) {
    if (++i % 256 === 0) await yieldTurn();
    const own = row.membership_id === me;
    if (row.kind !== "work" && !own) continue;
    if (row.kind === "profile") {
      const activity = row.body.activity.filter(([date]) => date <= cutoff);
      name = row.body.name;
      usage = {
        joinedAt: row.body.joinedAt,
        days: activity.length,
        reviews: activity.reduce((n, [, r]) => n + r, 0),
      };
      continue;
    }
    if (row.kind === "pay") {
      const p = row.body;
      if (benefits && Date.parse(p.end) <= to.getTime()) {
        // final_amount is numeric(20,6). Round only the per-currency total.
        const [whole, fraction = ""] = p.amount.split(".");
        pay.set(p.currency, (pay.get(p.currency) ?? 0n) + BigInt(whole + fraction.padEnd(6, "0")));
        for (const label of p.support) if (label) support.add(label);
      }
      continue;
    }
    if (row.kind === "expense") {
      if (benefits && row.body.date <= cutoff) expenses++;
      continue;
    }
    const w = row.body,
      start = new Date(w.startAt),
      end = new Date(w.endAt);
    const intervals = clipIntervalsToRange(
      subtractBreaks(
        start,
        end,
        w.breaks.map(([a, b]) => ({ startAt: new Date(a), endAt: new Date(b) })),
      ),
      from,
      to,
    );
    let seconds = 0;
    for (const part of intervals) {
      // Beijing kept UTC+08 for this entire edition. Split at local hour boundaries once.
      for (let t = part.startAt.getTime(); t < part.endAt.getTime();) {
        const next = Math.min((Math.floor(t / hour) + 1) * hour, part.endAt.getTime());
        const date = dayOf(t),
          duration = (next - t) / 1000;
        if (team && !org) add(peers, date, duration);
        if (org || own) {
          add(days, date, duration);
          byHour[(Math.floor(t / hour) + 8) % 24]!.seconds += duration;
          seconds += duration;
        }
        t = next;
      }
    }
    if (!seconds) continue;
    totals.sessionCount++;
    totals.totalSeconds += seconds;
    add(members, row.membership_id, seconds);
    count(sources, w.source, seconds);
    count(approvals, w.status, seconds);
    if (w.projectId) {
      add(project, w.projectId, seconds);
      names.set(w.projectId, w.projectName);
    }
    if (w.workTypeId) {
      add(types, w.workTypeId, seconds);
      names.set(w.workTypeId, w.workTypeName);
    }
    if (detail && own && start >= from && end <= to) {
      work.push({
        id: w.id,
        membershipId: me,
        recordKind: "fact",
        startAt: w.startAt,
        endAt: w.endAt,
        netSeconds: w.netSeconds,
        periodNetSeconds: seconds,
        content: w.content,
        result: w.result,
        projectLinks: w.projectLinks,
      });
    }
  }
  if (!usage) return null;
  const byProject = Array.from(project, ([projectId, seconds]) => ({
    projectId,
    seconds,
    projectName: names.get(projectId)!,
  })).sort(descending);
  const primary = byProject[0]?.projectId;
  let tree;
  if (
    primary &&
    (await new ProjectService(db).canAccess(
      actor,
      primary,
      isAuthorized(actor.grants, "project.view_all", { scopeKind: "organization" }),
    ))
  ) {
    const query = await db.execute(sql`select body->'node' as node, body->'members' as members
      from ${source} where organization_id=${actor.organizationId} and kind='node' and body->>'projectId'=${primary}
      order by body->'node'->>'id'`);
    type NodeRow = { node: ProjectTree["nodes"][number]; members: string[] };
    const items = (
      Array.isArray(query) ? query : (query as unknown as { rows: NodeRow[] }).rows
    ) as NodeRow[];
    const nodes = items.map((x) => x.node);
    const anonymous = new Map<string, string>();
    const nodeAssignees = items.flatMap(({ node, members }) =>
      members.flatMap((id) => {
        if (!org && id !== me) return [];
        if (!anonymous.has(id)) anonymous.set(id, String(anonymous.size));
        return [{ nodeId: node.id, membershipId: org ? anonymous.get(id)! : me }];
      }),
    );
    tree = {
      nodes,
      branches: [...new Set(nodes.map((n) => n.branchId))].map((id) => ({ id })),
      nodeAssignees,
    };
  }
  return {
    organizationId: actor.organizationId,
    membershipId: me,
    permissions: actor.grants,
    isOwner: actor.isOwner,
    name,
    year: edition.year,
    org,
    cutoff,
    phase,
    usage,
    summary: {
      range: { timezone: edition.zone },
      totals,
      byDay: daily(days),
      byHour,
      bySource: Array.from(sources, ([source, stats]) => ({ source, ...stats })),
      byApproval: Array.from(approvals, ([status, stats]) => ({ status, ...stats })),
      byMember: Array.from(members, ([id, seconds], i) => ({
        membershipId: org ? String(i) : id,
        seconds,
      })),
      byProject,
      byWorkType: Array.from(types, ([workTypeId, seconds]) => ({
        workTypeId,
        seconds,
        workTypeName: names.get(workTypeId)!,
      })).sort(descending),
    },
    ...(tree ? { tree } : {}),
    ...(detail ? { work } : {}),
    ...(team && !org ? { peers: daily(peers) } : {}),
    ...(benefits
      ? {
          pay: {
            settled: Array.from(pay, ([currency, value]) => ({ currency, amount: sumMoney(value) }))
              .filter((s) => s.amount !== "0.00")
              .sort((a, b) => a.currency.localeCompare(b.currency)),
            support: [...support].sort(),
            expenses,
          },
        }
      : {}),
  };
}

export function registerYearbook(
  app: FastifyInstance,
  db: Database,
  authenticate: preHandlerHookHandler,
  clock: () => number,
) {
  // Precompute a compact edition while the workspace is opening. The cache is
  // private to this server and keyed on current grants, membership and revision.
  // Every read is still authenticated, including a hit after the edition seals.
  const compose = async (actor: AuthContext, now: number, org: boolean) => {
    const facts = await annualData(db, actor, now, org);
    if (!facts) return null;
    // Yield between calendar batches on the first request after process startup.
    for (let i = 0; i < facts.summary.byDay.length; i += 8) {
      const part = facts.summary.byDay.slice(i, i + 8);
      part.forEach((item) => occasion(item.date));
      if (part.length === 8) await yieldTurn();
    }
    const view = makeYear({
      ...facts,
      me: { user: { membershipId: facts.membershipId, displayName: facts.name } },
    });
    // Do not send the raw sessions or all project nodes to the viewer.
    const { organizationId, membershipId, permissions, isOwner, phase } = facts;
    const { calendar, ...story } = view;
    return {
      organizationId,
      membershipId,
      permissions,
      isOwner,
      phase,
      story: {
        ...story,
        sharedDay: calendar.find((d) => d.together && d.detail) ?? calendar.find((d) => d.together),
      },
    };
  };
  type Slot = { expires: number; value: ReturnType<typeof compose> };
  const cache = new Map<string, Slot>();
  const pending = new Map<string, Promise<string>>();
  const version = (id: string) => {
    const reading = pending.get(id);
    if (reading) return reading;
    const check = (async () => {
      const answer = await db.execute(
        sql`select id from outbox_events where organization_id=${id} order by created_at desc,id desc limit 1`,
      );
      const rows = Array.isArray(answer) ? answer : (answer as unknown as { rows: unknown[] }).rows;
      return JSON.stringify(rows);
    })().finally(() => pending.delete(id));
    pending.set(id, check);
    return check;
  };
  async function prepared(actor: AuthContext, now: number, org: boolean) {
    const phase = annualPhase(now);
    if (
      phase === "closed" ||
      (org &&
        !(
          actor.isOwner &&
          actor.grants.some(
            (g) => g.permission === "analytics.view_team" && g.scopeKind === "organization",
          )
        ))
    )
      return null;
    const revision = await version(actor.organizationId);
    const key = JSON.stringify([
      actor.organizationId,
      actor.membershipId,
      actor.isOwner,
      actor.grants,
      org,
      phase,
      dayOf(now),
      revision,
    ]);
    const found = cache.get(key);
    if (found && found.expires > now) return found.value;
    for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    const slot = {
      expires: Math.min(now + (phase === "sealed" ? 300000 : 15000), edition.closes),
      value: compose(actor, now, org),
    };
    cache.set(key, slot);
    try {
      const result = await slot.value;
      if (!result && cache.get(key) === slot) cache.delete(key);
      return result;
    } catch (error) {
      if (cache.get(key) === slot) cache.delete(key);
      throw error;
    }
  }
  app.addHook("onClose", async () => {
    cache.clear();
    pending.clear();
  });
  app.addHook("onResponse", async (req, reply) => {
    const actor = req.auth,
      now = clock();
    if (
      !actor ||
      reply.statusCode !== 200 ||
      req.routeOptions.url !== "/api/me" ||
      annualPhase(now) === "closed"
    )
      return;
    const team =
      actor.isOwner &&
      actor.grants.some((g) => g.permission === "analytics.view_team" && g.scopeKind === "organization");
    // Avoid delaying login or the first workspace paint, even on a cold server.
    void prepared(actor, now, team).catch(() => req.log.warn("Annual preload unavailable"));
  });
  app.get("/api/annual/2026", { preHandler: authenticate }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const input = z
      .object({ scope: z.enum(["self", "organization"]).default("self") })
      .strict()
      .safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "invalid_yearbook_scope" });
    const { scope } = input.data;
    const now = clock();
    if (annualPhase(now) === "closed") return reply.code(410).send({ error: "yearbook_closed" });
    const format = request.headers["x-yearbook-format"];
    const compact = format === "story" || format === "story-v2";
    const payload = await (
      compact ? prepared : (a: AuthContext, t: number, o: boolean) => annualData(db, a, t, o)
    )(request.auth!, now, scope === "organization");
    if (!payload) return reply.code(403).send({ error: "yearbook_forbidden" });
    if (annualPhase(clock()) === "closed") return reply.code(410).send({ error: "yearbook_closed" });
    return payload;
  });
}
