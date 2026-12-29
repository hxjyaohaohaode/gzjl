import { describe, it, expect } from "vitest";
import { reviewTime, reviewDigest, reviewPolicySchema, expenseCheck, type WorkSample } from "./review.js";

function shift(id: string, date: string, hours: number): WorkSample {
  const startAt = new Date(date);
  return { id, startAt, endAt: new Date(+startAt + hours * 3600000), netSeconds: hours * 3600, breaks: [] };
}
describe("有边界的工时核验", () => {
  it("separates a familiar overnight interval from a risk conclusion", () => {
    const night = shift("night", "2026-12-26T14:00Z", 6.5);
    const history = Array.from({ length: 20 }, (_, i) =>
      shift("prev" + i, new Date(+night.startAt - (i + 1) * 86400000).toISOString(), 6.5),
    );
    const r = reviewTime([night, ...history], "Asia/Shanghai", "night");
    expect(r.days.map((d) => d.seconds)).toEqual([23400, 16200]);
    expect(r.history?.recent).toMatchObject({
      adequate: true,
      overnight: 20,
      sessions: { count: 20, mean: 23400 },
    });
    expect(r.history?.recent.starts).toEqual({ startHour: 22, endHour: 1, count: 20 });
    expect(r.history?.recent.ends).toEqual({ startHour: 4, endHour: 7, count: 20 });
    expect(r.flags).toEqual(["较长连续时段，未记空档"]);
    expect(r.continuous).toBe(23400);
    expect(r.rolling).toBe(23400);
  });
  it("keeps unresolved submissions in overlap checks and out of the approved baseline", () => {
    const current = shift("target", "2026-12-26T14:00Z", 2);
    const rows = ["approved", "pending_review", "returned", "rejected"].map((approvalStatus, i) => ({
      ...shift(String(i), new Date(+current.startAt - (i + 1) * 86400000).toISOString(), i + 1),
      approvalStatus,
    }));
    const disputed = { ...current, id: "unresolved", approvalStatus: "pending_review" };
    const timeline = reviewTime([current, ...rows, disputed], "Asia/Shanghai", "target");
    expect(timeline.history?.quarter).toMatchObject({
      sessions: { count: 1, mean: 3600 },
      days: { count: 1, mean: 3600 },
      starts: null,
    });
    expect(timeline.flags).toContain("存在重复覆盖");
  });
  it("uses actual instants through spring and autumn DST transitions", () => {
    for (const [d, h] of [
      ["2026-03-08T08:00Z", 23],
      ["2026-11-01T07:00Z", 25],
    ] as const) {
      const r = reviewTime(
        [shift("a", d, 12), shift("b", new Date(Date.parse(d) + 43200000).toISOString(), h - 12)],
        "America/Los_Angeles",
      );
      expect(r.days.map((v) => v.seconds)).toEqual([h * 3600]);
      expect(r.rolling).toBe(Math.min(h, 24) * 3600);
    }
  });
  it("counts a break only once and detects simultaneous submissions", () => {
    const a = shift("a", "2026-07-15T10:00Z", 6),
      b = shift("b", "2026-07-15T11:00Z", 3);
    a.breaks = [{ startAt: new Date("2026-07-15T12:00Z"), endAt: new Date("2026-07-15T13:00Z") }];
    a.netSeconds -= 3600;
    const r = reviewTime([b, a], "UTC", "a");
    expect(r.days[0]).toMatchObject({ declared: 28800, seconds: 21600, overlap: 7200 });
    expect(r.history?.recent.adequate).toBe(false);
    expect(r.discrepancies).toEqual([]);
    expect(reviewTime([{ ...a, netSeconds: 1 }], "UTC").discrepancies).toEqual(["a"]);
  });
  it("detects 3 consecutive and 5 in 7 days without equating them to fraud", () => {
    const days = [1, 2, 3, 5, 7].map((i) => shift(String(i), "2026-09-0" + i + "T03:00Z", 14));
    expect(reviewTime(days, "UTC", "2").flags).toEqual(
      expect.arrayContaining(["连续三天高负荷", "七天内五天高负荷"]),
    );
    expect(reviewTime(days, "UTC", "7").flags).not.toContain("连续三天高负荷");
    expect(reviewTime(days, "UTC", "2", reviewPolicySchema.parse({ dailyHours: 15 })).flags).not.toContain(
      "自然日累计较长",
    );
  });
  it("clips both ends to an authorised range and ignores planned time outside it", () => {
    const r = reviewTime([shift("1", "2026-10-14T00:00Z", 7)], "UTC", undefined, undefined, {
      startAt: new Date("2026-10-14T01:00Z"),
      endAt: new Date("2026-10-14T02:01Z"),
    });
    expect(r.rolling).toBe(3660);
    expect(r.flags).toEqual([]);
  });
  it("defaults to manual decisions and grouped notices and rejects out of range cost policy", () => {
    expect(reviewPolicySchema.parse({})).toMatchObject({
      approve: false,
      mode: "off",
      returnMissing: false,
      external: false,
      emails: true,
    });
    expect(() => reviewPolicySchema.parse({ dailyCalls: -1 })).toThrow();
  });
});
it("reconciles refunds and allocation to micro units without float conversion", () => {
  expect(expenseCheck("0.3", "0.1", "0", "0.20")).toEqual({ matches: true, balance: "0.20", difference: "0.00" });
  expect(expenseCheck("99999999999999.123456", "0", "0.000001", "99999999999999.123454")).toMatchObject({
    difference: "-0.000001",
    matches: false,
  });
  expect(expenseCheck("100", "101", "0", "0").matches).toBe(false);
  for (const v of ["-1", "1.0000001", "12e10", "1,000"]) expect(() => expenseCheck(v, "0", "0", "1")).toThrow();
});
it("limits digest links to the application and avoids leaking private notes", () => {
  const digest = reviewDigest(
    [
      { type: "missing_result", path: "/work?record=1" },
      { type: "expense_pass", path: "/reimbursements" },
    ],
    "https://local.test",
  );
  expect(digest.subject).toContain("2 项");
  expect(digest.text).toContain("https://local.test/work?record=1");
  expect(digest.text).toContain("报销复审已通过");
  expect(() => reviewDigest([{ type: "corrected", path: "//unknown.example" }], "https://local.test")).toThrow();
});

