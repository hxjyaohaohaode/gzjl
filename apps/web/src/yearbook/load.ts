import {
  api,
  ApiError,
  hasGrant,
  hasOrganizationGrant,
  type Me,
} from "../api.js";
import {
  makeYear,
  period,
  type Session,
  type ProjectTree,
  type Summary,
  type PayView,
  type Usage,
} from "./model.js";

interface Own {
  items: {
    period: { startsAt: string; endsAt: string };
    run: { status: string };
    components: { label: string; amount: string; type: string }[];
  }[];
  summary: { currency: string; settledAmount: string }[];
}

export function audience(me: Me) {
  const org =
    me.user.isOwner && hasOrganizationGrant(me, "analytics.view_team");
  // AnalyticsService always grants access to self aggregates. Detail endpoints have independent grants.
  return org ? "organization" : "self";
}

export function personalPay(payload: Own, from: string, to: string): PayView {
  const slips = payload.items.filter((i) => i.run.status === "settled");
  const within = slips.every(
    (i) =>
      Date.parse(i.period.startsAt) >= Date.parse(from) &&
      Date.parse(i.period.endsAt) <= Date.parse(to),
  );
  // The existing summary counts entire overlapping periods. Never relabel a partial cross-year cycle as annual net pay.
  const settled =
    within && slips.length
      ? payload.summary
          .filter(
            (s) =>
              Number(s.settledAmount) !== 0 &&
              Number.isFinite(Number(s.settledAmount)),
          )
          .map((s) => ({ currency: s.currency, amount: s.settledAmount }))
      : [];

  const components = slips
    .filter(
      (i) =>
        Date.parse(i.period.startsAt) >= Date.parse(from) &&
        Date.parse(i.period.endsAt) <= Date.parse(to),
    )
    .flatMap((i) => i.components)
    .filter((c) => Number(c.amount) > 0);
  const support: string[] = [];
  if (components.some((c) => c.type === "bonus")) support.push("奖励");
  if (components.some((c) => c.type === "allowance" && !/报销/.test(c.label)))
    support.push("补贴");
  if (components.some((c) => /报销/.test(c.label))) support.push("报销");
  return { settled, support };
}
export async function loadYear(
  me: Me,
  chosen: number,
  signal: AbortSignal,
  now = new Date(),
) {
  const get = <T>(path: string) => api<T>(path, { signal, cache: "no-store" });
  const optional = async <T>(task: Promise<T>) => {
    try {
      return await task;
    } catch (e) {
      if (signal.aborted || (e instanceof ApiError && e.status === 401))
        throw e;
      return undefined;
    }
  };
  const scope = audience(me);
  const org = scope === "organization";
  const { year, from, to, cutoff } = period(me.user.timezone, now, chosen);
  const span = new URLSearchParams({ from, to }).toString();
  const endpoint = "/api/analytics/summary?" + span;
  const selfFilter = "&memberIds=" + encodeURIComponent(me.user.membershipId);
  const summary = await get<Summary>(endpoint + (org ? "" : selfFilter));
  if (!summary.byDay || summary.range.timezone !== me.user.timezone)
    throw Error("时间范围需要刷新");
  const project = summary.byProject.find((i) => i.projectId && i.seconds > 0);
  async function pages<T extends { id: string }>(url: string) {
    const result = new Map<string, T>(),
      seen = new Set<string>();
    let before = "";
    do {
      if (seen.has(before)) throw new Error("记录游标重复");
      seen.add(before);
      const page = await get<{ items: T[]; nextCursor?: string | null }>(
        url + (before ? "&before=" + encodeURIComponent(before) : ""),
      );
      for (const item of page.items) result.set(item.id, item);
      before = page.nextCursor || "";
    } while (before);
    return [...result.values()];
  }
  async function pay(): Promise<PayView | undefined> {
    // The management dashboard GET synchronizes pay periods. Never call it from a retrospective.
    if (org || !hasGrant(me, "payroll.view_own")) return;
    const nextDay = new Date(Date.parse(cutoff + "T00:00:00Z") + 86400000)
      .toISOString()
      .slice(0, 10);
    const [slips, expenses] = await Promise.all([
      optional(
        get<Own>("/api/payroll/me?" + span).then((o) =>
          personalPay(o, from, to),
        ),
      ),
      optional(
        pages<{ id: string; status: string; membershipId: string }>(
          "/api/reimbursements?ownOnly=true&limit=100&from=" +
            year +
            "-01-01&to=" +
            nextDay,
        ),
      ),
    ]);
    const approved = expenses?.filter(
      (x) => x.membershipId === me.user.membershipId && x.status === "approved",
    ).length;
    return {
      ...(slips ?? { settled: [], support: [] }),
      ...(approved ? { expenses: approved } : {}),
    };
  }
  const [work, peers, tree, payView, usage] = await Promise.all([
    !org && hasGrant(me, "work.view_own") && summary.totals.sessionCount
      ? optional(
          pages<Session>(
            "/api/work-sessions?recordKind=fact&limit=100&" + span,
          ),
        )
      : undefined,
    !org && hasGrant(me, "analytics.view_team") && summary.totals.sessionCount
      ? optional(
          get<Summary>(endpoint).then((s) =>
            s.range.timezone === me.user.timezone ? s.byDay : undefined,
          ),
        )
      : undefined,
    project?.projectId
      ? optional(
          get<ProjectTree>(
            "/api/projects/" + encodeURIComponent(project.projectId) + "/tree",
          ),
        )
      : undefined,
    optional(pay()),
    optional(get<Usage>("/api/work-reviews/me/activity?" + span)),
  ]);
  // Never show a response if a different member has signed in during the reads.
  const current = await get<Me>("/api/me");
  if (sessionKey(me) !== sessionKey(current)) throw Error("登录范围已变化");
  return makeYear({
    year,
    org,
    me,
    cutoff,
    summary,
    ...(usage ? { usage } : {}),
    ...(work ? { work } : {}),
    ...(peers ? { peers } : {}),
    ...(tree ? { tree } : {}),
    ...(payView ? { pay: payView } : {}),
  });
}
export function sessionKey(me: Me) {
  return [
    me.user.organizationId,
    me.user.membershipId,
    me.user.isOwner,
    me.user.timezone,
    me.user.displayName,
    ...me.permissions
      .map((p) => [p.permission, p.scopeKind, p.scopeId].join("/"))
      .sort(),
  ].join("|");
}
