import { defaultNotificationCategories as notificationCategories } from "@workbench/shared";
import { createHash } from "node:crypto";

import { and, desc, eq, gt, gte, ilike, isNull, isNotNull, lt, or, sql } from "drizzle-orm";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import type { Database } from "@workbench/db";
import { encryptScopedSecret } from "@workbench/db";
import {
  auditLogs,
  notificationPreferences,
  notifications,
  outboxEvents,
  pushSubscriptions,
  userCredentials,
} from "@workbench/db/schema";

import type { ServerConfig } from "../config.js";

const notificationParams = z.object({ notificationId: z.uuid() });
const notificationFilter = z.object({ q: z.string().trim().max(200).optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(), read: z.enum(["read", "unread"]).optional() }).refine((value) => !value.from || !value.to || Date.parse(value.to) > Date.parse(value.from), "结束时间须晚于开始时间");


const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const quietHoursSchema = z.union([
  z.object({}).strict(),
  z
    .object({
      start: timeOfDay,
      end: timeOfDay,
      timeZone: z.string().min(1).max(100),
    })
    .strict()
    .superRefine((value, context) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value.timeZone }).format();
      } catch {
        context.addIssue({
          code: "custom",
          path: ["timeZone"],
          message: "请选择有效的 IANA 时区。",
        });
      }
      if (value.start === value.end) {
        context.addIssue({
          code: "custom",
          path: ["end"],
          message: "免打扰开始和结束时间不能相同。",
        });
      }
    }),
]);

export const notificationPreferenceSchema = z
  .object({
    category: z.enum(notificationCategories),
    inAppEnabled: z.boolean().optional(),
    pushEnabled: z.boolean().optional(),
    emailEnabled: z.boolean().optional(),
    quietHours: quietHoursSchema.optional(),
    mutedUntil: z.coerce.date().nullable().optional(),
  })
  .superRefine((value, context) => {
    if (Object.keys(value).length < 2) context.addIssue({code:"custom", message:"请选择要修改的通知偏好。"});
    if (
      value.mutedUntil &&
      (value.mutedUntil <= new Date() ||
        value.mutedUntil.getTime() > Date.now() + 7 * 24 * 60 * 60_000)
    ) {
      context.addIssue({
        code: "custom",
        message: "静音截止时间必须在未来 7 天内。",
        path: ["mutedUntil"],
      });
    }
  });

const pushKey = z
  .string()
  .min(20)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+={0,2}$/);
const p256dhKey = pushKey.refine(
  (value) => Buffer.from(value.replace(/=+$/, ""), "base64url").length === 65,
  { message: "p256dh 必须是 65 字节的浏览器公钥。" },
);
const authKey = pushKey.refine(
  (value) => Buffer.from(value.replace(/=+$/, ""), "base64url").length === 16,
  { message: "auth 必须是 16 字节的浏览器认证密钥。" },
);
const pushEndpoint = z
  .url()
  .max(2_048)
  .refine((value) => new URL(value).protocol === "https:", {
    message: "推送订阅地址必须使用 HTTPS。",
  });
export const pushSubscriptionSchema = z.object({
  endpoint: pushEndpoint,
  expirationTime: z.number().int().positive().nullable().optional(),
  previousEndpoint: pushEndpoint.optional(),
  keys: z.object({
    p256dh: p256dhKey,
    auth: authKey,
  }),
}).superRefine((value, context) => {
  if (value.expirationTime && value.expirationTime <= Date.now()) {
    context.addIssue({
      code: "custom",
      path: ["expirationTime"],
      message: "浏览器推送订阅已经过期。",
    });
  }
});
const unsubscribeSchema = z.object({ endpoint: pushEndpoint });

function endpointHash(endpoint: string): string {
  return createHash("sha256").update(endpoint, "utf8").digest("hex");
}

function pushConfigured(config: ServerConfig): boolean {
  return Boolean(
    config.VAPID_PUBLIC_KEY && config.PUSH_SUBSCRIPTION_ENCRYPTION_KEY,
  );
}

