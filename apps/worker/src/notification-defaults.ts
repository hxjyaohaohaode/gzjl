import { sql } from "drizzle-orm";
import type { Database } from "@workbench/db";
import { defaultNotificationCategories } from "@workbench/shared";

// Reconcile only absent preferences, or the first verified address of an
// already opted-in row. Never replay old notices or replace a previous binding.
export async function ensureNotificationDefaults(db: Database) {
  const categories = sql.join(defaultNotificationCategories.map(category => sql`(${category}::text)`), sql`, `);
  await db.execute(sql`
    WITH recipients AS (
      SELECT m.id, o.timezone, c.id AS credential
      FROM org_memberships m
      JOIN organizations o ON o.id=m.organization_id
      JOIN users u ON u.id=m.user_id AND u.status='active'
      LEFT JOIN LATERAL (
        SELECT id FROM user_credentials WHERE user_id=m.user_id AND kind='email'
          AND verified_at IS NOT NULL AND verified_at <= now()
        ORDER BY verified_at DESC, id LIMIT 1
      ) c ON true
      WHERE m.status='active'
    )
    INSERT INTO notification_preferences
      (membership_id, category, in_app_enabled, push_enabled, email_enabled,
       email_credential_id, email_enabled_at, quiet_hours)
    SELECT r.id, k.category, true, true, true, r.credential,
           CASE WHEN r.credential IS NOT NULL THEN now() END,
           jsonb_build_object('start','02:00','end','05:00','timeZone',r.timezone)
    FROM recipients r CROSS JOIN (VALUES ${categories}) AS k(category)
    LEFT JOIN notification_preferences p ON p.membership_id=r.id AND p.category=k.category
    WHERE p.id IS NULL OR (p.email_enabled AND r.credential IS NOT NULL
      AND p.email_credential_id IS NULL AND p.email_enabled_at IS NULL)
    ON CONFLICT (membership_id, category) DO UPDATE SET
      email_credential_id=excluded.email_credential_id,
      email_enabled_at=excluded.email_enabled_at
    WHERE notification_preferences.email_enabled
      AND notification_preferences.email_credential_id IS NULL
      AND notification_preferences.email_enabled_at IS NULL
      AND excluded.email_credential_id IS NOT NULL
  `);
}
