import { reviewPolicySchema } from "@workbench/shared";

// An unread item has two independent clocks: creation and the last visible
// device. Both channels use the same organization setting, even after a change.
export function offlineDelay(policy: unknown, notice: { dedupeKey: string; digestAt: Date | null; createdAt: Date }) {
  const value = (policy as { digestMinutes?: unknown } | null)?.digestMinutes;
  const parsed = reviewPolicySchema.shape.digestMinutes.safeParse(value);
  const minutes = parsed.success ? parsed.data : reviewPolicySchema.shape.digestMinutes.parse(undefined);
  const delay = minutes * 60_000;
  if (notice.dedupeKey.endsWith(":due") && notice.digestAt)
    return Math.min(delay, Math.max(0, +notice.digestAt - +notice.createdAt));
  return delay;
}
