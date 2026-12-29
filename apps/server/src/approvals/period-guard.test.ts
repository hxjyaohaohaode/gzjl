import { it, expect } from "vitest";
import { createDatabase, payPeriods } from "@workbench/db";
import { closedPeriodOverlap } from "./service.js";

it("binds the locked-period guard as timestamps accepted by postgres-js, including overnight work", async () => {
  // Build the exact production query without making any network connection.
  const { db, close } = createDatabase({ DATABASE_URL: "postgres://localhost/compile_only" });
  try {
    const start = new Date("2026-12-27T23:30:00+08:00");
    const end = new Date("2026-12-28T01:45:00+08:00");
    const query = db.select({ id: payPeriods.id }).from(payPeriods)
      .where(closedPeriodOverlap("org", start, end)).limit(1).toSQL();
    expect(query.params).toEqual(["org", "locked", "settled", end.toISOString(), start.toISOString(), 1]);
    expect(query.sql).toContain('"starts_at" <');
    expect(query.sql).toContain('"ends_at" >');
  } finally {
    await close();
  }
});
