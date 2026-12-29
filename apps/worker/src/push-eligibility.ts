import { and, eq, desc, inArray, gt, lte } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { notificationEmails, reviewPolicies, reviewPresence, userCredentials, notificationPreferences, notifications, orgMemberships, pushSubscriptions } from "@workbench/db/schema";

import { offlineDelay } from "./review-delay.js";
import { isWithinQuietHours } from "./push.js";

/** A queue row records intent, not a lasting permission to notify a browser. */
export async function currentPushEligibility(db: Database, notificationId: string, subscriptionId: string, now = new Date(), reviewMailConfigured = false) {
  const [current] = await db.select({ notification: notifications, subscription: pushSubscriptions, member: orgMemberships })
    .from(notifications)
    .innerJoin(orgMemberships, eq(orgMemberships.id, notifications.recipientMembershipId))
    .innerJoin(pushSubscriptions, eq(pushSubscriptions.id, subscriptionId))
    .where(eq(notifications.id, notificationId)).limit(1);
  if (!current || current.member.status !== "active" ||
      current.member.organizationId !== current.notification.organizationId ||
      current.subscription.membershipId !== current.notification.recipientMembershipId ||
      current.subscription.disabledAt ||
      (current.subscription.expiresAt && current.subscription.expiresAt <= now) ||
      (current.notification.validUntil && current.notification.validUntil <= now) ||
      current.notification.readAt || current.notification.handledAt || current.notification.ignoredAt) {
    return { decision: "cancel" as const };
  }
  const [preference] = await db.select().from(notificationPreferences).where(and(
    eq(notificationPreferences.membershipId, current.member.id),
    eq(notificationPreferences.category, current.notification.category),
  )).limit(1);
  if (!preference?.pushEnabled) return { decision: "cancel" as const };
  if ((preference.mutedUntil && preference.mutedUntil > now) || isWithinQuietHours(preference.quietHours, now)) {
    return { decision: "defer" as const };
  }
  const review = current.notification.dedupeKey.startsWith("review:");
  const [latest] = review ? await db.select({ policy: reviewPolicies.policy }).from(reviewPolicies)
    .where(eq(reviewPolicies.organizationId, current.member.organizationId))
    .orderBy(desc(reviewPolicies.generation)).limit(1) : [];
  const delay = review ? offlineDelay(latest?.policy, current.notification) : 0;
  const [active] = await db.select({device:reviewPresence.device}).from(reviewPresence).where(and(
    eq(reviewPresence.membershipId, current.member.id),
    gt(reviewPresence.expires, new Date(+now - delay)),
  )).limit(1);
  if (active) return { decision: "defer" as const };
  if (review && (!current.notification.digestAt || current.notification.digestAt > now)) return { decision: "defer" as const };
  if (review || reviewMailConfigured) {
    const [receipt] = await db.select().from(notificationEmails).where(and(
      eq(notificationEmails.notificationId, notificationId),
      inArray(notificationEmails.status, ["running", "completed"]),
    )).limit(1);
    if (receipt) return { decision: "cancel" as const };
    // An offline review should use one external channel. Prefer the merged email if deliverable.
    if (reviewMailConfigured && preference.emailEnabled && preference.emailEnabledAt && preference.emailCredentialId &&
      preference.emailEnabledAt <= current.notification.createdAt) {
      const [verified] = await db.select({id: userCredentials.id}).from(userCredentials).where(and(
        eq(userCredentials.id, preference.emailCredentialId), eq(userCredentials.userId, current.member.userId),
        eq(userCredentials.kind, "email"), lte(userCredentials.verifiedAt, preference.emailEnabledAt),
      )).limit(1);
      if (verified && (!review || (latest?.policy as {emails?:boolean})?.emails !== false)) return { decision: "cancel" as const };
    }
  }
  return { decision: "send" as const, ...current };
}
