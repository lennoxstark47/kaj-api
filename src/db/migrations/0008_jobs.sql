CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"taken_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"finished_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	CONSTRAINT "jobs_one_ending" CHECK (finished_at is null or failed_at is null)
);
--> statement-breakpoint
ALTER TABLE "jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_waiting" ON "jobs" USING btree ("run_at") WHERE finished_at is null and failed_at is null;--> statement-breakpoint
CREATE POLICY "workspace_only" ON "jobs" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Hands out work across workspaces, so it runs as the owner. It returns ids and the number of tries,
-- never what the work is about. Everything after it runs inside the job's own workspace. Jobs of a
-- suspended workspace wait. Review any change here as carefully as a policy.
create function jobs_take(p_limit integer)
returns table (job_id uuid, workspace_id uuid, attempt integer)
language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  -- Taken 8 times without an ending: the server stopped each time, perhaps because of this job.
  update jobs j set failed_at = clock_timestamp(), taken_until = null
  where j.finished_at is null and j.failed_at is null and j.attempts >= 8
    and j.taken_until < clock_timestamp();
  return query
    -- Materialized, or the limit could be applied more than once and lock more than asked for.
    with free as materialized (
      select j.id from jobs j
      join workspaces w on w.id = j.workspace_id and w.suspended_at is null
      where j.finished_at is null and j.failed_at is null and j.attempts < 8
        and j.run_at <= clock_timestamp()
        and (j.taken_until is null or j.taken_until < clock_timestamp())
      order by j.run_at
      limit p_limit
      for update of j skip locked)
    update jobs j set taken_until = clock_timestamp() + interval '5 minutes', attempts = j.attempts + 1
    from free where j.id = free.id
    returning j.id, j.workspace_id, j.attempts;
end $$;
--> statement-breakpoint
-- Finished jobs of every workspace, a week later. Failed ones stay.
create function jobs_remove_finished()
returns integer language sql security definer set search_path = public, pg_temp as $$
  with gone as (delete from jobs where finished_at < now() - interval '7 days' returning 1)
  select count(*)::integer from gone
$$;
