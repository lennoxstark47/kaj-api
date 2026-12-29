CREATE TABLE "automation_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"trigger" jsonb NOT NULL,
	"conditions" jsonb NOT NULL,
	"actions" jsonb NOT NULL,
	"enabled" boolean NOT NULL,
	"enabled_at" timestamp with time zone,
	"acts_for" uuid NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paused_reason" text,
	"paused_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "automation_rules_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "automation_rules_reason" CHECK (paused_reason in ('person', 'status', 'failures')),
	CONSTRAINT "automation_rules_paused" CHECK ((paused_reason is null) = (paused_at is null)),
	CONSTRAINT "automation_rules_on" CHECK (not enabled or (enabled_at is not null and paused_at is null)),
	CONSTRAINT "automation_rules_removed" CHECK (removed_at is null or not enabled)
);
--> statement-breakpoint
ALTER TABLE "automation_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "automation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"chain_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"result" text NOT NULL,
	"details" jsonb NOT NULL,
	CONSTRAINT "automation_runs_rule_event" UNIQUE("rule_id","event_id"),
	CONSTRAINT "automation_runs_result" CHECK (result in ('done', 'nothing', 'refused', 'stopped'))
);
--> statement-breakpoint
ALTER TABLE "automation_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity" ADD COLUMN "automation_rule_id" uuid;--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "automation_rule_id" uuid;--> statement-breakpoint
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_project_link" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_acts_for" FOREIGN KEY ("workspace_id","acts_for") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_rule_link" FOREIGN KEY ("workspace_id","rule_id") REFERENCES "public"."automation_rules"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_issue" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "public"."issues"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_rules_project" ON "automation_rules" USING btree ("project_id","position");--> statement-breakpoint
CREATE INDEX "automation_rules_person" ON "automation_rules" USING btree ("workspace_id","acts_for");--> statement-breakpoint
CREATE INDEX "automation_runs_rule" ON "automation_runs" USING btree ("rule_id","created_at");--> statement-breakpoint
CREATE INDEX "automation_runs_workspace" ON "automation_runs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "automation_runs_chain" ON "automation_runs" USING btree ("chain_id");--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_rule" FOREIGN KEY ("workspace_id","automation_rule_id") REFERENCES "public"."automation_rules"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_rule" FOREIGN KEY ("workspace_id","automation_rule_id") REFERENCES "public"."automation_rules"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "workspace_only" ON "automation_rules" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "automation_runs" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- What rules did in every workspace, 90 days later. What they changed stays in history.
create function automation_forget_runs()
returns integer language sql security definer set search_path = public, pg_temp as $$
  with gone as (delete from automation_runs where created_at < now() - interval '90 days' returning 1)
  select count(*)::integer from gone
$$;
