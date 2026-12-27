CREATE TABLE "ai_answers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"job" text NOT NULL,
	"answer" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_answers_question" UNIQUE("workspace_id","fingerprint")
);
--> statement-breakpoint
ALTER TABLE "ai_answers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ai_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"job" text NOT NULL,
	"model" text NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost" numeric(14, 10) NOT NULL,
	"result" text NOT NULL,
	"milliseconds" integer,
	CONSTRAINT "ai_requests_cost" CHECK (cost >= 0),
	CONSTRAINT "ai_requests_result" CHECK (result in ('waiting', 'done', 'shape', 'refused', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "ai_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ai_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"key_encrypted" text,
	"key_set_by" uuid,
	"key_set_at" timestamp with time zone,
	"monthly_limit_cents" integer DEFAULT 500 NOT NULL,
	"models" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_settings_workspace_id_unique" UNIQUE("workspace_id"),
	CONSTRAINT "ai_settings_on" CHECK (not enabled or key_encrypted is not null),
	CONSTRAINT "ai_settings_key" CHECK ((key_encrypted is null) = (key_set_by is null) and (key_encrypted is null) = (key_set_at is null)),
	CONSTRAINT "ai_settings_limit" CHECK (monthly_limit_cents between 0 and 100000)
);
--> statement-breakpoint
ALTER TABLE "ai_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_answers" ADD CONSTRAINT "ai_answers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_person" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_settings" ADD CONSTRAINT "ai_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_settings" ADD CONSTRAINT "ai_settings_key_set_by" FOREIGN KEY ("workspace_id","key_set_by") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_answers_expires" ON "ai_answers" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "ai_requests_month" ON "ai_requests" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE POLICY "workspace_only" ON "ai_answers" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "ai_requests" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "ai_settings" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Remembered answers of every workspace, 30 days later.
create function ai_forget_answers()
returns integer language sql security definer set search_path = public, pg_temp as $$
  with gone as (delete from ai_answers where expires_at < now() returning 1)
  select count(*)::integer from gone
$$;--> statement-breakpoint
-- Whether any workspace uses AI. While none does, Kaj doesn't even read the public list of models.
create function ai_is_used()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from ai_settings where enabled)
$$;
