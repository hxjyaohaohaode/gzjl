import { randomUUID } from "node:crypto";
import { noticeCategory, reviewDigest, reviewTemplates, type ReviewNotice } from "@workbench/shared";
import {
  organizations,
  reviewPresence,
  reviewPolicies,
  reviewTemplateVersions as templates,
} from "@workbench/db/schema";
import { inArray, desc, and, eq, gt, gte, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { createTransport } from "nodemailer";
import { z } from "zod";
import type { Database } from "@workbench/db";
import {
  notificationEmails as receipts,
  notificationPreferences as preferences,
  notifications,
  orgMemberships,
  userCredentials,
  users,
} from "@workbench/db/schema";
import { offlineDelay } from "./review-delay.js";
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

export function reviewSender(transport: ReturnType<typeof createTransport>, from: string) {
  return async (to: string, message: ReturnType<typeof reviewDigest>) => {
    const result = await transport.sendMail({ from, to, ...message });
    if (!result.accepted.length) throw new Error("delivery_not_acknowledged");
  };
}

export function createEmailCycle(db: Database, config: EmailConfig) {
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASSWORD: pass, SMTP_FROM: from, PUBLIC_APP_URL: url } = config;
  if (!host || !user || !pass || !from || !url || new URL(url).protocol !== "https:") return null;
  const transport = createTransport({
    host,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    requireTLS: !config.SMTP_SECURE,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      if (from.toLowerCase() === "hjjj40361@jianxiaoh.cn")
        await deliverReviewDigest(db, url, reviewSender(transport, from));
      await deliverNotificationEmails(db, async (to, category, count) => {
        // Employee names, payroll, evidence and user-authored titles stay behind login.
        const topic = category.startsWith("ai_report_")
          ? "AI 工作洞察"
          : category.startsWith("export_")
            ? "导出任务"
            : category.startsWith("project_")
              ? "项目进度"
              : "工作事项";
        const heading = count > 1 ? "有 " + count + " 项工作更新" : "有新的" + topic;
        const home = new URL(url).origin + "/";
        const result = await transport.sendMail({
          from,
          to,
          subject: "【时序工作台】" + heading,
          text: heading + "需要查看。请登录工作台查阅详情。\n" + home + "\n\n可在通知设置中关闭此类邮件。",
          html:
            '<div lang="zh-CN" style="max-width:540px;padding:24px;font:15px/1.7 sans-serif;color:#16293e">' +
            '<small style="color:#125ab9">时序 · 工作智能</small><h2>' +
            heading +
            "</h2>" +
            "<p>为保护隐私，请登录工作台核对详情。已处理的事项无需重复操作。</p>" +
            '<a href="' +
            home +
            '">查看工作台 →</a><p style="color:#5d7086">可在通知设置中调整邮件偏好。</p></div>',
        });
        if (!result.accepted.length) throw new Error("delivery_not_acknowledged");
      });
    } finally {
      running = false;
    }
  };
}

const due = (at: Date) =>
  and(eq(receipts.status, "failed"), lt(receipts.attempts, 3), lte(receipts.nextAttemptAt, at))!;

function eligible(db: Database, now: Date, selection?: { member: string; claimed?: string[] }) {
  return db
    .select({
      id: notifications.id,
      member: notifications.recipientMembershipId,
      category: notifications.category,
      email: userCredentials.normalizedIdentifier,
      quiet: preferences.quietHours,
    })
    .from(notifications)
    .innerJoin(
      preferences,
      and(
        eq(preferences.membershipId, notifications.recipientMembershipId),
        eq(preferences.category, notifications.category),
        eq(preferences.emailEnabled, true),
        gte(notifications.createdAt, preferences.emailEnabledAt),
      ),
    )
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.id, notifications.recipientMembershipId),
        eq(orgMemberships.organizationId, notifications.organizationId),
        eq(orgMemberships.status, "active"),
      ),
    )
    .innerJoin(users, and(eq(users.id, orgMemberships.userId), eq(users.status, "active")))
    .innerJoin(
      userCredentials,
      and(
        eq(userCredentials.id, preferences.emailCredentialId),
        eq(userCredentials.userId, users.id),
        eq(userCredentials.kind, "email"),
        isNotNull(userCredentials.verifiedAt),
        lte(userCredentials.verifiedAt, preferences.emailEnabledAt),
      ),
    )
    .leftJoin(receipts, eq(receipts.notificationId, notifications.id))
    .where(
      and(
        sql`${notifications.dedupeKey} not like 'review:%'`,
        sql`not exists (select 1 from review_presence rp where rp.membership_id=${notifications.recipientMembershipId} and rp.expires > ${now.toISOString()}::timestamptz)`,
        isNull(notifications.readAt),
        isNull(notifications.handledAt),
        isNull(notifications.ignoredAt),
        or(isNull(notifications.validUntil), gt(notifications.validUntil, now)),
        or(isNull(preferences.mutedUntil), lte(preferences.mutedUntil, now)),
        selection ? eq(notifications.recipientMembershipId, selection.member) : undefined,
        selection?.claimed
          ? and(inArray(notifications.id, selection.claimed), eq(receipts.status, "running"))
          : or(isNull(receipts.notificationId), due(now)),
      ),
    )
    .orderBy(notifications.createdAt, notifications.id);
}

