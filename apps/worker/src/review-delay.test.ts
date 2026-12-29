import { expect, it } from "vitest";
import { offlineDelay } from "./review-delay.js";

it("respects the chosen window for both channels and shorter scheduled deadline reminders", () => {
  const notice = {dedupeKey: "review:1:1:work_proof", digestAt: new Date(90000), createdAt: new Date(0)};
  expect(offlineDelay(undefined, notice)).toBe(15 * 60_000);
  expect(offlineDelay({digestMinutes: 3}, notice)).toBe(180000);
  expect(offlineDelay({digestMinutes: 60}, {...notice, dedupeKey:"review:1:1:due"})).toBe(90000);
  expect(offlineDelay({digestMinutes: 0}, notice)).toBe(900000);
});
