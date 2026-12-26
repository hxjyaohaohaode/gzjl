// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "../api.js";
import { makeYear, type Summary, type Session, type YearInput } from "./model.js";
import { audience, period, invitationKey, invitationSeen, rememberInvitation } from "./scope.js";
import { annualPhase } from "@workbench/shared";
import { loadYear } from "./load.js";

const zone = "Asia/Shanghai",
  now = new Date("2026-12-26T07:12:00Z");
describe("annual invitation on this origin", () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  it("survives closing the tab and changing grants, but never crosses member, workspace or year", () => {
    const viewer = member();
    const key = invitationKey(viewer, 2026);
    expect(invitationSeen(key)).toBe(false);
    expect(rememberInvitation(key)).toBe(true);
    sessionStorage.clear();
    expect(invitationSeen(invitationKey(member(true), 2026))).toBe(true);
    expect(invitationSeen(invitationKey(viewer, 2027))).toBe(false);
    for (const other of [{ membershipId: "other" }, { organizationId: "other" }]) {
      expect(invitationSeen(invitationKey({ ...viewer, user: { ...viewer.user, ...other } }, 2026))).toBe(
        false,
      );
    }
  });
  it("keeps the seen flag from a tab opened before the update", () => {
    const key = invitationKey(member(), 2026);
    sessionStorage.setItem(key, "1");
    expect(invitationSeen(key)).toBe(true);
    sessionStorage.clear();
    expect(invitationSeen(key)).toBe(true);
  });
});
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
  it("uses only the Beijing 2026 year during the January season", () => {
    expect(period(new Date("2026-12-31T16:30:00Z"))).toMatchObject({
      year: 2026,
      seasonal: true,
      from: "2025-12-31T16:00:00.000Z",
      to: "2026-12-31T16:00:00.000Z",
    });
    expect(() => period(now, 2024)).toThrow();
    expect(() => period(now, 2027)).toThrow();
  });
  it("turns an all-zero padded series into just two greetings", () => {
    const x = input();
    x.summary.byDay.push({ date: "2026-02-01", seconds: 0 });
    expect(makeYear(x)).toMatchObject({
      rest: true,
      show: [1, 11],
      months: [],
      moment: null,
      voice: { key: "quiet" },
    });
    expect(makeYear({ ...x, pay: { expenses: 1, support: [], settled: [] } }).show).toEqual([1, 8, 11]);
  });
  it("drops unused months, selects an actual holiday and never inserts an absent date", () => {
    const x = input(["02-02", "09-23", "10-02", "11-12"]);
    x.work = [fact("09-23"), fact("11-12")];
    x.summary.byDay.push({ date: "2026-04-01", seconds: 0 }, { date: "2026-12-27", seconds: 4200 });
    const r = makeYear(x);
    expect(r.months.map((m) => m.month)).toEqual(["02", "09", "10", "11"]);
    expect(r.moment).toMatchObject({ date: "2026-09-23", label: "秋分" });
    expect(r.voice.key).toBe("return");
  });
  it("keeps the wheel on recorded days and redacts team and private content", () => {
    const x = input(["09-23", "10-10"]);
    x.work = [
      fact("09-23", "整理页面排版"),
      fact("10-10", "账号和密码"),
      { ...fact("10-10", "其他成员的工作"), membershipId: "someone-else" },
    ];
    const rows = makeYear(x).calendar;
    expect(rows[0]).toMatchObject({
      date: "2026-09-23",
      label: "秋分",
      detail: "整理页面排版",
      seconds: 3600,
    });
    expect(rows[1]?.detail).toBeUndefined();
    expect(makeYear({ ...x, org: true }).calendar.every((day) => !day.detail)).toBe(true);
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
    expect(r.show).toEqual([1, 4, 11]);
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
  it("retains the actual finish date when a session spans more than one midnight", () => {
    const x = input(["02-14", "02-15", "02-16"]);
    x.work = [{ ...fact("02-14"), endAt: "2026-02-16T08:00:00Z" }];
    expect(makeYear(x).moment).toMatchObject({ date: "2026-02-14", endDate: "2026-02-16", end: "16:00" });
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
    x.summary.byProject = [{ projectName: "研习", projectId: "p", seconds: 12300 }];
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
  it("uses inclusive Beijing dates, then seals and closes on the exact boundaries", () => {
    for (const [at, phase] of [
      ["2026-12-14T15:59:59.999Z", "closed"],
      ["2026-12-14T16:00Z", "live"],
      ["2026-12-31T15:59:59.999Z", "live"],
      ["2026-12-31T16:00Z", "sealed"],
      ["2027-01-03T03:59:59.999Z", "sealed"],
      ["2027-01-03T04:00Z", "closed"],
    ] as const)
      expect(annualPhase(Date.parse(at))).toBe(phase);
  });
  it("keeps approval states, the largest project and the work type tied to their own totals", () => {
    const x = input(["01-09", "01-10", "02-15", "04-11", "04-13"]);
    x.summary.byApproval = ["not_requested", "pending_review", "approved", "returned", "locked"].map(
      (status) => ({ status, seconds: 3600, count: 1 }),
    );
    x.summary.byProject = [
      { projectId: "p1", projectName: "留档", seconds: 600 },
      { projectId: "p2", projectName: "接线", seconds: 9000 },
    ];
    x.summary.byWorkType = [
      { workTypeId: "w1", workTypeName: "整理", seconds: 60 },
      { workTypeId: "w2", workTypeName: "测试", seconds: 9000 },
    ];
    x.work = [fact("01-09", "核对了节气的位置")];
    const y = makeYear(x);
    expect(y).toMatchObject({
      pending: 1,
      unsubmitted: 1,
      approved: 1,
      returned: 1,
      locked: 1,
      okSec: 3600,
      lockedSec: 3600,
      workType: "测试",
      project: { name: "接线", seconds: 9000 },
    });
    expect(y.subject).not.toBe("财务核对");
    expect(y.months.map((m) => m.seconds)).toEqual([7200, 3600, 7200]);
    expect(y.months.reduce((sum, m) => sum + m.seconds, 0)).toBe(y.total);
  });
  it("keeps unsupported assumptions and personal details out of the team narrative", () => {
    const x = input(["05-01", "05-02"]);
    x.work = [fact("05-01", "个人日记")];
    x.peers = [{ date: "2026-05-01", seconds: 5000 }];
    x.summary.byMember = [{ membershipId: "m1", seconds: 7200 }];
    x.pay = { settled: [{ currency: "CNY", amount: "9999.99" }], support: [] };
    const y = makeYear({ ...x, org: true });
    expect(y.show).not.toContain(7);
    expect(y.pay).toBeUndefined();
    expect(y.overlap).toBe(0);
    expect(JSON.stringify(y)).not.toContain("个人日记");
  });
  it("chooses the reviewed text from evidence independently of user id", () => {
    const x = input(["01-01"]);
    x.work = [fact("01-01", "核对发票")];
    expect(makeYear(x)).toMatchObject({
      voice: { invite: "那天写下的事，你还记得吗？" },
      subject: "财务核对",
      dailyAverage: 3600,
      averageSession: 3600,
    });
    expect(makeYear(input()).voice.invite).toBe("今天，想先问问你过得怎么样。");
  });
});
describe("authenticated sources", () => {
  function respond(me: Me, extra: object = {}) {
    const data = {
      ...input(["02-15", "04-15"]),
      ...me.user,
      permissions: me.permissions,
      name: me.user.displayName,
      phase: "live",
      org: me.user.isOwner,
      ...extra,
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(data));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  it("loads every month in a single private read", async () => {
    const me = member();
    const fetch = respond(me, { work: [fact("04-15"), fact("02-15")] });
    expect((await loadYear(me, 2026, new AbortController().signal)).picks).toHaveLength(2);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/annual/2026?scope=self",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("x-yearbook-format")).toBe("story-v2");
  });
  it("keeps team and personal reports separate, including for an owner", async () => {
    const me = member(true),
      ctrl = new AbortController();
    const fetch = respond(me);
    expect((await loadYear(me, 2026, ctrl.signal)).org).toBe(true);
    expect(fetch).toHaveBeenCalledWith("/api/annual/2026?scope=organization", expect.anything());
    respond(me, { org: false });
    expect((await loadYear(me, 2026, ctrl.signal, "self")).org).toBe(false);
    await expect(loadYear(member(), 2026, ctrl.signal, "organization")).rejects.toThrow();
  });
  it("returns self totals but rejects restricted data and non-campaign years", async () => {
    const me = { ...member(), permissions: [] },
      ctrl = new AbortController();
    respond(me);
    expect((await loadYear(me, 2026, ctrl.signal)).total).toBe(7200);
    for (const extra of [
      { pay: {} },
      { work: [] },
      { year: 2025 },
      { cutoff: "2026-02-30" },
      { cutoff: "2027-01-01" },
      { org: true },
      { membershipId: "other" },
      { organizationId: "other" },
    ]) {
      respond(me, extra);
      await expect(loadYear(me, 2026, ctrl.signal)).rejects.toThrow();
    }
    await expect(loadYear(me, 2025, ctrl.signal)).rejects.toThrow();
  });
  it("rejects another scope's note even if the compact highlights are empty", async () => {
    const me = member(true);
    const story = makeYear({ ...input(["01-02"]), org: true });
    for (const part of [
      { firstNote: "本人的记录" },
      { closing: { date: "2026-01-02", detail: "本人的记录" } },
      { sharedDay: { date: "2026-01-02", detail: "本人的记录" } },
      { moment: { date: "2026-01-02", detail: "本人的记录", seconds: 3600 } },
      { gain: { from: 0, to: 1 } },
    ]) {
      respond(me, { story: { ...story, ...part } });
      await expect(loadYear(me, 2026, new AbortController().signal)).rejects.toThrow("登录范围已变化");
    }
  });
  it("fails closed on revoked permissions", async () => {
    const me = member();
    respond(me, { permissions: [] });
    await expect(loadYear(me, 2026, new AbortController().signal)).rejects.toThrow("登录范围已变化");
    expect(audience({ ...me, permissions: [] })).toBe("self");
  });
});
