import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import Fastify from "fastify";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { Database } from "@workbench/db";
import {
  notifications,
  organizations,
  orgMemberships,
  outboxEvents,
  users,
  userCredentials,
} from "@workbench/db/schema";

import type { ServerConfig } from "../config.js";

import {
  notificationPreferenceSchema,
  pushSubscriptionSchema,
  registerNotificationRoutes,
} from "./routes.js";

const clients: PGlite[] = [];

async function createTestDatabase(): Promise<Database> {
  const client = new PGlite();
  clients.push(client);
  const migrationsDir = resolve(import.meta.dirname, "../../../../packages/db/drizzle");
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

describe("notification channel input boundaries", () => {
  it("accepts an HTTPS browser subscription with exact Web Push key sizes", () => {
    expect(
      pushSubscriptionSchema.parse({
        endpoint: "https://push.example.test/subscriptions/device",
        expirationTime: null,
        keys: {
          p256dh: Buffer.alloc(65, 1).toString("base64url"),
          auth: Buffer.alloc(16, 2).toString("base64url"),
        },
      }),
    ).toMatchObject({
      endpoint: "https://push.example.test/subscriptions/device",
    });
  });

  it("rejects non-HTTPS endpoints and malformed browser keys", () => {
    expect(() =>
      pushSubscriptionSchema.parse({
        endpoint: "http://push.example.test/device",
        keys: {
          p256dh: Buffer.alloc(64, 1).toString("base64url"),
          auth: Buffer.alloc(15, 2).toString("base64url"),
        },
      }),
    ).toThrow();
  });

  it("validates cross-midnight quiet hours and rejects invented time zones", () => {
    expect(
      notificationPreferenceSchema.parse({
        category: "timer_long_running",
        inAppEnabled: true,
        pushEnabled: true,
        emailEnabled: false,
        quietHours: {
          start: "22:00",
          end: "07:00",
          timeZone: "Asia/Shanghai",
        },
        mutedUntil: null,
      }).quietHours,
    ).toMatchObject({ start: "22:00", end: "07:00" });
    expect(() =>
      notificationPreferenceSchema.parse({
        category: "timer_long_running",
        inAppEnabled: true,
        pushEnabled: false,
        emailEnabled: false,
        quietHours: {
          start: "22:00",
          end: "07:00",
          timeZone: "Mars/Olympus",
        },
      }),
    ).toThrow();
  });
});

describe("notification read state", () => {
  it("marks all own notifications read and supports toggling one item back to unread", async () => {
    const db = await createTestDatabase();
    const [organization] = await db.insert(organizations).values({
      name: "通知状态测试",
      timezone: "Asia/Shanghai",
    }).returning();
    const [firstUser, secondUser] = await db.insert(users).values([
      { displayName: "员工甲" },
      { displayName: "员工乙" },
    ]).returning();
    const [firstMember, secondMember] = await db.insert(orgMemberships).values([
      {
        organizationId: organization!.id,
        userId: firstUser!.id,
        status: "active",
        joinedAt: new Date(),
      },
      {
        organizationId: organization!.id,
        userId: secondUser!.id,
        status: "active",
        joinedAt: new Date(),
      },
    ]).returning();
    const created = await db.insert(notifications).values([
      {
        organizationId: organization!.id,
        recipientMembershipId: firstMember!.id,
        category: "approval_returned",
        severity: "warning",
        title: "第一条",
        body: "待处理",
        dedupeKey: "first-1",
      },
      {
        organizationId: organization!.id,
        recipientMembershipId: firstMember!.id,
        category: "approval_returned",
        severity: "info",
        title: "第二条",
        body: "待处理",
        dedupeKey: "first-2",
      },
      {
        organizationId: organization!.id,
        recipientMembershipId: secondMember!.id,
        category: "approval_returned",
        severity: "info",
        title: "其他员工",
        body: "不能被批量修改",
        dedupeKey: "second-1",
      },
    ]).returning();
    const app = Fastify();
    app.decorate("csrfProtection", async () => undefined);
    await registerNotificationRoutes(
      app,
      db,
      async (request) => {
        request.auth = {
          organizationId: organization!.id,
          membershipId: firstMember!.id,
          userId: firstUser!.id,
          displayName: firstUser!.displayName,
          timezone: "Asia/Shanghai",
          isOwner: false,
          grants: [],
        };
      },
      { PUBLIC_APP_URL: "https://example.test", SMTP_FROM: "notify@example.test", SMTP_USER: "user", SMTP_PASSWORD: "test", SMTP_HOST: "smtp.example.test" } as ServerConfig,
    );

    const change = (emailEnabled?: boolean) => app.inject({
      method: "PUT", url: "/api/notification-preferences",
      payload: { category: "export_ready", inAppEnabled: true, emailEnabled },
    });
    const beforeVerification = await change(true);
    expect(beforeVerification.statusCode).toBe(200);
    expect(beforeVerification.json().preference).toMatchObject({
      emailEnabled: true, emailEnabledAt: null, emailCredentialId: null, pushEnabled: true,
      quietHours: { start: "02:00", end: "05:00", timeZone: "Asia/Shanghai" },
    });
    const virtual = (await app.inject({ method: "GET", url: "/api/notification-preferences" })).json();
    expect(virtual.items).toHaveLength(17);
    expect(virtual.items.every((row: { pushEnabled: boolean; emailEnabled: boolean }) => row.pushEnabled && row.emailEnabled)).toBe(true);
    await db.insert(userCredentials).values({
      userId: firstUser!.id, normalizedIdentifier: "verified@example.test", kind: "email", verifiedAt: new Date(), passwordHash: "unused",
    });
    const subscribed = (await change(true)).json().preference;
    expect(subscribed.emailEnabled).toBe(true);
    expect((await change()).json().preference.emailEnabledAt).toBe(subscribed.emailEnabledAt);
    expect((await change(false)).json().preference.emailEnabledAt).toBeNull();
    const from = created[0]!.createdAt.toISOString(), to = new Date(created[0]!.createdAt.getTime() + 1).toISOString();
    const filtered = await app.inject({ method: "GET", url: `/api/notifications?${new URLSearchParams({ q: "第一", from, to, read: "unread" })}` });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().items.map((item: { id: string }) => item.id)).toEqual([created[0]!.id]);
    expect((await app.inject({ method: "GET", url: `/api/notifications?${new URLSearchParams({ q: "其他员工" })}` })).json().items).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/notifications?q=%25" })).json().items).toEqual([]);
    const readAll = await app.inject({ method: "POST", url: "/api/notifications/read-all" });
    expect(readAll.statusCode).toBe(200);
    expect(readAll.json()).toEqual({ updatedCount: 2 });
    const otherUserNotification = (await db.select().from(notifications).where(
      eq(notifications.id, created[2]!.id),
    ))[0];
    expect(otherUserNotification?.readAt).toBeNull();

    const unread = await app.inject({
      method: "POST",
      url: `/api/notifications/${created[0]!.id}/unread`,
    });
    expect(unread.statusCode).toBe(200);
    expect(unread.json().notification.readAt).toBeNull();
    const readAgain = await app.inject({
      method: "POST",
      url: `/api/notifications/${created[0]!.id}/read`,
    });
    expect(readAgain.statusCode).toBe(200);
    expect(readAgain.json().notification.readAt).toBeTruthy();
    expect((await db.select().from(outboxEvents)).map((event) => event.eventType)).toEqual([
      "notification.read_state_changed",
      "notification.read_state_changed",
      "notification.read_state_changed",
    ]);
    await app.close();
  });
});
