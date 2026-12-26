CREATE TABLE "user_appearance" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"accent" text,
	"theme" text,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "user_appearance_accent" CHECK ("user_appearance"."accent" ~ '^#[0-9a-f]{6}$'),
	CONSTRAINT "user_appearance_theme" CHECK ("user_appearance"."theme" IN ('system', 'light', 'dark'))
);
--> statement-breakpoint
ALTER TABLE "user_appearance" ADD CONSTRAINT "user_appearance_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;