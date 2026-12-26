CREATE TABLE "pull_request_tries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"commit" text NOT NULL,
	"result" text NOT NULL,
	"happened_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pull_request_tries_commit" UNIQUE("pull_request_id","commit"),
	CONSTRAINT "pull_request_tries_result" CHECK (result in ('passed', 'failed', 'changes'))
);
--> statement-breakpoint
ALTER TABLE "pull_request_tries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "tries_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_request_tries" ADD CONSTRAINT "pull_request_tries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_tries" ADD CONSTRAINT "pull_request_tries_link" FOREIGN KEY ("workspace_id","pull_request_id") REFERENCES "public"."pull_requests"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "workspace_only" ON "pull_request_tries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Pull requests whose earlier commits were never asked about, in every workspace. It returns only
-- numbers, and the reading itself happens inside the workspace. At most 100 for each account in an
-- hour, the latest first, because GitHub's limit is shared with the messages that people wait for.
-- Review any change here as carefully as a policy.
create function github_tries_due()
returns table (workspace_id uuid, repository bigint, number integer)
language sql stable security definer set search_path = public, pg_temp as $$
  with due as (
    select p.workspace_id, r.github_id as repository, p.number,
      row_number() over (partition by i.id order by p.github_updated_at desc, p.id) as place
    from pull_requests p
    join github_repositories r on r.id = p.repository_id and r.removed_at is null
    join github_installations i on i.id = r.github_installation_id
      and i.removed_at is null and i.suspended_at is null
    join workspaces w on w.id = p.workspace_id and w.suspended_at is null
    where p.tries_read_at is null
      and exists (select 1 from project_repositories u where u.repository_id = r.id)
      and not exists (
        select 1 from jobs j
        where j.workspace_id = p.workspace_id and j.kind = 'github.tries'
          and j.payload = jsonb_build_object('repository', r.github_id, 'number', p.number)
          and j.finished_at is null
          and (j.failed_at is null or j.failed_at > now() - interval '1 day')))
  select d.workspace_id, d.repository, d.number from due d where d.place <= 100;
$$;
