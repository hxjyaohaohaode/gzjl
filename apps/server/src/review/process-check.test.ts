import { expect, it } from "vitest";
import type { Result } from "./assessment.js";
import { analyzeChanges, type ChangeLocation } from "./github-files.js";
import { corroborateTests, pendingProcess, processTraces, tracedTask } from "./process-check.js";

const sha = "c".repeat(40);
const locations: ChangeLocation[] = [];
analyzeChanges(["package-lock.json", "handler.ts", "handler.test.ts"].map((filename, index) => ({
  filename, status: "modified", additions: 1, deletions: 0,
  patch: ["+{}", "+const order = getOrder()", "+expect(order).toEqual([])"][index]!,
})), "order", locations);
const receipt = { file: 3, declaration: 1, status: "pass" as const, head: sha, during: true,
  jobPassed: true, at: "2026-12-01T05:22:00Z", job: 1, run: 2, topics: [] };
const row = { sha, locations, receipts: [receipt], committedInWindow: true, reviewed: true,
  merge: false, patchGaps: 0, strong: false, corroborated: true };
const traces = processTraces([row]);
const at = "GitHub 提交 " + sha.slice(0, 12) + " · ";

it("ties a verified test to its changed file even when a generated file was skipped", () => {
  expect(locations.map(f => f.ordinal)).toEqual([2, 3]);
  expect(traces).toEqual([{ implementation: [at + "文件 1"], assertions: [at + "文件 2"], runs: [at + "用例回执 1"] }]);
  for (const change of [{ merge: true }, { reviewed: false }, { committedInWindow: false },
    { patchGaps: 1 }, { corroborated: false }, { receipts: [] }, { receipts: [{ ...receipt, during: false }] },
    { locations: [{ ...locations[0]!, terms:["unrelated"] }, locations[1]!] },
    { receipts: [{ ...receipt, file: 2 }] }, { receipts: [{ ...receipt, jobPassed: false }] },
    { receipts: [receipt, { ...receipt, status: "fail" as const }] }])
    expect(processTraces([{ ...row, ...change }])).toEqual([]);
});

it("bridges Chinese claims and changed code only with matching assertions and dated, passing receipts", () => {
  const parts:ChangeLocation[] = [];
  const metrics = analyzeChanges([
    { filename:"handler.ts",status:"modified",additions:1,deletions:0,patch:"+const x = request_window.count()" },
    { filename:"handler.test.ts",status:"added",additions:2,deletions:0,
      patch:"+test('concurrent requests across a minute boundary', () => {\n+expect(request_window.count()).toBe(2) })" },
  ], "对窗口内的请求计数，检查并发和分钟边界", parts);
  const ok = { ...receipt, file:2, topics:["并发","时间窗口","分钟边界"] };
  const base = { ...row,...metrics, checks:0, corroborated:false, locations:parts, receipts:[ok] };
  expect(base.matches).toEqual([]);
  const resolved = corroborateTests(base);
  expect(resolved).toMatchObject({ corroborated:true,strong:false });
  expect(resolved.matches).toEqual(expect.arrayContaining(["请求计数","时间窗口"]));
  expect(processTraces([resolved])).toHaveLength(1);
  const otherTest = { ...parts[1]!, assertionsAdded:0 };
  for (const alter of [
    { checks:1 }, { reviewed:false }, { merge:true }, { committedInWindow:false },
    { patchGaps:1 }, { inspected:1 }, { substantive:1 }, { locations:[parts[0]!,otherTest] },
    { locations:[{...parts[0]!,addedTopics:["时间窗口"]},parts[1]!] },
    { receipts:[] }, { receipts:[{...ok,file:1}] }, { receipts:[{...ok,during:false}] },
    { receipts:[{...ok,jobPassed:false}] }, { receipts:[{...ok,topics:["并发","并发"]}] },
    { receipts:[ok,{...ok,status:"fail" as const}] },
  ]) expect(corroborateTests({...base,...alter}).corroborated).toBe(false);
});

it("does not turn a filename, comment or deleted logic into added functionality", () => {
  const parts:ChangeLocation[] = [];
  const metrics = analyzeChanges([{ filename:"example.ts",status:"modified",additions:2,deletions:1,
    patch:"-request_window.count()\n+// example request_window.count()\n+return 0" }],
    "example 窗口请求计数", parts);
  expect(parts[0]!.addedTopics).toEqual([]);
  expect(metrics.matches).toEqual([]);
});

function opinion(places: string[], uncertain = false): Result {
  const checks = places.map(p => ({ at: at + p, status: "supports" as const, id: "repo", quote: "order" }));
  return { checks, claim: "订单读取", decision: uncertain ? "uncertain" : "supported",
    gap: uncertain ? "duration" : "none", workload: uncertain ? "uncertain" : "consistent",
    tasks: [{ ref:"T1", status:"supports", checks, reason:"核对订单与断言" }],
    nextStep:"", alternative:"", explanation:"核到了订单逻辑修改", bill:null };
}

it("reopens only an unexamined process question, never a disputed or already considered one", () => {
  const partial = opinion(["文件 1"], true);
  const full = opinion(["文件 1", "文件 2", "用例回执 1"]);
  expect(tracedTask(full,"repo",traces[0]!)).toBe("T1");
  expect(tracedTask(full,"repo",traces[0]!,"T2")).toBeUndefined();
  expect(tracedTask(full,"elsewhere",traces[0]!)).toBeUndefined();
  const plan = (a:Result, b:Result) => pendingProcess([a,b],"repo",traces,["T1"],()=>true);
  expect(plan(partial,full)?.slot).toBe(0);
  expect(plan(full,partial)?.slot).toBe(1);
  expect(plan(full,full)).toBeUndefined();
  expect(plan(partial,partial)).toBeUndefined();
  for (const changes of [{ gap:"dispute" as const }, { workload:"conflict" as const }, {tasks:[]},
    {tasks:full.tasks}, {checks:[{...partial.checks[0]!,status:"contradicts" as const}]}])
    expect(plan({...partial,...changes},full)).toBeUndefined();
  expect(pendingProcess([partial,full],"repo",traces,["T1"],()=>false)).toBeUndefined();
});
