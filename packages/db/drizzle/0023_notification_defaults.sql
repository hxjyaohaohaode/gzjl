CREATE TABLE "review_template_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid NOT NULL,
	"scenario" text NOT NULL,
	"revision" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notification_preferences" ALTER COLUMN "push_enabled" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "notification_preferences" ALTER COLUMN "email_enabled" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "notification_preferences" ALTER COLUMN "quiet_hours" SET DEFAULT '{"start":"02:00","end":"05:00","timeZone":"Asia/Shanghai"}'::jsonb;--> statement-breakpoint
ALTER TABLE "review_template_versions" ADD CONSTRAINT "review_template_versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_template_versions" ADD CONSTRAINT "review_template_versions_membership_id_org_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "review_template_version" ON "review_template_versions" USING btree ("organization_id","scenario","revision");--> statement-breakpoint
-- No backfill. Bind only on a new notification and only to a previously verified address.
CREATE FUNCTION notification_defaults_on_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.category NOT IN (
  'forgotten_work',
  'timer_long_running',
  'work_overlap',
  'continuous_work_long',
  'duration_baseline_change',
  'short_break',
  'project_due_soon',
  'blocked_node_aging',
  'approval_returned',
  'work_submission_overdue',
  'payroll_cutoff_pending',
  'identity_request_result',
  'reimbursement_result',
  'export_ready',
  'export_failed',
  'ai_report_ready',
  'ai_report_failed'
  ) THEN RETURN NEW; END IF;
  INSERT INTO notification_preferences (
    membership_id, category, quiet_hours, email_credential_id, email_enabled_at
  )
  SELECT m.id, NEW.category,
    jsonb_build_object('start','02:00','end','05:00','timeZone',o.timezone),
    c.id, CASE WHEN c.id IS NOT NULL THEN NEW.created_at END
  FROM org_memberships m
  JOIN organizations o ON o.id = m.organization_id
  LEFT JOIN LATERAL (
    SELECT id FROM user_credentials
    WHERE user_id=m.user_id AND kind='email' AND verified_at <= NEW.created_at
    ORDER BY verified_at DESC, id LIMIT 1
  ) c ON true
  WHERE m.id=NEW.recipient_membership_id AND m.organization_id=NEW.organization_id
  ON CONFLICT (membership_id,category) DO UPDATE
    SET email_enabled_at=EXCLUDED.email_enabled_at, email_credential_id=EXCLUDED.email_credential_id
    WHERE notification_preferences.email_enabled
      AND notification_preferences.email_enabled_at IS NULL
      AND notification_preferences.email_credential_id IS NULL
      AND EXCLUDED.email_credential_id IS NOT NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER notifications_fill_preferences AFTER INSERT ON notifications
FOR EACH ROW EXECUTE FUNCTION notification_defaults_on_insert();
