import { expect, it, vi } from "vitest";
import { aiGenerationOptionsSchema, type AiChatProvider } from "@workbench/shared";
import { runTools } from "./tool-loop.js";
import { reportMatches, submittedReport } from "./submitted-report.js";
import { classifyWork, sourceScope } from "./investigation.js";
import { indexCommits, inspectCommit } from "./github-activity.js";
import { analyzeChanges, readChanges } from "./github-files.js";

it("narrows uploaded ledgers to an authorized branch, actor and time without following embedded links", async () => {
  const text = "# 开发工作汇总与审核记录\n| 分支 | `feat/panel` |\n| 提交总数 | 2 个，已推送 |\n" +
    "| 14:25:00 | `afafafa` | 界面 |\n| 14:40:00 | https://github.com/other/account/commit/badbeef |";
  const file = { source: "附件正文或识别结果", parts: [{ at: "文本第 1 段", text }], weak: true, id:"a", version:1, fingerprint:"f" };
  const trace = submittedReport("修订面板", [file]);
  expect(trace).toEqual({branches:["feat/panel"], prefixes:["afafafa"]});
  for (const t of ["没有提交代码", "本次不涉及分支", "仅本地调试"])
    expect(submittedReport(t, [file])).toBeUndefined();
  for (const invalid of [
    {...file, source: "other.com"}, {...file, parts: [{ at: "截图 · 第 1 行", text, score: 1 }]},
    {...file, parts: [{ at: "正文", text: text.replace("已推送","未推送") }]},
    {...file, parts: [{ at: "正文", text: text.replace("feat/panel","../escape") }]},
    {...file, parts: [{ at: "正文", text: text.replace("afafafa","example") }]},
  ]) expect(submittedReport("提交报告", [invalid])).toBeUndefined();
  const head = "ff".repeat(20);
  const get = vi.fn(async (url: string) => url.startsWith("branches?")
    ? [{name: "main",commit:{sha}}, {name:"feat/panel",commit:{sha:head}}]
    : [commit(), commit(head, window.endAt.toISOString()), commit(head, window.startAt.toISOString(), 77)]);
  const result = await indexCommits(get,author,window,trace!.branches);
  expect(get).toHaveBeenCalledTimes(2);
  expect(get.mock.calls[1]![0]).toContain("sha="+head);
  expect(result).toMatchObject({complete:true,branchCount:1,commits:[{sha,branches:["feat/panel"]}]});
  expect(reportMatches(trace!,result.commits).matchedInWindow).toBe(1);
  expect(reportMatches(trace!,[{sha},{sha:"afafafa"+"0".repeat(33)}]).matchedInWindow).toBe(0);
  expect((await indexCommits(get,author,window,["missing"])).complete).toBe(false);
});

const author = { id: 42, login: "alice" };
const sha = "af".repeat(20);
const window = {
  membershipId: "member", organizationId: "organization",
  startAt: new Date("2026-08-21T14:00Z"), endAt: new Date("2026-08-21T18:00Z"),
};
function commit(key = sha, date = window.startAt.toISOString(), id = 42) {
  return { sha: key, author: { ...author, id }, commit: { author: { date }, committer: { date }, message: "修复订单接口" } };
}
const provider: AiChatProvider = {
  apiKey: "local-only", model: "deepseek-v4.1-flash", maxOutputTokens: 4096, baseUrl: "https://model.invalid",
  generationOptions: aiGenerationOptionsSchema.parse({}),
};

it("selects only the relevant evidence domain from the actual application", () => {
  for (const text of ["修复登录接口", "联调订单搜索", "整理文档并部署前端", "把 CI 跑通", "调整组件", "重构代码"])
    expect(classifyWork(text)).toBe("code");
  for (const text of ["会议沟通设计方案", "整理课程讲义", "腾讯文档校订", "录制视频", "没有提交代码，撰写手册"])
    expect(classifyWork(text)).toBe("other");
});

