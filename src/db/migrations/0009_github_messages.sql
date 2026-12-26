CREATE TABLE "github_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "github_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "github_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"installation_id" bigint NOT NULL,
	"account_name" text NOT NULL,
	"connected_by" uuid NOT NULL,
	"suspended_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	CONSTRAINT "github_installations_installation_id_unique" UNIQUE("installation_id"),
	CONSTRAINT "github_installations_workspace_id" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "github_installations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "github_new_installations" (
	"installation_id" bigint PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"account_name" text NOT NULL,
	"installed_by" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "github_new_installations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_connected_by" FOREIGN KEY ("workspace_id","connected_by") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "workspace_only" ON "github_installations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Remembers a message from GitHub and finds its workspace, before the workspace is known. It runs as
-- the owner, so it passes the policies. It returns nothing for a repeated message, and for an
-- installation that no workspace has connected. If the app was just installed, it keeps who did it,
-- so that nobody else can connect it. Review any change here as carefully as a policy.
create function github_receive(p_delivery uuid, p_installation bigint, p_account text, p_installed_by bigint)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_workspace uuid;
begin
  insert into github_deliveries (id) values (p_delivery) on conflict do nothing;
  if not found then return null; end if;
  if p_installed_by is not null then
    insert into github_new_installations (installation_id, account_name, installed_by)
    values (p_installation, p_account, p_installed_by) on conflict do nothing;
  end if;
  select i.workspace_id into v_workspace from github_installations i
  where i.installation_id = p_installation and i.removed_at is null;
  return v_workspace;
end $$;
--> statement-breakpoint
create function github_forget()
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from github_deliveries where created_at < now() - interval '7 days';
  delete from github_new_installations where created_at < now() - interval '1 day';
$$;
