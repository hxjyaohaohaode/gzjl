ALTER TABLE "ai_jobs" ADD COLUMN "preview" text;--> statement-breakpoint
ALTER TABLE "review_cases" ADD COLUMN "eligible_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "review_ready" ON "review_cases" USING btree ("state","eligible_at");