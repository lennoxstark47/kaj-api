CREATE TABLE "workflow_transitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"from_status_id" uuid,
	"to_status_id" uuid NOT NULL,
	"who" text DEFAULT 'anyone' NOT NULL,
	"required_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"subtasks_done" boolean DEFAULT false NOT NULL,
	CONSTRAINT "workflow_transitions_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "workflow_transitions_who" CHECK (who in ('anyone', 'assignee', 'managers')),
	CONSTRAINT "workflow_transitions_not_itself" CHECK (from_status_id is null or from_status_id <> to_status_id),
	CONSTRAINT "workflow_transitions_fields" CHECK (required_fields <@ array['assignee', 'points', 'estimate', 'due', 'description']::text[])
);
--> statement-breakpoint
ALTER TABLE "workflow_transitions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "workflow" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statuses" ADD CONSTRAINT "statuses_project_id" UNIQUE("project_id","id");--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_from" FOREIGN KEY ("project_id","from_status_id") REFERENCES "public"."statuses"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_to" FOREIGN KEY ("project_id","to_status_id") REFERENCES "public"."statuses"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_transitions_pair" ON "workflow_transitions" USING btree ("project_id","from_status_id","to_status_id") WHERE from_status_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_transitions_any" ON "workflow_transitions" USING btree ("project_id","to_status_id") WHERE from_status_id is null;--> statement-breakpoint
CREATE INDEX "workflow_transitions_project" ON "workflow_transitions" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_workflow" CHECK (workflow in ('open', 'restricted'));--> statement-breakpoint
CREATE POLICY "workspace_only" ON "workflow_transitions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);