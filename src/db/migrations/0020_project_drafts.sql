CREATE TABLE "project_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"name" text NOT NULL,
	"key" text NOT NULL,
	"state" text DEFAULT 'reading' NOT NULL,
	"problem" text,
	"draft" jsonb,
	"choices" jsonb DEFAULT '{"unticked":[],"added":[],"dismissed":[],"answers":{}}'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_drafts_state" CHECK (state in ('reading', 'ready', 'failed')),
	CONSTRAINT "project_drafts_draft" CHECK ((state = 'ready') = (draft is not null)),
	CONSTRAINT "project_drafts_problem" CHECK ((state = 'failed') = (problem is not null))
);
--> statement-breakpoint
ALTER TABLE "project_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "project_drafts" ADD CONSTRAINT "project_drafts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_drafts" ADD CONSTRAINT "project_drafts_person" FOREIGN KEY ("workspace_id","created_by") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_drafts_expires" ON "project_drafts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "project_drafts_mine" ON "project_drafts" USING btree ("workspace_id","created_by");--> statement-breakpoint
CREATE POLICY "workspace_only" ON "project_drafts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Drafts of every workspace that nobody used, 7 days later.
create function project_drafts_forget()
returns integer language sql security definer set search_path = public, pg_temp as $$
  with gone as (delete from project_drafts where expires_at < now() returning 1)
  select count(*)::integer from gone
$$;
