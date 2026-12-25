CREATE TABLE "github_repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"github_installation_id" uuid NOT NULL,
	"github_id" bigint NOT NULL,
	"name" text NOT NULL,
	"private" boolean NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "github_repositories_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "github_repositories_github_id" UNIQUE("workspace_id","github_id")
);
--> statement-breakpoint
ALTER TABLE "github_repositories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "github_sign_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"state_hash" text NOT NULL,
	"session_hash" text NOT NULL,
	"installation_id" bigint,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "github_sign_ins_state_hash_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
ALTER TABLE "github_sign_ins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "project_repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	CONSTRAINT "project_repositories_project_repository" UNIQUE("project_id","repository_id")
);
--> statement-breakpoint
ALTER TABLE "project_repositories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity" ADD COLUMN "github_installation_id" uuid;--> statement-breakpoint
ALTER TABLE "github_installations" ADD COLUMN "account_type" text NOT NULL;--> statement-breakpoint
ALTER TABLE "github_installations" ADD COLUMN "read_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "github_repositories" ADD CONSTRAINT "github_repositories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_repositories" ADD CONSTRAINT "github_repositories_installation_link" FOREIGN KEY ("workspace_id","github_installation_id") REFERENCES "public"."github_installations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_sign_ins" ADD CONSTRAINT "github_sign_ins_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_sign_ins" ADD CONSTRAINT "github_sign_ins_person" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_repositories" ADD CONSTRAINT "project_repositories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_repositories" ADD CONSTRAINT "project_repositories_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_repositories" ADD CONSTRAINT "project_repositories_link" FOREIGN KEY ("workspace_id","repository_id") REFERENCES "public"."github_repositories"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_repositories_installation" ON "github_repositories" USING btree ("github_installation_id");--> statement-breakpoint
CREATE INDEX "project_repositories_repository" ON "project_repositories" USING btree ("repository_id");--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_github" FOREIGN KEY ("workspace_id","github_installation_id") REFERENCES "public"."github_installations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "workspace_only" ON "github_repositories" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "github_sign_ins" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "project_repositories" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Whether GitHub's signed message named this person as the one who installed the app. Empty while no
-- such message has come. It answers only about a number and a person that are already known. Review
-- any change here as carefully as a policy.
create function github_installed_by(p_installation bigint, p_person bigint)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select installed_by = p_person from github_new_installations
  where installation_id = p_installation and created_at > now() - interval '1 day';
$$;
