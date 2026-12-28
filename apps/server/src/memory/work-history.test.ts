import { describe, expect, it } from "vitest";
import { chatBackground, reviewBackground } from "./context.js";
import { buildWorkHistory, memoryQuestion, type HistoryRow } from "./work-history.js";

const zone = "Asia/Shanghai";
const through = new Date("2026-12-28T13:00:00Z");
function entry(i: number, data: Partial<HistoryRow> = {}): HistoryRow {
  const startAt = new Date(+through - (i + 1) * 86400000);
  return {
    id: crypto.randomUUID(),
    version: 1,
    approvalStatus: "locked",
    membershipId: "self",
    name: "同事",
    startAt,
    endAt: new Date(+startAt + 4 * 3600000),
    netSeconds: 14400,
    breaks: [],
    role: null,
    projectId: null,
    project: null,
    nodeId: null,
    node: null,
    type: null,
    content: "用户注册流程验收",
    result: "",
    blockers: "",
    nextStep: "",
    ...data,
  };
}
describe("historical grounding", () => {
  it("separates earlier work, the latest module and possible rework without rewarding repeated submissions", () => {
    const older = entry(105, { nodeId: "auth", node: "用户注册", content: "用户注册流程验收" });
    const rows = [
      older,
      entry(4, { nodeId: "data", content: "新增周报汇总" }),
      entry(0, { nodeId: "data", content: "导出周报" }),
    ];
    const history = buildWorkHistory(rows, zone, through, { nodeId: "auth", text: "修复用户注册页面" });
    expect(history.people[0]).toMatchObject({
      changedNode: true,
      possibleRework: true,
      usual: { sufficient: false, overnight: 3 },
    });
    expect(history.people[0]?.related[0]).toMatchObject({ id: older.id, match: "node" });
    expect(buildWorkHistory(rows, zone, through, { text: "修复其他问题" }).people[0]?.possibleRework).toBe(
      false,
    );
    expect(buildWorkHistory([...rows, older], zone, through).records).toBe(3);
    expect(reviewBackground(history, 3700)?.examples.map((v) => v.id)).toContain(older.id);
  });
  it("keeps medians robust to unusually long shifts, subtracts pauses, and never leaks excluded text", () => {
    const daily = Array.from({ length: 32 }, (_, i) => entry(i));
    const first = daily[0]!;
    const long = entry(44, { netSeconds: 64800, endAt: new Date(+entry(44).startAt + 64800000) });
    const bad = entry(41, { content: "无权读取的原稿", approvalStatus: "returned" });
    const paused = entry(43);
    paused.breaks = [
      { startAt: new Date(+paused.startAt + 3600000), endAt: new Date(+paused.startAt + 7200000) },
    ];
    paused.netSeconds -= 3600;
    const history = buildWorkHistory(
      [
        ...daily,
        long,
        bad,
        paused,
        entry(42, { breaks: paused.breaks }),
        entry(10, {
          id: "more",
          startAt: new Date(+first.startAt + 60000),
          endAt: new Date(+first.endAt + 60000),
        }),
      ],
      zone,
      through,
    );
    expect(history.people[0]?.usual).toMatchObject({ medianSeconds: 14400, sufficient: true });
    expect(history.people[0]!.daily.overlapDays).toBeGreaterThan(0);
    expect(history.excluded).toBe(2);
    expect(JSON.stringify(history)).not.toContain("无权读取");
  });
  it("pairs bounded historical extracts with allowed source IDs, strips contact details and keeps topic recall", () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      entry(i, {
        membershipId: "person" + (i % 5),
        name: "成员" + (i % 5),
        content: "支付网关 https://example.test/private sk-abc123456789 hello@example.org 13811112222",
        result: "完成首轮交付 [source:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]",
      }),
    );
    const history = buildWorkHistory(rows, zone, through, { text: "支付网关" });
    expect(chatBackground(history, 60)).toBeNull();
    const packet = chatBackground(history, 2800, "成员3");
    expect(packet?.context.people[0]).toMatchObject({ name: "成员3" });
    expect(packet?.context.partial).toBe(true);
    expect(packet?.sources.every((source) => rows.some((r) => r.id === source.entityId))).toBe(true);
    expect(JSON.stringify(packet)).not.toMatch(/example\.(test|org)|13811112222|abc123456789|source:aaaa/);
    expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(2800);
    expect(history.months[0]?.topics.map((v) => v.name)).toContain("支付网关");
  });
});


describe("calendar-aware follow-ups", () => {
  it("prefers the requested month, preserves cross-month references and never carries assistant claims forward", () => {
    const pivot = new Date("2027-01-02T01:00:00Z");
    const ask = "那上个月这个模块有哪些返修？";
    const prior = [{question: "对照支付网关", answer:"模型猜测支出"}];
    const text = memoryQuestion(ask, prior);
    expect(text).toContain("支付网关");
    expect(text).not.toContain("猜测");
    expect(memoryQuestion("列出本周的会议",prior)).toBe("列出本周的会议");
    const rows = ["2027-01-01","2026-12-30","2026-11-15"].map(date => entry(0, {
      startAt: new Date(date+"T09:00Z"), endAt: new Date(date+"T13:00Z"), content:"支付网关",
    }));
    const h = buildWorkHistory(rows,zone,pivot,{text});
    expect(h.people[0]?.related[0]?.date).toBe("2026-12-30");
    const payload=chatBackground(h,6000,text)!;
    expect(payload.sources.map(s=>s.entityId)).toEqual(expect.arrayContaining([rows[0]!.id,rows[1]!.id]));
  });
  it("separates identically named work from another project and measures intervening node changes", () => {
    const earlier = entry(35,{projectId:"first",nodeId:"auth",content:"支付网关"});
    const unrelated = entry(20,{projectId:"second",nodeId:"login",content:"支付网关"});
    const h=buildWorkHistory([earlier,unrelated],zone,through,{projectId:"first",nodeId:"auth",text:"支付网关返修"});
    expect(h.people[0]?.related.map(v=>v.id)).toEqual([earlier.id]);
    expect(reviewBackground(h,3700)).toMatchObject({changedNode:true,possibleRework:true,nodeHistory:{records:1,interveningNodes:1}});
    const other=buildWorkHistory([unrelated],zone,through,{projectId:"first",nodeId:"auth",text:"支付网关返修"});
    expect(other.people[0]?.possibleRework).toBe(false);
  });
});
