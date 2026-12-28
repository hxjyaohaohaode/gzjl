import { expect, it } from "vitest";
import { answerParagraphs, canonicalMarkers, streamingText } from "./answer-markers.js";

it("recognizes only complete references and keeps internal markers out of partial answers", () => {
  const id = "abb51a3c-7c4d-4aa4-9d46-7a00f35ae744";
  const marker = "[a bb51a3c-7c4d-4aa4-9d46-7a00f35ae744]";
  expect(canonicalMarkers("会议" + marker)).toBe("会议[source:" + id + "]");
  expect(canonicalMarkers("会议[source:" + id + "]")).toBe("会议[source:" + id + "]");
  expect(canonicalMarkers("[待填写] [9:00] [1]")).toBe("[待填写] [9:00] [1]");
  for (let i = 1; i <= marker.length; i++) expect(streamingText("会议" + marker.slice(0, i))).toBe("会议");
});

it("keeps source groups with Chinese sentences, preserves decimal points and does not break bracketed user text", () => {
  const a = "[source:10872274-8861-4760-b144-0da5d9a47faa]";
  const b = "[source:20872274-8861-4760-b144-0da5d9a47fab]";
  expect(answerParagraphs("会议排在 17:00 " + a + " " + b + "。建议再留 1.5 小时 " + b + "。")).toEqual([
    "会议排在 17:00 " + a + " " + b + "。",
    "建议再留 1.5 小时 " + b + "。",
  ]);
  expect(answerParagraphs("原单[附件] 说明 " + a + " 结论 " + b + "\n\n另行核对")).toEqual([
    "原单[附件] 说明 " + a,
    "结论 " + b,
    "另行核对",
  ]);
});
