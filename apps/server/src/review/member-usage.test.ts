import { expect, it } from "vitest";
import { memberUsage } from "./member-usage.js";

it("groups by organizational hours, leap days and months without treating a missing receipt as a known zero", () => {
  const row = { task: "assistant_chat", input: 13, output: 7, scope: { scope: "self", conversationId: "topic" } };
  const usage = memberUsage(
    [
      { ...row, local: "2024-02-29 00" },
      { ...row, local: "2024-02-29 23" },
      { ...row, local: "2024-02-28 22", output: null },
      { ...row, local: "2024-01-01 01", scope: { scope: "team", conversationId: "topic" } },
      { ...row, local: "2023-12-31 22" },
    ],
    "2024-02-29",
    "2024",
  );
  expect(usage.today).toMatchObject({ input: 26, output: 14, count: 2, chats: 1, unknown: 0 });
  expect(usage.today.bins[23]).toMatchObject({ count: 1, output: 7 });
  expect(usage.month.bins).toHaveLength(29);
  expect(usage.month.bins[28]).toMatchObject({ input: 26, count: 2 });
  expect(usage.year).toMatchObject({ input: 52, output: 21, count: 4, chats: 2, unknown: 1 });
  expect(usage.year.bins[1]).toMatchObject({ input: 39, output: 14, count: 3 });
});
