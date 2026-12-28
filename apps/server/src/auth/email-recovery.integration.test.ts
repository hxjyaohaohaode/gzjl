import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { Database } from "@workbench/db";
import { userCredentials, verificationTokens } from "@workbench/db/schema";
import { SetupService } from "../setup/service.js";
import { AuthService, InvalidCredentialsError, PasswordResetTokenError } from "./service.js";

const clients: PGlite[] = [];

async function createTestDatabase(): Promise<Database> {
  const client = new PGlite();
  clients.push(client);
  const migrationsDir = resolve(
    import.meta.dirname,
    "../../../../packages/db/drizzle",
  );
  const migrations = (await readdir(migrationsDir))
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort();
  for (const file of migrations) {
    const migration = await readFile(resolve(migrationsDir, file), "utf8");
    for (const statement of migration
      .split("--> statement-breakpoint")
      .map((value) => value.trim())
      .filter(Boolean)) {
      await client.exec(statement);
    }
  }
  return drizzle(client) as unknown as Database;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

const email = "owner@example.test";
const oldPassword = "Only-Test-Old!274";
const nextPassword = "Only-Test-New!523";

async function setup() {
  const db = await createTestDatabase();
  await new SetupService(db).createInitialOwner({
    organizationName: "Example", displayName: "测试", email,
    phone: "13812345678", password: oldPassword, timezone: "Asia/Shanghai",
  });
  const auth = new AuthService(db, 3600, 3600, 3600, "test-session-key-for-email-recovery-only");
  return { db, auth };
}

describe("email password recovery", () => {
  it("scopes single-use phone recovery to a verified phone with per-number throttling", async () => {
    const { auth, db } = await setup();
    await db.update(userCredentials).set({ verifiedAt: new Date() }).where(eq(userCredentials.kind, "phone"));
    const sent = await auth.issueResetCode("13812345678", "phone");
    expect(sent?.identifier).toBe("+8613812345678");
    expect(await auth.issueResetCode("+8613812345678", "phone")).toBeNull();
    await expect(auth.resetPassword({ email, code: sent!.code }, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    const proof = { phone: "13812345678", code: sent!.code };
    await auth.resetPassword(proof, nextPassword);
    await expect(auth.resetPassword(proof, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    await db.update(userCredentials).set({ verifiedAt: null }).where(eq(userCredentials.kind, "phone"));
    expect(await auth.issueResetCode(proof.phone, "phone")).toBeNull();
  });
  it("accepts a single code, rotates both passwords, revokes sessions and older links", async () => {
    const { db, auth } = await setup();
    await db.update(userCredentials).set({ verifiedAt: new Date() }).where(eq(userCredentials.kind, "phone"));
    const previous = await auth.login(email, oldPassword);
    if (!("token" in previous)) throw new Error("Expected a password session");
    const link = await auth.requestPasswordReset(email);
    const sent = await auth.issueEmailResetCode(email.toUpperCase());
    expect(sent?.code).toMatch(/^\d{6}$/);
    expect(await auth.issueEmailResetCode(email)).toBeNull();
    const proof = { email, code: sent!.code };
    const [stored] = await db.select().from(verificationTokens).where(eq(verificationTokens.id, sent!.id));
    expect(stored?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(sent!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(600_000);
    await expect(auth.resetPassword(link!.token, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    await expect(auth.resetPassword({ ...proof, email: "other@example.test" }, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    await expect(auth.resetPassword(proof, nextPassword)).resolves.toEqual({ reset: true });
    await expect(auth.resetPassword(proof, oldPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    expect(await auth.authenticate(previous.token)).toBeNull();
    for (const id of [email, "13812345678"]) {
      await expect(auth.login(id, oldPassword)).rejects.toBeInstanceOf(InvalidCredentialsError);
      await expect(auth.login(id, nextPassword)).resolves.toHaveProperty("token");
    }
  }, 45_000);

  it("commits the fifth incorrect attempt, enforces expiry and ignores undelivered or unverified addresses", async () => {
    const { db, auth } = await setup();
    const first = await auth.issueEmailResetCode(email);
    const wrong = first!.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      await expect(auth.resetPassword({ email, code: wrong }, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    }
    const [used] = await db.select().from(verificationTokens).where(eq(verificationTokens.id, first!.id));
    expect(used?.failedAttempts).toBe(5);
    expect(used?.consumedAt).toBeTruthy();
    await expect(auth.resetPassword({ email, code: first!.code }, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    const age = () => db.update(verificationTokens).set({ createdAt: new Date(Date.now() - 70_000) });
    await age();
    const expired = await auth.issueEmailResetCode(email);
    await db.update(verificationTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(verificationTokens.id, expired!.id));
    await expect(auth.resetPassword({ email, code: expired!.code }, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    await age();
    const failed = await auth.issueEmailResetCode(email);
    await auth.invalidateUndeliveredCode(failed!.id);
    await expect(auth.resetPassword({ email, code: failed!.code }, nextPassword)).rejects.toBeInstanceOf(PasswordResetTokenError);
    for (let i = 0; i < 2; i++) {
      await age();
      expect(await auth.issueEmailResetCode(email)).toBeTruthy();
    }
    await age();
    expect(await auth.issueEmailResetCode(email)).toBeNull();
    expect(await auth.issueEmailResetCode("unknown@example.test")).toBeNull();
    await db.update(verificationTokens).set({ createdAt: new Date(Date.now() - 960_000) });
    await db.update(userCredentials).set({ verifiedAt: null }).where(eq(userCredentials.kind, "email"));
    expect(await auth.issueEmailResetCode(email)).toBeNull();
  }, 45_000);
});
