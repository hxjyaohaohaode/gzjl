import { it, expect } from "vitest";
import { answerPreview } from "./answer-preview.js";

it("only displays a complete prefix of summary, hiding references and unpaired surrogates", () => {
  const raw =
    '{"title":"title","summary":"答复\\n\\u4e2d\\ud83d\\ude00[source:123]结束","highlights":["private"]}';
  for (let n = 1; n <= raw.length; n++) {
    const piece = answerPreview(raw.slice(0, n));
    expect("答复\n中😀结束".startsWith(piece)).toBe(true);
    expect(piece).not.toMatch(/[\uD800-\uDBFF]$/);
  }
  expect(answerPreview(raw)).toBe("答复\n中😀结束");
  expect(answerPreview('{"notes":{"summary":"untrusted"}}')).toBe("");
  expect(answerPreview('{"summary":"escaped \\"quote')).toBe('escaped "quote');
});

it("keeps streaming beyond the former 12000-character preview boundary", () => {
  const summary = "核对里程碑。".repeat(2600) + "结论完成";
  expect(answerPreview(JSON.stringify({ summary }))).toBe(summary);
});