export async function deliverNotificationEmails(
  db: Database,
  send: (email: string, category: string, count: number) => Promise<void>,
  clock = () => new Date(),
) {
  const now = clock();
  // SMTP cannot resolve a lost acknowledgement. Keep ambiguous deliveries for
  // review instead of sending the same reminder twice after a worker restart.
  await db
    .update(receipts)
    .set({ status: "failed", nextAttemptAt: null, updatedAt: now })
    .where(and(eq(receipts.status, "running"), lt(receipts.updatedAt, new Date(now.getTime() - 300_000))));
  // A muted page or a member at the limit must not starve other recipients.
  const members = new Set<string>();
  for (let offset = 0; ; offset += 250) {
    const page = await eligible(db, now).limit(250).offset(offset);
    for (const row of page) if (!isWithinQuietHours(row.quiet, now)) members.add(row.member);
    if (page.length < 250) break;
  }
  for (const member of members) {
    const at = clock();
    const claims = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"digest:" + member}))`);
      // Keep the second slot for corrections. A pending SMTP acknowledgement
      // holds its slot too, to avoid duplicates after a worker restart.
      if ((await recentBatches(tx, member, at)).length) return [];
      const rows = (await eligible(tx as unknown as Database, at, { member })).filter(
        (row) => !isWithinQuietHours(row.quiet, at) && z.email().safeParse(row.email).success,
      );
      const selected = rows.filter((row) => row.email === rows[0]?.email);
      if (!selected.length) return [];
      const locked = await tx
        .insert(receipts)
        .values(selected.map((row) => ({ notificationId: row.id, status: "running" as const, updatedAt: at })))
        .onConflictDoUpdate({
          target: receipts.notificationId,
          setWhere: due(at),
          set: { status: "running", attempts: sql`${receipts.attempts}+1`, updatedAt: at, nextAttemptAt: null },
        })
        .returning({ id: receipts.notificationId, attempts: receipts.attempts });
      if (locked.length)
        await tx
          .update(notifications)
          .set({ digestBatch: randomUUID() })
          .where(
            inArray(
              notifications.id,
              locked.map((row) => row.id),
            ),
          );
      return locked;
    });
    if (!claims.length) continue;
    const claimed = claims.map((c) => c.id);
    const fresh = (await eligible(db, clock(), { member, claimed })).filter(
      (row) => !isWithinQuietHours(row.quiet, clock()) && z.email().safeParse(row.email).success,
    );
    const recipient = fresh[0];
    const live = new Set(fresh.filter((r) => r.email === recipient?.email).map((r) => r.id));
    const expired = claimed.filter((id) => !live.has(id));
    if (expired.length)
      await db
        .delete(receipts)
        .where(and(inArray(receipts.notificationId, expired), eq(receipts.status, "running")));
    if (!recipient) continue;
    let status: "completed" | "failed" = "completed";
    let retry: Date | null = null;
    try {
      await send(recipient.email, recipient.category, live.size);
    } catch (error) {
      status = "failed";
      const code = (error as { responseCode?: number } | null)?.responseCode;
      const attempts = Math.max(...claims.map((row) => row.attempts));
      if (code && code >= 400 && code < 500 && attempts < 3) retry = new Date(+clock() + attempts * 60_000);
    }
    await db
      .update(receipts)
      .set({ status, nextAttemptAt: retry, updatedAt: clock() })
      .where(and(inArray(receipts.notificationId, [...live]), eq(receipts.status, "running")));
  }
}

async function recentBatches(tx: Pick<Database, "selectDistinct">, member: string, now: Date) {
  return tx
    .selectDistinct({ batch: notifications.digestBatch })
    .from(notifications)
    .innerJoin(receipts, eq(receipts.notificationId, notifications.id))
    .where(
      and(
        eq(notifications.recipientMembershipId, member),
        isNotNull(notifications.digestBatch),
        or(
          inArray(receipts.status, ["completed", "running"]),
          and(eq(receipts.status, "failed"), isNull(receipts.nextAttemptAt)),
        ),
        gte(receipts.updatedAt, new Date(+now - 86400000)),
      ),
    );
}

async function digestItems(db: Database, now: Date, member: string, running = false) {
  const [current] = await db
    .select({ policy: reviewPolicies.policy, created: reviewPolicies.createdAt })
    .from(reviewPolicies)
    .innerJoin(orgMemberships, eq(orgMemberships.organizationId, reviewPolicies.organizationId))
    .where(eq(orgMemberships.id, member))
    .orderBy(desc(reviewPolicies.generation))
    .limit(1);
  if ((current?.policy as { emails?: boolean })?.emails === false) return [];
  const [seen] = await db
    .select()
    .from(reviewPresence)
    .where(eq(reviewPresence.membershipId, member))
    .orderBy(desc(reviewPresence.expires))
    .limit(1);
  if (seen && seen.expires > now) return [];
  const rows = await db
    .select({
      n: notifications,
      email: userCredentials.normalizedIdentifier,
      quiet: preferences.quietHours,
      attempt: receipts.attempts,
    })
    .from(notifications)
    .innerJoin(
      preferences,
      and(
        eq(preferences.membershipId, notifications.recipientMembershipId),
        eq(preferences.category, notifications.category),
        eq(preferences.emailEnabled, true),
        gte(notifications.createdAt, preferences.emailEnabledAt),
      ),
    )
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.id, notifications.recipientMembershipId),
        eq(orgMemberships.organizationId, notifications.organizationId),
        eq(orgMemberships.status, "active"),
      ),
    )
    .innerJoin(users, and(eq(users.id, orgMemberships.userId), eq(users.status, "active")))
    .innerJoin(
      userCredentials,
      and(
        eq(userCredentials.id, preferences.emailCredentialId),
        eq(userCredentials.kind, "email"),
        eq(userCredentials.userId, users.id),
        isNotNull(userCredentials.verifiedAt),
        lte(userCredentials.verifiedAt, preferences.emailEnabledAt),
      ),
    )
    .leftJoin(receipts, eq(receipts.notificationId, notifications.id))
    .where(
      and(
        eq(notifications.recipientMembershipId, member),
        isNull(notifications.handledAt),
        isNull(notifications.readAt),
        isNull(notifications.ignoredAt),
        isNotNull(notifications.digestAt),
        lte(notifications.digestAt, now),
        sql`${notifications.dedupeKey} like 'review:%'`,
        or(isNull(notifications.validUntil), gt(notifications.validUntil, now)),
        or(isNull(preferences.mutedUntil), lte(preferences.mutedUntil, now)),
        running ? eq(receipts.status, "running") : or(isNull(receipts.notificationId), due(now)),
      ),
    )
    .orderBy(notifications.validUntil, desc(notifications.createdAt));
  return rows.filter(
    (r) =>
      !isWithinQuietHours(r.quiet, now) &&
      z.email().safeParse(r.email).success &&
      (!seen || +seen.expires + offlineDelay(current?.policy, r.n) <= +now),
  );
}
export async function deliverReviewDigest(
  db: Database,
  origin: string,
  send: (email: string, message: ReturnType<typeof reviewDigest>) => Promise<void>,
  clock = () => new Date(),
) {
  const now = clock();
  const members = await db
    .selectDistinct({ member: notifications.recipientMembershipId })
    .from(notifications)
    .leftJoin(receipts, eq(receipts.notificationId, notifications.id))
    .where(
      and(
        isNotNull(notifications.digestAt),
        lte(notifications.digestAt, now),
        isNull(notifications.handledAt),
        isNull(notifications.readAt),
        or(isNull(receipts.notificationId), due(now)),
      ),
    );
  for (const { member } of members) {
    const batch = randomUUID();
    const ids = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"digest:" + member}))`);
      const sent = await recentBatches(tx, member, now);
      if (sent.length >= 2) return [];
      const rows = await digestItems(tx as unknown as Database, now, member);
      const claimed: string[] = [];
      for (const { n } of rows) {
        const [receipt] = await tx
          .insert(receipts)
          .values({ notificationId: n.id, status: "running", updatedAt: now })
          .onConflictDoUpdate({
            target: receipts.notificationId,
            setWhere: due(now),
            set: { status: "running", attempts: sql`${receipts.attempts}+1`, nextAttemptAt: null, updatedAt: now },
          })
          .returning();
        if (receipt) claimed.push(n.id);
      }
      if (claimed.length)
        await tx.update(notifications).set({ digestBatch: batch }).where(inArray(notifications.id, claimed));
      return claimed;
    });
    if (!ids.length) continue;
    const fresh = (await digestItems(db, clock(), member, true)).filter((r) => r.n.digestBatch === batch);
    const email = fresh[0]?.email;
    const valid = fresh.filter(
      (r) => r.email === email && Object.hasOwn(reviewTemplates, r.n.dedupeKey.split(":").at(-1)!),
    );
    const deferred = ids.filter((id) => !valid.some((r) => r.n.id === id));
    if (deferred.length)
      await db
        .delete(receipts)
        .where(and(inArray(receipts.notificationId, deferred), eq(receipts.status, "running")));
    if (!valid.length || !email) continue;
    const unique = new Map<string, (typeof valid)[number]>();
    for (const row of valid) {
      const key = row.n.dedupeKey.split(":")[1]!;
      if (!unique.has(key) || row.n.dedupeKey.endsWith(":due")) unique.set(key, row);
    }
    const [org] = await db
      .select({ zone: organizations.timezone })
      .from(organizations)
      .where(eq(organizations.id, valid[0]!.n.organizationId));
    // Resolve copy in the tenant as of event creation. Never forward raw comments.
    const rows = [...unique.values()].map(({ n }) => {
      const key = n.dedupeKey.split(":").at(-1) as ReviewNotice;
      const body = reviewTemplates[key][1];
      const type = n.body.endsWith(body) ? noticeCategory(key, n.body.slice(0, -body.length)) : key;
      return { n, type };
    });
    const revisions = await db
      .select({
        title: templates.title,
        body: templates.body,
        scenario: templates.scenario,
        createdAt: templates.createdAt,
      })
      .from(templates)
      .where(
        and(
          eq(templates.organizationId, valid[0]!.n.organizationId),
          inArray(templates.scenario, [...new Set(rows.map((r) => r.type))]),
          lte(templates.createdAt, new Date(Math.max(...rows.map((r) => +r.n.createdAt)))),
        ),
      )
      .orderBy(desc(templates.revision));
    const message = reviewDigest(
      rows.map(({ n, type }) => {
        const copy = revisions.find((r) => r.scenario === type && r.createdAt <= n.createdAt);
        return { type, ...(copy ? { copy } : {}), path: n.actionUrl && /^\/(?![/\\])[^\\\s]*$/.test(n.actionUrl) ? n.actionUrl : "/", due: n.validUntil };
      }),
      origin,
      org?.zone,
    );
    let status: "completed" | "failed" = "completed",
      retry: Date | null = null;
    try {
      await send(email, message);
    } catch (err) {
      status = "failed";
      const code = (err as { responseCode?: number }).responseCode;
      if (code && code >= 400 && code < 500 && valid.every((r) => (r.attempt ?? 1) < 3))
        retry = new Date(+clock() + 120000);
    }
    await db
      .update(receipts)
      .set({ status, nextAttemptAt: retry, updatedAt: clock() })
      .where(
        and(
          eq(receipts.status, "running"),
          inArray(
            receipts.notificationId,
            valid.map((r) => r.n.id),
          ),
        ),
      );
  }
}