export async function registerNotificationRoutes(
  app: FastifyInstance,
  db: Database,
  authenticate: preHandlerHookHandler,
  config: ServerConfig,
): Promise<void> {
  app.get(
    "/api/notifications",
    { preHandler: authenticate },
    async (request) => {
      const filter = notificationFilter.parse(request.query);
      const pattern = filter.q ? `%${filter.q.replace(/[\\%_]/g, "\\$&")}%` : null;
      const [candidates, preferences] = await Promise.all([
        db
          .select()
          .from(notifications)
          .where(
            and(
              eq(notifications.organizationId, request.auth!.organizationId),
              eq(
                notifications.recipientMembershipId,
                request.auth!.membershipId,
              ),
              filter.from ? gte(notifications.createdAt, new Date(filter.from)) : undefined,
              filter.to ? lt(notifications.createdAt, new Date(filter.to)) : undefined,
              pattern ? or(ilike(notifications.title, pattern), ilike(notifications.body, pattern)) : undefined,
              filter.read === "read" ? isNotNull(notifications.readAt) : filter.read === "unread" ? isNull(notifications.readAt) : undefined,
              or(
                isNull(notifications.validUntil),
                gt(notifications.validUntil, new Date()),
              ),
            ),
          )
          .orderBy(desc(notifications.createdAt))
          .limit(300),
        db
          .select()
          .from(notificationPreferences)
          .where(
            eq(
              notificationPreferences.membershipId,
              request.auth!.membershipId,
            ),
          ),
      ]);
      const byCategory = new Map(
        preferences.map((preference) => [preference.category, preference]),
      );
      const now = new Date();
      return {
        items: candidates
          .filter((item) => {
            const preference = byCategory.get(item.category);
            return (
              (!preference || preference.inAppEnabled) &&
              (!preference?.mutedUntil || preference.mutedUntil <= now)
            );
          })
          .slice(0, 100),
      };
    },
  );

  app.post(
    "/api/notifications/read-all",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request) => {
      const changed = await db.transaction(async (tx) => {
        const items = await tx
          .update(notifications)
          .set({ readAt: new Date() })
          .where(
            and(
              eq(
                notifications.recipientMembershipId,
                request.auth!.membershipId,
              ),
              isNull(notifications.readAt),
            ),
          )
          .returning({ id: notifications.id });
        if (items.length > 0) {
          await tx.insert(outboxEvents).values({
            organizationId: request.auth!.organizationId,
            eventType: "notification.read_state_changed",
            entityType: "membership_notifications",
            entityId: request.auth!.membershipId,
            entityVersion: 1,
            payload: {
              recipientMembershipId: request.auth!.membershipId,
              read: true,
              count: items.length,
            },
          });
        }
        return items;
      });
      return { updatedCount: changed.length };
    },
  );

  app.post(
    "/api/notifications/:notificationId/read",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const { notificationId } = notificationParams.parse(request.params);
      const item = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(notifications)
          .set({ readAt: new Date() })
          .where(
            and(
              eq(notifications.id, notificationId),
              eq(
                notifications.recipientMembershipId,
                request.auth!.membershipId,
              ),
            ),
          )
          .returning();
        if (updated) {
          await tx.insert(outboxEvents).values({
            organizationId: request.auth!.organizationId,
            eventType: "notification.read_state_changed",
            entityType: "notification",
            entityId: updated.id,
            entityVersion: 1,
            payload: { recipientMembershipId: request.auth!.membershipId, read: true },
          });
        }
        return updated;
      });
      return item
        ? { notification: item }
        : reply.code(404).send({
            error: "notification_not_found",
            message: "通知不存在。",
          });
    },
  );

  app.post(
    "/api/notifications/:notificationId/unread",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const { notificationId } = notificationParams.parse(request.params);
      const item = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(notifications)
          .set({ readAt: null })
          .where(
            and(
              eq(notifications.id, notificationId),
              eq(
                notifications.recipientMembershipId,
                request.auth!.membershipId,
              ),
            ),
          )
          .returning();
        if (updated) {
          await tx.insert(outboxEvents).values({
            organizationId: request.auth!.organizationId,
            eventType: "notification.read_state_changed",
            entityType: "notification",
            entityId: updated.id,
            entityVersion: 1,
            payload: { recipientMembershipId: request.auth!.membershipId, read: false },
          });
        }
        return updated;
      });
      return item
        ? { notification: item }
        : reply.code(404).send({
            error: "notification_not_found",
            message: "通知不存在。",
          });
    },
  );

  app.post(
    "/api/notifications/:notificationId/handled",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const { notificationId } = notificationParams.parse(request.params);
      const [item] = await db
        .update(notifications)
        .set({ handledAt: new Date(), readAt: new Date() })
        .where(
          and(
            eq(notifications.id, notificationId),
            eq(
              notifications.recipientMembershipId,
              request.auth!.membershipId,
            ),
            isNull(notifications.handledAt),
          ),
        )
        .returning();
      return item
        ? { notification: item }
        : reply.code(404).send({
            error: "notification_not_found",
            message: "通知不存在或已处理。",
          });
    },
  );

  app.post(
    "/api/notifications/:notificationId/ignore",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const { notificationId } = notificationParams.parse(request.params);
      const [item] = await db
        .update(notifications)
        .set({ ignoredAt: new Date(), readAt: new Date() })
        .where(
          and(
            eq(notifications.id, notificationId),
            eq(
              notifications.recipientMembershipId,
              request.auth!.membershipId,
            ),
            isNull(notifications.ignoredAt),
          ),
        )
        .returning();
      return item
        ? { notification: item }
        : reply.code(404).send({
            error: "notification_not_found",
            message: "通知不存在或已忽略。",
          });
    },
  );

  const emailConfigured = Boolean(config.PUBLIC_APP_URL?.startsWith("https://") && config.SMTP_FROM && config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASSWORD);
  const emailCredential = async (userId: string) => {
    const [credential] = await db.select({ id: userCredentials.id })
      .from(userCredentials)
      .where(and(eq(userCredentials.userId, userId), eq(userCredentials.kind, "email"), isNotNull(userCredentials.verifiedAt)))
      .orderBy(desc(userCredentials.verifiedAt), userCredentials.id).limit(1);
    return credential;
  };
  app.get(
    "/api/notification-preferences",
    { preHandler: authenticate },
    async (request) => {
      const actor = request.auth!;
      const [stored, credential] = await Promise.all([
        db.select().from(notificationPreferences).where(eq(notificationPreferences.membershipId, actor.membershipId)),
        emailCredential(actor.userId),
      ]);
      const defaults = { start: "02:00", end: "05:00", timeZone: actor.timezone };
      return {
        emailConfigured,
        emailVerified: Boolean(credential),
        items: notificationCategories.map(category => stored.find(item => item.category === category) ?? {
          category, inAppEnabled: true, pushEnabled: true, emailEnabled: true, mutedUntil: null, quietHours: defaults,
        }),
      };
    },
  );

  app.put("/api/notification-preferences/enable-all", {
    preHandler: [app.csrfProtection, authenticate],
  }, async request => {
    const actor = request.auth!;
    const credential = await emailCredential(actor.userId);
    const updatedAt = new Date();
    await db.insert(notificationPreferences).values(notificationCategories.map(category => ({
      membershipId: actor.membershipId, category,
      quietHours: { start:"02:00", end:"05:00", timeZone:actor.timezone },
      emailCredentialId: credential?.id ?? null,
      emailEnabledAt: credential ? updatedAt : null, updatedAt,
    }))).onConflictDoUpdate({
      target:[notificationPreferences.membershipId, notificationPreferences.category],
      set:{
        inAppEnabled:true, pushEnabled:true, emailEnabled:true, updatedAt,
        emailCredentialId:credential?.id ?? null,
        emailEnabledAt:sql`CASE WHEN notification_preferences.email_enabled
          AND notification_preferences.email_credential_id = excluded.email_credential_id
          THEN coalesce(notification_preferences.email_enabled_at, excluded.email_enabled_at) ELSE excluded.email_enabled_at END`,
      },
    });
    return {categoryCount:notificationCategories.length};
  });

  app.put(
    "/api/notification-preferences/quiet-hours",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request) => {
      const { quietHours } = z
        .object({ quietHours: quietHoursSchema })
        .parse(request.body);
      const credential = await emailCredential(request.auth!.userId);
      const updatedAt = new Date();
      await db
        .insert(notificationPreferences)
        .values(
          notificationCategories.map((category) => ({
            membershipId: request.auth!.membershipId,
            category,
            quietHours,
            emailCredentialId: credential?.id ?? null,
            emailEnabledAt: credential ? updatedAt : null,
            updatedAt,
          })),
        )
        .onConflictDoUpdate({
          target: [
            notificationPreferences.membershipId,
            notificationPreferences.category,
          ],
          set: { quietHours, updatedAt },
        });
      return { quietHours, categoryCount: notificationCategories.length };
    },
  );

  app.put(
    "/api/notification-preferences",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request) => {
      const input = notificationPreferenceSchema.parse(request.body);
      const actor = request.auth!;
      // Store channel intent even before a device or sender is available. Delivery rechecks both.
      const credential = input.emailEnabled === false ? undefined : await emailCredential(actor.userId);
      const mail = {
        emailEnabled: input.emailEnabled ?? true,
        emailEnabledAt: credential ? new Date() : null,
        emailCredentialId: credential?.id ?? null,
      };
      const [preference] = await db
        .insert(notificationPreferences)
        .values({
          membershipId: actor.membershipId, ...input, ...mail,
          quietHours: input.quietHours ?? { start: "02:00", end: "05:00", timeZone: actor.timezone },
        })
        .onConflictDoUpdate({
          target: [
            notificationPreferences.membershipId,
            notificationPreferences.category,
          ],
          set: {
            inAppEnabled: input.inAppEnabled,
            ...(input.pushEnabled !== undefined ? { pushEnabled: input.pushEnabled } : {}),
            ...(input.emailEnabled !== undefined ? mail : {}),
            quietHours: input.quietHours,
            mutedUntil: input.mutedUntil,
            updatedAt: new Date(),
          },
        })
        .returning();
      return { preference };
    },
  );

  app.get(
    "/api/push/configuration",
    { preHandler: authenticate },
    async (request) => {
      const active = await db
        .select({
          id: pushSubscriptions.id,
          endpointHash: pushSubscriptions.endpointHash,
          createdAt: pushSubscriptions.createdAt,
          lastSuccessAt: pushSubscriptions.lastSuccessAt,
          userAgent: pushSubscriptions.userAgent,
          expiresAt: pushSubscriptions.expiresAt,
        })
        .from(pushSubscriptions)
        .where(
          and(
            eq(
              pushSubscriptions.membershipId,
              request.auth!.membershipId,
            ),
            isNull(pushSubscriptions.disabledAt),
            or(
              isNull(pushSubscriptions.expiresAt),
              gt(pushSubscriptions.expiresAt, new Date()),
            ),
          ),
        );
      const available = pushConfigured(config);
      return {
        available,
        publicKey: available ? config.VAPID_PUBLIC_KEY : null,
        activeSubscriptions: active,
      };
    },
  );

  app.post(
    "/api/push/subscriptions",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      if (!pushConfigured(config)) {
        return reply.code(503).send({
          error: "push_not_configured",
          message: "浏览器推送服务尚未配置。",
        });
      }
      const input = pushSubscriptionSchema.parse(request.body);
      const hash = endpointHash(input.endpoint);
      const encryptionKey = config.PUSH_SUBSCRIPTION_ENCRYPTION_KEY!;
      const encrypted = {
        endpointCiphertext: encryptScopedSecret(
          input.endpoint,
          encryptionKey,
          "push.endpoint",
        ),
        p256dhCiphertext: encryptScopedSecret(
          input.keys.p256dh,
          encryptionKey,
          "push.p256dh",
        ),
        authCiphertext: encryptScopedSecret(
          input.keys.auth,
          encryptionKey,
          "push.auth",
        ),
      };
      const [subscription] = await db.transaction(async (tx) => {
        const [saved] = await tx
          .insert(pushSubscriptions)
          .values({
            membershipId: request.auth!.membershipId,
            endpointHash: hash,
            ...encrypted,
            userAgent: request.headers["user-agent"]?.slice(0, 500) ?? null,
            expiresAt: input.expirationTime
              ? new Date(input.expirationTime)
              : null,
          })
          .onConflictDoUpdate({
            target: pushSubscriptions.endpointHash,
            set: {
              membershipId: request.auth!.membershipId,
              ...encrypted,
              userAgent: request.headers["user-agent"]?.slice(0, 500) ?? null,
              expiresAt: input.expirationTime
                ? new Date(input.expirationTime)
                : null,
              disabledAt: null,
            },
          })
          .returning();
        if (
          input.previousEndpoint &&
          input.previousEndpoint !== input.endpoint
        ) {
          await tx
            .update(pushSubscriptions)
            .set({ disabledAt: new Date() })
            .where(
              and(
                eq(
                  pushSubscriptions.endpointHash,
                  endpointHash(input.previousEndpoint),
                ),
                eq(
                  pushSubscriptions.membershipId,
                  request.auth!.membershipId,
                ),
                isNull(pushSubscriptions.disabledAt),
              ),
            );
        }
        await tx.insert(auditLogs).values({
          organizationId: request.auth!.organizationId,
          actorMembershipId: request.auth!.membershipId,
          action: "push.subscription.upserted",
          entityType: "push_subscription",
          entityId: saved!.id,
          after: {
            endpointHash: hash,
            expirationTime: input.expirationTime ?? null,
            rotatedPreviousEndpoint: Boolean(input.previousEndpoint),
          },
          requestId: request.id,
        });
        await tx.insert(outboxEvents).values({
          organizationId: request.auth!.organizationId,
          eventType: "push.subscription.updated",
          entityType: "push_subscription",
          entityId: saved!.id,
          entityVersion: 1,
          payload: { membershipId: request.auth!.membershipId },
        });
        return [saved!];
      });
      return reply.code(201).send({
        subscription: {
          id: subscription.id,
          createdAt: subscription.createdAt,
          userAgent: subscription.userAgent,
        },
      });
    },
  );

  app.delete(
    "/api/push/subscriptions",
    { preHandler: [app.csrfProtection, authenticate] },
    async (request, reply) => {
      const input = unsubscribeSchema.parse(request.body);
      const [disabled] = await db.transaction(async (tx) => {
        const [saved] = await tx
          .update(pushSubscriptions)
          .set({ disabledAt: new Date() })
          .where(
            and(
              eq(pushSubscriptions.endpointHash, endpointHash(input.endpoint)),
              eq(
                pushSubscriptions.membershipId,
                request.auth!.membershipId,
              ),
              isNull(pushSubscriptions.disabledAt),
            ),
          )
          .returning({ id: pushSubscriptions.id });
        if (!saved) return [];
        await tx.insert(auditLogs).values({
          organizationId: request.auth!.organizationId,
          actorMembershipId: request.auth!.membershipId,
          action: "push.subscription.disabled",
          entityType: "push_subscription",
          entityId: saved.id,
          requestId: request.id,
        });
        return [saved];
      });
      if (!disabled) {
        return reply.code(404).send({
          error: "push_subscription_not_found",
          message: "当前浏览器没有可停用的推送订阅。",
        });
      }
      return reply.code(204).send();
    },
  );
}
