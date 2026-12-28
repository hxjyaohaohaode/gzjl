import { expect, it } from "vitest";
import { readingIssue, reviewSummary } from "./explanation.js";

it("identifies the material that failed and keeps the actual conflicting assessment", () => {
  const unread = readingIssue([{ source: "GitHub", status: "已读" }, {
    source: "docs.qq.com", status: "未读", reason: "需要登录",
  }], 3);
  const summary = reviewSummary({
    subject: "发布课程", outcome: "发布课程", approved: false, seconds: 8400,
    unread, gaps: [], independent: 1, findings: [
      { claim: "完成界面", alternative: "", checks: [{ at: "代码", status: "supports" }] },
      { claim: "发布课程", alternative: "等待发布", explanation: "提交中仅有预览页面",
        checks: [{ at: "页面", status: "contradicts" }] },
    ],
  });
  expect(summary).toContain("第 2 项（docs.qq.com）需要登录");
  expect(summary).toContain("还有 1 项未读取");
  expect(summary).toContain("提交中仅有预览页面");
  expect(summary).toContain("原单");
});

it("distinguishes missing CI from failed checks and never asks for changes on approval", () => {
  const summary = reviewSummary({
    subject: "调整样式", outcome: "调整样式", approved: true, seconds: 900,
    github: { count: 1, inspected: 1, complete: true, commits: [{ files: 2, checks: 0 }] },
    unread: [], gaps: [], independent: 1, findings: [],
  });
  expect(summary).toContain("未提供 CI 结果");
  expect(summary).not.toMatch(/失败|相同内容|补充/);
});
