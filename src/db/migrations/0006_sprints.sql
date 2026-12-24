CREATE TABLE "sprint_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"sprint_id" uuid NOT NULL,
	"day" date NOT NULL,
	"points_total" integer NOT NULL,
	"points_done" integer NOT NULL,
	CONSTRAINT "sprint_days_sprint_day" UNIQUE("sprint_id","day")
);
--> statement-breakpoint
ALTER TABLE "sprint_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "sprints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"goal" text,
	"starts_on" date,
	"ends_on" date,
	"state" text DEFAULT 'planned' NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "sprints_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "sprints_state" CHECK (state in ('planned', 'active', 'completed')),
	CONSTRAINT "sprints_dates_in_order" CHECK (ends_on >= starts_on),
	CONSTRAINT "sprints_dates_known" CHECK (state = 'planned' or (starts_on is not null and ends_on is not null)),
	CONSTRAINT "sprints_completed" CHECK ((state = 'completed') = (completed_at is not null))
);
--> statement-breakpoint
ALTER TABLE "sprints" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "sprint_id" uuid;--> statement-breakpoint
ALTER TABLE "sprint_days" ADD CONSTRAINT "sprint_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sprint_days" ADD CONSTRAINT "sprint_days_sprint" FOREIGN KEY ("workspace_id","sprint_id") REFERENCES "public"."sprints"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sprints_project_name" ON "sprints" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "sprints_one_active" ON "sprints" USING btree ("project_id") WHERE state = 'active';--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_sprint_link" FOREIGN KEY ("workspace_id","sprint_id") REFERENCES "public"."sprints"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issues_sprint" ON "issues" USING btree ("sprint_id");--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_no_own_sprint" CHECK (sprint_id is null or type not in ('epic', 'subtask'));--> statement-breakpoint
CREATE POLICY "workspace_only" ON "sprint_days" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "sprints" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- For the task that adds a daily row, which works through one workspace at a time. It returns ids
-- only, and runs as the owner. Review any change here as carefully as a policy.
create function workspaces_with_active_sprints()
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct s.workspace_id from sprints s where s.state = 'active'
$$;
