CREATE TABLE "attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"issue_id" uuid,
	"added_by" uuid NOT NULL,
	"name" text NOT NULL,
	"type" text,
	"bytes" integer NOT NULL,
	"parts_received" integer DEFAULT 0 NOT NULL,
	"ready_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "attachments_bytes" CHECK (bytes > 0),
	CONSTRAINT "attachments_ready" CHECK (ready_at is null or type is not null),
	CONSTRAINT "attachments_removed" CHECK ((removed_at is null) = (removed_by is null))
);
--> statement-breakpoint
ALTER TABLE "attachments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_issue_link" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "public"."issues"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_person" FOREIGN KEY ("workspace_id","added_by") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_remover" FOREIGN KEY ("workspace_id","removed_by") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_issue" ON "attachments" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE POLICY "workspace_only" ON "attachments" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Files of every workspace that were removed 30 days ago, or never got onto an issue within 7 days.
create function attachments_to_erase()
returns table (id uuid, workspace_id uuid, bytes integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.id, a.workspace_id, a.bytes from attachments a
  where a.removed_at < now() - interval '30 days'
    or ((a.issue_id is null or a.ready_at is null) and a.created_at < now() - interval '7 days')
  order by a.created_at limit 500
$$;
--> statement-breakpoint
-- Once its bytes are gone. The same conditions again, so it can never forget a file that is in use.
create function attachment_erased(gone uuid)
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from attachments a where a.id = gone and (
    a.removed_at < now() - interval '30 days'
    or ((a.issue_id is null or a.ready_at is null) and a.created_at < now() - interval '7 days'))
$$;
