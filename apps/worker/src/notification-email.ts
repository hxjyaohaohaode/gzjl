import { and, eq, gt, gte, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { createTransport } from "nodemailer";
import { z } from "zod";
import type { Database } from "@workbench/db";
import {
  notificationEmails as receipts, notificationPreferences as preferences,
  notifications, orgMemberships, userCredentials, users,
} from "@workbench/db/schema";
import { isWithinQuietHours } from "./push.js";

interface EmailConfig {
  PUBLIC_APP_URL?: string | undefined;
  SMTP_HOST?: string | undefined;
  SMTP_PORT: number;
  SMTP_SECURE: boolean;
  SMTP_USER?: string | undefined;
  SMTP_PASSWORD?: string | undefined;
  SMTP_FROM?: string | undefined;
}

export function createEmailCycle(db: Database, config: EmailConfig) {
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASSWORD: pass, SMTP_FROM: from, PUBLIC_APP_URL: url } = config;
  if (!host || !user || !pass || !from || !url || new URL(url).protocol !== "https:") return null;
  const transport = createTransport({
    host, port: config.SMTP_PORT, secure: config.SMTP_SECURE, requireTLS: !config.SMTP_SECURE,
    auth: { user, pass }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await deliverNotificationEmails(db, async (to, category) => {
        // Employee names, payroll, evidence and user-authored titles stay behind login.
        const topic = category.startsWith("ai_report_") ? "AI 工作洞察"
          : category.startsWith("export_") ? "导出任务"
            : category.startsWith("project_") ? "项目进度" : "工作事项";
        await transport.sendMail({
          from, to, subject: `时序工作台 · ${topic}提醒`,
          text: `你有新的${topic}需要查看。请登录工作台查阅详情。\n${new URL(url).origin}/\n\n可在通知设置中关闭此类邮件。`,
        });
      });
    } finally { running = false; }
  };
}

const due = (at: Date) => and(eq(receipts.status, "failed"), lt(receipts.attempts, 3), lte(receipts.nextAttemptAt, at))!;

function eligible(db: Database, now: Date, notificationId?: string) {
  return db.select({
    id: notifications.id, category: notifications.category, email: userCredentials.normalizedIdentifier,
    quiet: preferences.quietHours,
  }).from(notifications)
    .innerJoin(preferences, and(
      eq(preferences.membershipId, notifications.recipientMembershipId),
      eq(preferences.category, notifications.category), eq(preferences.emailEnabled, true),
      gte(notifications.createdAt, preferences.emailEnabledAt),
    ))
    .innerJoin(orgMemberships, and(
      eq(orgMemberships.id, notifications.recipientMembershipId),
      eq(orgMemberships.organizationId, notifications.organizationId), eq(orgMemberships.status, "active"),
    ))
    .innerJoin(users, and(eq(users.id, orgMemberships.userId), eq(users.status, "active")))
    .innerJoin(userCredentials, and(
      eq(userCredentials.id, preferences.emailCredentialId), eq(userCredentials.userId, users.id),
      eq(userCredentials.kind, "email"), isNotNull(userCredentials.verifiedAt),
      lte(userCredentials.verifiedAt, preferences.emailEnabledAt),
    ))
    .leftJoin(receipts, eq(receipts.notificationId, notifications.id))
    .where(and(
      isNull(notifications.readAt), isNull(notifications.handledAt), isNull(notifications.ignoredAt),
      or(isNull(notifications.validUntil), gt(notifications.validUntil, now)),
      or(isNull(preferences.mutedUntil), lte(preferences.mutedUntil, now)),
      notificationId ? eq(notifications.id, notificationId) : or(isNull(receipts.notificationId), due(now)),
    )).orderBy(notifications.createdAt, notifications.id);
}

export async function deliverNotificationEmails(
  db: Database, send: (email: string, category: string) => Promise<void>, clock = () => new Date(),
) {
  const now = clock();
  // SMTP cannot resolve a lost acknowledgement. Keep ambiguous deliveries for
  // review instead of sending the same reminder twice after a worker restart.
  await db.update(receipts).set({ status: "failed", nextAttemptAt: null, updatedAt: now })
    .where(and(eq(receipts.status, "running"), lt(receipts.updatedAt, new Date(now.getTime() - 300_000))));
  // Skip as many full pages of quiet-hour reminders as needed. They keep
  // their original timestamps and do not consume retries or block other users.
  const batchSize = 100;
  let offset = 0;
  let pending;
  do {
    const page = await eligible(db, now).limit(batchSize).offset(offset);
    pending = page.filter((row) => !isWithinQuietHours(row.quiet, now));
    if (page.length < batchSize) break;
    offset += page.length;
  } while (!pending.length);
  for (const row of pending) {
    const at = clock();
    if (isWithinQuietHours(row.quiet, at)) continue;
    const [claim] = await db.insert(receipts).values({ notificationId: row.id, status: "running", updatedAt: at })
      .onConflictDoUpdate({
        target: receipts.notificationId, setWhere: due(at),
        set: { status: "running", attempts: sql`${receipts.attempts} + 1`, updatedAt: at, nextAttemptAt: null },
      }).returning();
    if (!claim) continue;
    const [fresh] = await eligible(db, clock(), row.id).limit(1);
    let status: "completed" | "cancelled" | "failed" = "cancelled";
    let retry: Date | null = null;
    if (fresh && !isWithinQuietHours(fresh.quiet, clock()) && z.email().safeParse(fresh.email).success) {
      try {
        await send(fresh.email, fresh.category);
        status = "completed";
      } catch (error) {
        status = "failed";
        const code = (error as { responseCode?: number } | null)?.responseCode;
        if (code && code >= 400 && code < 500 && claim.attempts < 3) {
          retry = new Date(clock().getTime() + claim.attempts * 60_000);
        }
      }
    }
    await db.update(receipts).set({ status, nextAttemptAt: retry, updatedAt: clock() })
      .where(and(eq(receipts.notificationId, row.id), eq(receipts.status, "running"), eq(receipts.attempts, claim.attempts)));
  }
}