it("deduplicates across heads and checks login, immutable account ID and the half-open work window", async () => {
  const responses = vi.fn(async (path: string) => {
    if (path.startsWith("branches?")) return [{ name: "main", commit: { sha } },
      { name: "feature", commit: { sha:"e".repeat(40) } }];
    const params = new URLSearchParams(path.split("?")[1]);
    expect(params.get("author")).toBe("alice");
    expect(params.get("since")).toBe(window.startAt.toISOString());
    expect(params.get("until")).toBe(window.endAt.toISOString());
    return [commit(), commit("b".repeat(40), window.endAt.toISOString()),
      commit("c".repeat(40), window.startAt.toISOString(), 43), { ...commit("d".repeat(40)), author: null }];
  });
  const found = await indexCommits(responses, author, window);
  expect(found).toMatchObject({ branchCount: 2, complete: true, headsRead: 2 });
  expect(found.commits).toHaveLength(1);
  expect(found.commits[0]?.branches.sort()).toEqual(["feature", "main"]);
  const detail = await inspectCommit(async path => path.includes("check-runs")
    ? {total_count:0,check_runs:[]} : { ...commit(), files:[{filename:"a.ts",patch:"+order test-secret",status:"modified",additions:1,deletions:0}] },
    author, found.commits[0]!, "order");
  expect(detail).toMatchObject({ strong: false, checks: 0, substantive: 1, matches: ["order"] });
  expect(JSON.stringify(detail)).not.toContain("test-secret");
  await expect(inspectCommit(async () => ({ ...commit(), author: null, files:[] }), author, found.commits[0]!, "orders")).rejects.toThrow();
});

it("processes every file before compression, keeps a late matching module and rejects shifting pages", async () => {
  const files = Array.from({length: 224}, (_, i) => ({filename: (i === 223 ? "critical/" : "src/") + i + ".ts",
    additions: 1, deletions: 1, status: "modified", patch: i === 223 ? "+订单搜索 PRIVATE_TOKEN" : "+unrelated"}));
  const result = await readChanges(async path => {
    const n = Number(new URLSearchParams(path.split("?")[1]).get("page") ?? "1");
    return { sha, files: files.slice((n-1)*100, n*100) };
  }, {sha,initial:files.slice(0,30)});
  const summary = analyzeChanges(result.files, "订单搜索");
  expect(result.complete).toBe(true);
  expect(summary).toMatchObject({files:224,inspected:224,additions:224,deletions:224,moduleCount:2});
  expect(summary.paths).toContain("critical/223.ts");
  expect(summary.matches).toContain("订单搜");
  expect(JSON.stringify(summary)).not.toContain("PRIVATE_TOKEN");
  expect(JSON.stringify(summary).length).toBeLessThan(1600);
  await expect(readChanges(async () => ({sha:"b".repeat(40),files}),{sha,initial:files.slice(0,30)})).rejects.toThrow();
  await expect(readChanges(async () => ({sha,files: files.slice(0,100)}),{sha,initial:files.slice(0,30)})).rejects.toThrow();
});

it("requires scoped parameters, deduplicates calls and returns real tool results to the next turn", async () => {
  const name = "find_my_github_commits" as const;
  const search = vi.fn(async () => ({ count: 4 }));
  let calls = 0;
  const outcome = await runTools(provider, 100000, {}, { [name]: search }, async body => {
    const { messages, tools, thinking } = JSON.parse(body);
    expect(thinking.type).toBe("disabled");
    expect(tools[0].function.parameters.additionalProperties).toBe(false);
    expect(messages).toHaveLength(2);
    calls++;
    return { choices:[{ message:{tool_calls:[1,2].map(id => ({
      id: String(id),type:"function" as const,function:{name,arguments:"{}"},
    }))} }] };
  });
  expect(outcome).toBe("complete");
  expect(search).toHaveBeenCalledTimes(1);
  expect(calls).toBe(1);
  const bad = await runTools(provider, 100000, {}, { [name]: search }, async () => ({
    choices:[{message:{tool_calls:[{id:"bad", type:"function", function:{name,arguments:'{"repo":"other","user":"someone"}'}}]}}],
  }));
  expect(bad).toBe("invalid_call");
  expect(search).toHaveBeenCalledTimes(1);
  expect(await runTools(provider, 8, {}, { [name]: search }, async () => { throw new Error(); })).toBe("context_bound");
});

it("uses the submitted material even on technical tasks and honors local or no-push statements", () => {
  for (const task of ["前端联调，截图见附件", "修复订单接口", "未新建分支，调试本地数据库", "正在做另一个项目的功能模块",
    "我根本就没有新建分支或者提交新的分支", "调整其他分支的方案和布局", "检查用户端构建失败记录"])
    expect(sourceScope(task, true),task).toBe("submitted");
  for (const task of ["未推送代码，修复订单接口", "编写前端部署手册文档", "开会评审前端组件", "仅在本地调试接口", "录制课程"])
    expect(sourceScope(task, false), task).toBe("context");
  expect(sourceScope("修复订单接口",false)).toBe("discovery");
  for (const task of ["更新了课程分支", "已推送代码", "https://github.com/team/private/commit/abcdef12", "分支：release/v2"])
    expect(sourceScope(task,true),task).toBe("repository");
});
