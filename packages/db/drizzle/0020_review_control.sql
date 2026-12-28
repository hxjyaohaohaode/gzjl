CREATE TABLE "ai_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid NOT NULL,
	"key" text NOT NULL,
	"scope" text NOT NULL,
	"title" text NOT NULL,
	"pinned_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant_meetings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid NOT NULL,
	"source" text NOT NULL,
	"title" text NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"minutes" text NOT NULL,
	"version" integer NOT NULL,
	"cancelled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "evidence_readings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"key" text NOT NULL,
	"expires" timestamp with time zone NOT NULL,
	"reading" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"request_id" uuid,
	"version" integer NOT NULL,
	"generation" integer NOT NULL,
	"round" integer NOT NULL,
	"state" text NOT NULL,
	"decision" text,
	"reason" text,
	"evidence_key" text NOT NULL,
	"facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"original_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease" uuid,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"policy" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_presence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"membership_id" uuid NOT NULL,
	"device" uuid NOT NULL,
	"expires" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"case_id" uuid,
	"job_id" uuid,
	"purpose" text NOT NULL,
	"model" text NOT NULL,
	"provider_id" text,
	"reserved" integer NOT NULL,
	"input" integer,
	"output" integer,
	"status" text NOT NULL,
	"elapsed" integer
);
--> statement-breakpoint
ALTER TABLE "work_session_versions" ALTER COLUMN "changed_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_actions" ALTER COLUMN "actor_membership_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_session_versions" ADD COLUMN "automation_case_id" uuid;--> statement-breakpoint
ALTER TABLE "approval_actions" ADD COLUMN "automation_case_id" uuid;--> statement-breakpoint
ALTER TABLE "payroll_adjustments" ADD COLUMN "automation_case_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "digest_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "digest_batch" uuid;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_membership_id_org_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_meetings" ADD CONSTRAINT "assistant_meetings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_meetings" ADD CONSTRAINT "assistant_meetings_membership_id_org_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_readings" ADD CONSTRAINT "evidence_readings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_membership_id_org_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_policies" ADD CONSTRAINT "review_policies_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_policies" ADD CONSTRAINT "review_policies_membership_id_org_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_presence" ADD CONSTRAINT "review_presence_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_presence" ADD CONSTRAINT "review_presence_membership_id_org_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."org_memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_usage" ADD CONSTRAINT "review_usage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_usage" ADD CONSTRAINT "review_usage_case_id_review_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."review_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_chat_key" ON "ai_conversations" USING btree ("organization_id","membership_id","scope","key");--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_meeting_source" ON "assistant_meetings" USING btree ("membership_id","source");--> statement-breakpoint
CREATE UNIQUE INDEX "reading_scope" ON "evidence_readings" USING btree ("organization_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "review_one_version" ON "review_cases" USING btree ("organization_id","kind","entity_id","version");--> statement-breakpoint
CREATE INDEX "review_queue" ON "review_cases" USING btree ("state","updated_at");--> statement-breakpoint
CREATE INDEX "review_member" ON "review_cases" USING btree ("membership_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "review_generation" ON "review_policies" USING btree ("organization_id","generation");--> statement-breakpoint
CREATE UNIQUE INDEX "review_tab" ON "review_presence" USING btree ("membership_id","device");--> statement-breakpoint
CREATE INDEX "presence_expiry" ON "review_presence" USING btree ("expires");--> statement-breakpoint
CREATE INDEX "review_cost_window" ON "review_usage" USING btree ("organization_id","created_at");
--> statement-breakpoint
ALTER TABLE reimbursement_requests DROP CONSTRAINT reimbursement_valid_status, ADD CONSTRAINT reimbursement_valid_status CHECK (status in ('draft','pending','approved','rejected','returned','cancelled'));
--> statement-breakpoint
ALTER TABLE approval_actions ADD CONSTRAINT approval_subject CHECK ((actor_membership_id IS NULL) <> (automation_case_id IS NULL)), ADD FOREIGN KEY (automation_case_id) REFERENCES review_cases(id);
--> statement-breakpoint
ALTER TABLE work_session_versions ADD CONSTRAINT version_subject CHECK ((changed_by IS NULL) <> (automation_case_id IS NULL)), ADD FOREIGN KEY (automation_case_id) REFERENCES review_cases(id);
--> statement-breakpoint
ALTER TABLE payroll_adjustments ADD CONSTRAINT adjustment_subject CHECK (automation_case_id IS NULL OR approved_by IS NULL), ADD FOREIGN KEY (automation_case_id) REFERENCES review_cases(id);
--> statement-breakpoint
CREATE UNIQUE INDEX review_current ON review_cases(organization_id,kind,entity_id) WHERE state IN ('queued','running','manual','shadow','returned','appealed');
--> statement-breakpoint
CREATE INDEX digest_wait ON notifications(recipient_membership_id, digest_at) WHERE digest_at IS NOT NULL AND handled_at IS NULL;
--> statement-breakpoint
INSERT INTO ai_conversations(organization_id,membership_id,key,scope,title,created_at,updated_at)
SELECT organization_id,requested_by,coalesce(nullif(scope->>'conversationId',''),'primary'),coalesce(scope->>'scope','self'),
left((array_agg(scope->>'question' ORDER BY queued_at))[1],64),min(queued_at),max(queued_at)
FROM ai_jobs WHERE task_type='assistant_chat' AND scope->>'question' IS NOT NULL GROUP BY 1,2,3,4 ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Never reconstruct an unrecorded historical evidence fingerprint. Expose old
-- returns for resubmission but prevent silent approval of the current draft.
INSERT INTO review_cases(organization_id,membership_id,kind,entity_id,request_id,version,generation,round,state,reason,evidence_key,original_at,facts)
SELECT DISTINCT ON(w.organization_id,w.id) w.organization_id,w.membership_id,'work_session',w.id,a.id,w.version,0,1,'returned',
'历史退回，请核对原审批意见后由本人重新提交。','legacy',a.requested_at,'{"legacy":true}'::jsonb
FROM work_sessions w JOIN approval_requests a ON a.entity_id=w.id AND a.organization_id=w.organization_id AND a.entity_type='work_session'
WHERE a.status='returned' AND w.approval_status='returned' AND w.deleted_at IS NULL
ORDER BY w.organization_id,w.id,a.requested_at DESC,a.id DESC ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE INDEX review_deadline ON review_cases(deadline) WHERE state='returned' AND deadline IS NOT NULL;
--> statement-breakpoint
CREATE INDEX review_invoice ON review_cases(organization_id, (facts->>'invoiceKey')) WHERE kind='reimbursement';
