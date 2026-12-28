import { expect, it } from "vitest";
import { workDraftHints, type ReviewIntake } from "./review-guidance.js";

const draft = { content: "复测移动端日历预约", result: "跨日冲突已阻止并保留原会议" };
const evidence = { text: "", url: "", files: [] };
const intake: ReviewIntake = {
  contentReview: true,
  requireResult: true,
  external: true,
  continuousHours: 8,
  delayMinutes: 15,
};

it("uses the effective policy and prompts only for the material actually provided", () => {
  const hints = (url: string) =>
    workDraftHints(draft, { ...evidence, url }, 28800, false, false, intake, "materials").join(" ");
  expect(hints("https://docs.qq.com/doc/Dexample")).toContain("腾讯文档");
  expect(hints("https://docs.qq.com/doc/Dexample")).not.toContain("仓库");
  expect(hints("https://github.com/company/business")).toContain("仓库首页");
  expect(hints("https://github.com/company/business/tree/new")).toBe("");
  expect(hints("")).toContain("可以只提交工作说明");
  expect(workDraftHints(draft, evidence, 2000, false, true, intake)).toEqual([]);
  expect(workDraftHints(draft, evidence, 2000, false, false, { ...intake, contentReview: false })).toEqual([
    "请附一项审核人可见的文字、链接或文件。",
  ]);
});

it("surfaces missing results, vague claims, rest checks and conflicting release scope at the relevant step", () => {
  const input = { ...draft, result: "" };
  const details = workDraftHints(input, evidence, 28800, false, false, intake, "details").join("");
  expect(details).toContain("需要工作结果");
  expect(details).toContain("未记休息");
  expect(details).not.toContain("独立依据");
  expect(workDraftHints(input, evidence, 28800, true, false, intake, "details").join("")).not.toContain(
    "未记休息",
  );
  expect(
    workDraftHints(
      { ...draft, result: "发布成功" },
      { ...evidence, text: "仅本地已通过" },
      3600,
      false,
      false,
      intake,
      "materials",
    )[0],
  ).toContain("测试环境");
  expect(
    workDraftHints(
      { content: "完成工作任务", result: "已完成" },
      evidence,
      3600,
      false,
      false,
      intake,
      "details",
    ).join(""),
  ).toContain("工作内容缺少");
});
