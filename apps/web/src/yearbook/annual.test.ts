// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "../api.js";
import {
  makeYear,
  type Summary,
  type Session,
  type YearInput,
} from "./model.js";
import { audience, period } from "./scope.js";
import { loadYear, personalPay } from "./load.js";

const zone = "Asia/Shanghai",
  now = new Date("2026-12-26T07:12:00Z");
function member(owner = false): Me {
  return {
    user: {
      id: "u",
      displayName: "测试伙伴",
      membershipId: "self",
      organizationId: "org",
      isOwner: owner,
      timezone: zone,
    },
    permissions: owner
      ? [
          {
            permission: "analytics.view_team",
            scopeKind: "organization",
            scopeId: null,
          },
        ]
      : [{ permission: "work.view_own", scopeKind: "self", scopeId: null }],
  };
}
function input(days: string[] = []): YearInput {
  const summary: Summary = {
    range: { timezone: zone },
    totals: { sessionCount: days.length, totalSeconds: days.length * 3600 },
    byMember: [],
    byApproval: [],
    byProject: [],
    byWorkType: [],
    byDay: days.map((date) => ({ date: "2026-" + date, seconds: 3600 })),
    byHour: [{ hour: 13, seconds: days.length * 3600 }],
  };
  return {
    year: 2026,
    cutoff: "2026-12-26",
    org: false,
    me: member(),
    summary,
  };
}
function fact(date: string, content = "练习写作", progress?: number): Session {
  return {
    id: date,
    recordKind: "fact",
    membershipId: "self",
    startAt: "2026-" + date + "T05:00:00Z",
    endAt: "2026-" + date + "T06:00:00Z",
    content,
    result: "完成",
    netSeconds: 3600,
    projectLinks: [
      {
        projectId: "p",
        projectNodeId: "one",
        projectNodeTitle: "练习册",
        reportedProgress: progress ?? null,
      },
    ],
  };
}
afterEach(() => vi.unstubAllGlobals());
describe("annual report selection", () => {
  it("resolves local dates, a leap year, and the January season", () => {
    expect(period(zone, new Date("2026-12-31T16:30:00Z"))).toMatchObject({
      year: 2026,
      seasonal: true,
      from: "2025-12-31T16:00:00.000Z",
      to: "2026-12-31T16:00:00.000Z",
    });
    expect(period(zone, now, 2024).cutoff).toBe("2024-12-31");
    expect(() => period(zone, now, 2027)).toThrow();
  });
  it("turns an all-zero padded series into just two greetings", () => {
    const x = input();
    x.summary.byDay.push({ date: "2026-02-01", seconds: 0 });
    expect(makeYear(x)).toMatchObject({
      rest: true,
      show: [1, 10],
      months: [],
      moment: null,
      voice: { key: "quiet" },
    });
    expect(
      makeYear({ ...x, pay: { expenses: 1, support: [], settled: [] } }).show,
    ).toEqual([1, 8, 10]);
  });
  it("drops unused months, selects an actual holiday and never inserts an absent date", () => {
    const x = input(["02-02", "09-23", "10-02", "11-12"]);
    x.work = [fact("09-23"), fact("11-12")];
    x.summary.byDay.push(
      { date: "2026-04-01", seconds: 0 },
      { date: "2026-12-27", seconds: 4200 },
    );
    const r = makeYear(x);
    expect(r.months.map((m) => m.month)).toEqual(["02", "09", "10", "11"]);
    expect(r.moment).toMatchObject({ date: "2026-09-23", label: "秋分" });
    expect(r.voice.key).toBe("return");
  });
  it("separates scoped platform activity from timer and total work", () => {
    const x = input(["02-08", "02-09"]);
    x.summary.bySource = [{ source: "timer", count: 1, seconds: 3600 }];
    x.usage = { joinedAt: "2026-01-01T17:00:00Z", days: 4, reviews: 1 };
    const view = makeYear(x);
    expect(view.usage).toMatchObject({
      joinedOn: "2026-01-02",
      activityDays: 4,
      reviews: 1,
      timerSeconds: 3600,
    });
    expect(view.total).toBe(7200);
  });
  it("keeps one day short without inflating it into a habit", () => {
    const r = makeYear({ ...input(["05-14"]), work: [fact("05-14")] });
    expect(r.show).toEqual([1, 4, 10]);
    expect(r.voice.key).toBe("first");
  });
  it("does not infer progress or copy notes from a clipped or reversed session", () => {
    const x = input(["03-01", "04-14"]);
    const first = fact("03-01", "搭建环境", 12);
    const last = fact("04-14", "不应引用的内容", 57);
    for (const partial of [
      { ...last, periodNetSeconds: 90 },
      { ...last, endAt: first.endAt },
      { ...last, endAt: "2026-12-31T16:01:00Z" },
    ]) {
      const report = makeYear({ ...x, work: [first, partial] });
      expect(report.gain).toBeUndefined();
      expect(JSON.stringify(report)).not.toContain("不应引用的内容");
      expect(report.total).toBe(7200);
    }
  });
  it("uses positive progress of the same node on distinct dates, and ignores plans and foreign notes", () => {
    const x = input(["03-01", "04-14"]);
    x.work = [
      fact("04-14", "学习界面设计", 57),
      fact("03-01", "设计", 12),
      { ...fact("03-01"), recordKind: "plan" },
      { ...fact("04-14", "私密文字"), membershipId: "else" },
    ];
    const y = makeYear(x);
    expect(y.gain).toMatchObject({ from: 12, to: 57 });
    expect(y.show[1]).toBe(5);
    expect(JSON.stringify(y)).not.toContain("私密文字");
    x.work[0]!.projectLinks![0]!.projectNodeId = "two";
    expect(makeYear(x).gain).toBeUndefined();
    x.work = [fact("03-01", "测试", 72), fact("04-14", "测试", 50)];
    expect(makeYear(x).gain).toBeUndefined();
  });
  it("protects other members and sensitive content", () => {
    const x = input(["01-04"]);
    x.work = [fact("01-04", "密码和密钥不允许显示")];
    expect(makeYear(x).picks).toHaveLength(0);
    x.summary.byMember.push({ membershipId: "other", seconds: 4 });
    expect(() => makeYear(x)).toThrow();
  });
  it("distinguishes overlap, learning, project and night work", () => {
    const x = input(["05-13", "05-14", "05-15", "05-16"]);
    x.peers = x.summary.byDay.map((d) => ({ ...d, seconds: 4500 }));
    expect(makeYear(x).overlap).toBe(4);
    expect(makeYear(x).voice.key).toBe("peers");
    x.work = [fact("05-13")];
    expect(makeYear(x).voice.key).toBe("learn");
    x.summary.byHour = [{ hour: 23, seconds: 14400 }];
    expect(makeYear(x).voice.key).toBe("night");
    x.summary.byProject = [
      { projectName: "研习", projectId: "p", seconds: 12300 },
    ];
    x.tree = {
      branches: [{ id: "b" }],
      nodes: [
        {
          title: "交付",
          id: "n",
          branchId: "b",
          type: "task",
          status: "completed",
          progress: "100",
          progressMode: "manual",
          parentId: null,
          weight: "1",
        },
      ],
      nodeAssignees: [{ membershipId: "self", nodeId: "n" }],
    };
    expect(makeYear(x).project).toMatchObject({
      total: 1,
      mine: 1,
      done: 1,
      progress: 100,
    });
  });
  it("never mixes currencies, pending pay, or overlapping periods", () => {
    const run = { status: "settled" },
      components = [{ type: "bonus", label: "奖励", amount: "1" }];
    const items = [
      {
        period: { startsAt: "2026-04-01", endsAt: "2026-05-01" },
        run,
        components,
      },
    ];
    const summary = [
      { currency: "CNY", settledAmount: "12" },
      { currency: "USD", settledAmount: "15" },
    ];
    const from = "2026-01-01",
      to = "2027-01-01";
    expect(personalPay({ items, summary }, from, to)).toMatchObject({
      settled: [
        { currency: "CNY", amount: "12" },
        { currency: "USD", amount: "15" },
      ],
      support: ["奖励"],
    });
    items[0]!.period.startsAt = "2025-12-31";
    expect(personalPay({ items, summary }, from, to)).toEqual({
      settled: [],
      support: [],
    });
    run.status = "pending";
    expect(personalPay({ items, summary }, from, to).settled).toHaveLength(0);
  });
});
describe("authenticated sources", () => {
  it("reads each page, requests only self, checks identity again, and tolerates optional failures", async () => {
    const x = input(["02-15", "04-15"]),
      urls: string[] = [];
    x.me.permissions.push({
      permission: "payroll.view_own",
      scopeId: null,
      scopeKind: "self",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        urls.push(url);
        expect(init.cache).toBe("no-store");
        expect(init.credentials).toBe("include");
        if (url === "/api/me") return Response.json(x.me);
        if (url.startsWith("/api/analytics/")) return Response.json(x.summary);
        if (url.startsWith("/api/reimbursements?ownOnly=true"))
          return Response.json({
            items: [{ id: "r", membershipId: "self", status: "approved" }],
          });
        if (url.startsWith("/api/work-sessions"))
          return Response.json(
            url.includes("before=cursor")
              ? { items: [fact("02-15")] }
              : { items: [fact("04-15")], nextCursor: "cursor" },
          );
        return Response.json({ error: "forbidden" }, { status: 403 });
      }),
    );
    const r = await loadYear(x.me, 2026, new AbortController().signal, now);
    expect(r.picks).toHaveLength(2);
    expect(r.pay?.expenses).toBe(1);
    expect(urls[0]).toContain("memberIds=self");
    expect(urls.filter((p) => p.includes("analytics"))).toHaveLength(1);
    expect(urls.at(-1)).toBe("/api/me");
  });
  it("keeps the organization scope aggregate and avoids side-effectful management reads", async () => {
    const me = member(true),
      urls: string[] = [];
    me.permissions.push({
      permission: "payroll.configure",
      scopeId: null,
      scopeKind: "organization",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        return Response.json(url === "/api/me" ? me : input(["02-15"]).summary);
      }),
    );
    const view = await loadYear(me, 2026, new AbortController().signal, now);
    expect(view.org).toBe(true);
    expect(view.pay).toBeUndefined();
    expect(urls).toHaveLength(3);
    expect(urls.some((url) => url.startsWith("/api/payroll/"))).toBe(false);
    expect(urls[0]).not.toContain("memberIds");
  });
  it("allows every signed-in member an own summary without requesting restricted detail", async () => {
    const me = { ...member(), permissions: [] },
      routes: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        routes.push(url);
        return Response.json(
          url === "/api/me"
            ? me
            : url.includes("/activity")
              ? { days: 2, reviews: 0, joinedAt: null }
              : input(["08-03"]).summary,
        );
      }),
    );
    const report = await loadYear(me, 2026, new AbortController().signal, now);
    expect(report.org).toBe(false);
    expect(report.name).toBe(me.user.displayName);
    expect(
      routes.some(
        (url) => url.includes("work-sessions") || url.includes("payroll"),
      ),
    ).toBe(false);
  });
  it("fails closed on a new account or revoked permissions", async () => {
    const me = member();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url === "/api/me" ? { ...me, permissions: [] } : input().summary,
        ),
      ),
    );
    await expect(
      loadYear(me, 2026, new AbortController().signal, now),
    ).rejects.toThrow("登录范围已变化");
    expect(audience({ ...me, permissions: [] })).toBe("self");
  });
});