it("renders local deadlines and gives category-specific instructions without quoting private text", async () => {
  const { noticeCategory } = await import("./review.js");
  expect(noticeCategory("work_return", "时间重叠")).toEqual("work_time");
  expect(noticeCategory("work_return", "需补正 · 交付依据。时段无误，截图仅显示公告")).toBe("work_proof");
  expect(noticeCategory("work_time", "需补正 · 交付依据。请从时段内选一次操作")).toBe("work_proof");
  expect(noticeCategory("work_return", "需补正 · 工作内容。截图只提到审核时长")).toBe("work_task");
  expect(noticeCategory("work_return", "需补正 · 工时与过程。已确认起止时间")).toBe("work_process");
  const misplaced = "需补正 · 工作结果。两单结果可能填反，若跨时段延续请写明衔接。";
  for (const notice of ["work_return", "again", "work_time", "work_proof"] as const)
    expect(noticeCategory(notice, misplaced)).toBe("work_placement");
  expect(noticeCategory("missing_result", misplaced)).toBe("missing_result");
  const placement = reviewDigest([{type:"work_placement",path:"/work?record=1&version=2"}],"https://local.test");
  expect(placement.text).toContain("工作结果归属");
  expect(placement.html).toContain("衔接点");
  expect(placement.text).not.toMatch(/休息区间|起止时间/);
  expect(noticeCategory("expense_return", misplaced)).toBe("expense_return");
  expect(noticeCategory("expense_return", "需补正 · 工作内容。发票原件")).toBe("expense_receipt");
  expect(noticeCategory("expense_return", "金额和退款不符")).toEqual("expense_amount");
  expect(noticeCategory("expense_return", "缺发票原件")).toEqual("expense_receipt");
  const digest = reviewDigest(
    [{ type: "work_time", path: "/work?record=1&version=2", due: new Date("2026-12-27T19:00:00Z") }],
    "https://local.test",
    "Asia/Shanghai",
  );
  expect(digest.text).toContain("12月28日 03:00");
  expect(digest.html).toContain("record=1&amp;version=2");
  expect(digest.text).toContain("休息区间");
});

it("uses locked late shifts as the long baseline, never a disputed or inconsistent prior row",()=>{
  const current=shift("now","2026-12-27T14:00:00Z",3);
  const locked=Array.from({length:22},(_,i)=>({
    ...shift("old-"+i,new Date(+current.startAt-(105+i)*86400000).toISOString(),3),
    approvalStatus:"locked",
  }));
  const mistake={...locked[1]!,id:"invalid",netSeconds:1};
  const past=reviewTime([...locked,current,mistake,{...locked[0]!,id:"appeal",approvalStatus:"returned"}],
    "Asia/Shanghai",current.id);
  expect(past.baselineDays).toBe(180);
  expect(past.history?.longTerm).toMatchObject({overnight:22,adequate:true,sessions:{count:22,median:10800}});
  expect(past.discrepancies).toEqual(["invalid"]);
  expect(past.flags).toEqual([]);
  expect(reviewTime([{...current,netSeconds:10},...locked],"Asia/Shanghai",current.id).flags)
    .toContain("时长与休息算式不符");
});

it("subtracts both employees' recorded pauses and counts the same minutes only once",()=>{
  const a=shift("a","2026-12-01T20:00Z",2);
  const b=shift("b","2026-12-01T20:00Z",1);
  a.breaks=[{startAt:new Date("2026-12-01T20:20Z"),endAt:new Date("2026-12-01T20:30Z")}];
  b.breaks=[{startAt:new Date("2026-12-01T20:50Z"),endAt:new Date("2026-12-01T21:00Z")}];
  a.netSeconds-=600;b.netSeconds-=600;
  const r=reviewTime([a,b,shift("c","2026-12-01T20:00Z",0.25)],"UTC","a");
  expect(r.overlaps.map(v=>v.seconds)).toEqual([1200,1200]);
  expect(r.breakSeconds).toBe(600);
  expect(r.days[0]?.seconds).toBe(7200);
});
it("applies configurable high-load clusters and refuses invalid timing policies",()=>{
  const policy=reviewPolicySchema.parse({dailyHours:10,highStreak:4,highWeek:4,highFortnight:4,delayMinutes:23});
  const shifts=[1,2,3,4].map(i=>shift(String(i),"2026-12-0"+i+"T01:00Z",11));
  const result=reviewTime(shifts,"UTC","4",policy);
  expect(result.flags).toContain("连续 4 天高负荷");
  expect(result.recentLoad[0]?.highDays).toBe(4);
  expect(reviewPolicySchema.safeParse({delayMinutes:0}).success).toBe(false);
  for(const schedule of ["9","12,10","0,1","20,","abc","900000"]){
    expect(reviewPolicySchema.safeParse({retrySeconds:schedule}).success).toBe(false);
  }
});
