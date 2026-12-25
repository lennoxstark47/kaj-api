CREATE TABLE "issue_pull_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"added_by_hand" boolean DEFAULT false NOT NULL,
	"removed_by_hand" boolean DEFAULT false NOT NULL,
	CONSTRAINT "issue_pull_requests_pair" UNIQUE("issue_id","pull_request_id"),
	CONSTRAINT "issue_pull_requests_marks" CHECK (not (added_by_hand and removed_by_hand))
);
--> statement-breakpoint
ALTER TABLE "issue_pull_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "pull_request_commits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"sha" text NOT NULL,
	"message" text NOT NULL,
	"author" text NOT NULL,
	"committed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pull_request_commits_position" UNIQUE("pull_request_id","position")
);
--> statement-breakpoint
ALTER TABLE "pull_request_commits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "pull_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"branch" text NOT NULL,
	"base_branch" text NOT NULL,
	"author" text NOT NULL,
	"state" text NOT NULL,
	"review" text NOT NULL,
	"checks" text NOT NULL,
	"from_fork" boolean NOT NULL,
	"head_commit" text NOT NULL,
	"commit_count" integer NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"github_updated_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	"checks_read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pull_requests_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "pull_requests_number" UNIQUE("repository_id","number"),
	CONSTRAINT "pull_requests_state" CHECK (state in ('draft', 'open', 'merged', 'closed')),
	CONSTRAINT "pull_requests_review" CHECK (review in ('none', 'waiting', 'approved', 'changes')),
	CONSTRAINT "pull_requests_checks" CHECK (checks in ('none', 'running', 'passed', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "pull_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "github_repositories" ADD COLUMN "read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issue_pull_requests" ADD CONSTRAINT "issue_pull_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_pull_requests" ADD CONSTRAINT "issue_pull_requests_issue" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "public"."issues"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_pull_requests" ADD CONSTRAINT "issue_pull_requests_link" FOREIGN KEY ("workspace_id","pull_request_id") REFERENCES "public"."pull_requests"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_commits" ADD CONSTRAINT "pull_request_commits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_commits" ADD CONSTRAINT "pull_request_commits_link" FOREIGN KEY ("workspace_id","pull_request_id") REFERENCES "public"."pull_requests"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_repository" FOREIGN KEY ("workspace_id","repository_id") REFERENCES "public"."github_repositories"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_pull_requests_pull_request" ON "issue_pull_requests" USING btree ("pull_request_id");--> statement-breakpoint
CREATE INDEX "pull_requests_commit" ON "pull_requests" USING btree ("repository_id","head_commit");--> statement-breakpoint
CREATE POLICY "workspace_only" ON "issue_pull_requests" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "pull_request_commits" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "pull_requests" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- What Kaj hasn't read from GitHub for a day, in every workspace. It returns only numbers, and the
-- reading itself happens inside the workspace. Without a repository, the row is about an account.
-- Something that is waiting, or failed today, is left out, so that a lasting problem doesn't pile up.
-- Review any change here as carefully as a policy.
create function github_due()
returns table (workspace_id uuid, installation bigint, repository bigint)
language sql stable security definer set search_path = public, pg_temp as $$
  with due as (
    select i.workspace_id, i.installation_id as installation, null::bigint as repository,
      'github.installation' as kind, jsonb_build_object('installation', i.installation_id) as payload
    from github_installations i
    join workspaces w on w.id = i.workspace_id and w.suspended_at is null
    where i.removed_at is null and i.read_at < now() - interval '1 day'
    union all
    select r.workspace_id, i.installation_id, r.github_id,
      'github.repository', jsonb_build_object('repository', r.github_id)
    from github_repositories r
    join github_installations i on i.id = r.github_installation_id
      and i.removed_at is null and i.suspended_at is null
    join workspaces w on w.id = r.workspace_id and w.suspended_at is null
    where r.removed_at is null and (r.read_at is null or r.read_at < now() - interval '1 day')
      and exists (select 1 from project_repositories p where p.repository_id = r.id))
  select d.workspace_id, d.installation, d.repository from due d
  where not exists (
    select 1 from jobs j
    where j.workspace_id = d.workspace_id and j.kind = d.kind and j.payload = d.payload
      and j.finished_at is null
      and (j.failed_at is null or j.failed_at > now() - interval '1 day'))
  limit 1000;
$$;
