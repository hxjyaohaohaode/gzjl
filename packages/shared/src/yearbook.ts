export const annual2026 = {
  year: 2026,
  zone: "Asia/Shanghai",
  start: Date.parse("2026-01-01T00:00:00+08:00"),
  opens: Date.parse("2026-12-15T00:00:00+08:00"),
  freeze: Date.parse("2027-01-01T00:00:00+08:00"),
  closes: Date.parse("2027-01-03T12:00:00+08:00"),
} as const;

export function annualPhase(now: number) {
  if (now < annual2026.opens || now >= annual2026.closes || !Number.isFinite(now)) return "closed";
  return now < annual2026.freeze ? "live" : "sealed";
}
