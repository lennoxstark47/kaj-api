CREATE TABLE "project_import_parts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"part" integer NOT NULL,
	"bytes" "bytea" NOT NULL,
	CONSTRAINT "project_import_parts_part" UNIQUE("import_id","part")
);
--> statement-breakpoint
ALTER TABLE "project_import_parts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "project_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"bytes" integer NOT NULL,
	"parts_received" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'receiving' NOT NULL,
	"problem" text,
	"summary" jsonb,
	"choices" jsonb,
	"project_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_imports_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "project_imports_state" CHECK (state in ('receiving', 'ready', 'importing', 'done', 'failed')),
	CONSTRAINT "project_imports_done" CHECK ((state = 'done') = (project_id is not null)),
	CONSTRAINT "project_imports_failed" CHECK (state <> 'failed' or problem is not null),
	CONSTRAINT "project_imports_read" CHECK (state in ('receiving', 'failed') or summary is not null)
);
--> statement-breakpoint
ALTER TABLE "project_imports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "placeholder_email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "placeholder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_import_parts" ADD CONSTRAINT "project_import_parts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_import_parts" ADD CONSTRAINT "project_import_parts_import" FOREIGN KEY ("workspace_id","import_id") REFERENCES "public"."project_imports"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_imports" ADD CONSTRAINT "project_imports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_imports" ADD CONSTRAINT "project_imports_person" FOREIGN KEY ("workspace_id","created_by") REFERENCES "public"."memberships"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_imports" ADD CONSTRAINT "project_imports_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_imports_expires" ON "project_imports" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_placeholder" CHECK (placeholder_email is null or (deactivated_at is not null and role = 'member'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_placeholder" CHECK (not placeholder or email like '%.invalid');--> statement-breakpoint
CREATE POLICY "workspace_only" ON "project_import_parts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "workspace_only" ON "project_imports" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- A placeholder has no password, so nobody may ever be asked for one, or be sent a link to set one.
create or replace function user_for_sign_in(p_email text)
returns table (user_id uuid, password_hash text)
language sql stable security definer set search_path = public, pg_temp as $$
  select id, password_hash from users where email = lower(p_email) and not placeholder
$$;
--> statement-breakpoint
create or replace function password_reset_create(p_email text, p_token_hash text, p_expires_at timestamptz)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid;
begin
  select id into v_user from users where email = lower(p_email) and not placeholder for update;
  if v_user is null then return false; end if;
  delete from password_resets where user_id = v_user;
  insert into password_resets (user_id, token_hash, expires_at) values (v_user, p_token_hash, p_expires_at);
  return true;
end $$;
--> statement-breakpoint
create or replace function session_create(p_user_id uuid, p_token_hash text, p_expires_at timestamptz)
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from sessions where user_id = p_user_id and expires_at <= now();
  insert into sessions (user_id, token_hash, expires_at)
    select id, p_token_hash, p_expires_at from users where id = p_user_id and not placeholder;
$$;
--> statement-breakpoint
-- Someone who isn't here, in the current workspace only. It says nothing about who has an account.
create function placeholder_create(p_name text, p_email text)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  v_user uuid := gen_random_uuid();
begin
  if v_workspace is null then raise exception 'No workspace is set'; end if;
  insert into users (id, email, name, password_hash, placeholder)
    values (v_user, v_user || '@placeholder.invalid', p_name, '!', true);
  insert into memberships (workspace_id, user_id, role, deactivated_at, placeholder_email)
    values (v_workspace, v_user, 'member', now(), lower(p_email));
  return v_user;
end $$;
--> statement-breakpoint
-- Everything of a placeholder becomes the person's, and the placeholder is gone. History changes here
-- and nowhere else: not what happened, only who it was. Every link to a membership is found by itself,
-- so a table that is added later is never forgotten.
create function placeholder_replace(p_placeholder uuid, p_person uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  v_link record;
begin
  if not exists (select 1 from memberships m join users u on u.id = m.user_id
      where m.workspace_id = v_workspace and m.user_id = p_placeholder and u.placeholder
        and m.placeholder_email is not null)
    or not exists (select 1 from memberships m join users u on u.id = m.user_id
      where m.workspace_id = v_workspace and m.user_id = p_person and not u.placeholder)
  then raise exception 'Not a placeholder and a person of this workspace'; end if;

  -- Where both have a row and only one may be there, the person's own stays.
  delete from project_members p where p.workspace_id = v_workspace and p.user_id = p_placeholder
    and exists (select 1 from project_members o where o.project_id = p.project_id and o.user_id = p_person);
  delete from timesheets t where t.workspace_id = v_workspace and t.user_id = p_placeholder
    and exists (select 1 from timesheets o where o.project_id = t.project_id
      and o.user_id = p_person and o.week_start = t.week_start);

  for v_link in
    select c.conrelid::regclass as in_table, a.attname as in_column
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[2]
    where c.contype = 'f' and c.confrelid = 'memberships'::regclass and array_length(c.conkey, 1) = 2
  loop
    execute format('update %s set %I = $1 where workspace_id = $2 and %I = $3',
      v_link.in_table, v_link.in_column, v_link.in_column) using p_person, v_workspace, p_placeholder;
  end loop;

  update activity set
    old_value = replace(old_value::text, p_placeholder::text, p_person::text)::jsonb,
    new_value = replace(new_value::text, p_placeholder::text, p_person::text)::jsonb
  where workspace_id = v_workspace
    and (old_value::text like '%' || p_placeholder || '%' or new_value::text like '%' || p_placeholder || '%');
  update automation_rules set
    conditions = replace(conditions::text, p_placeholder::text, p_person::text)::jsonb,
    actions = replace(actions::text, p_placeholder::text, p_person::text)::jsonb
  where workspace_id = v_workspace
    and (conditions::text like '%' || p_placeholder || '%' or actions::text like '%' || p_placeholder || '%');
  update project_imports set choices = replace(choices::text, p_placeholder::text, p_person::text)::jsonb
  where workspace_id = v_workspace and choices::text like '%' || p_placeholder || '%';

  delete from memberships where workspace_id = v_workspace and user_id = p_placeholder;
  delete from users where id = p_placeholder and placeholder;
end $$;
--> statement-breakpoint
-- Project files of every workspace that were being imported, a day later.
create function project_imports_forget()
returns integer language sql security definer set search_path = public, pg_temp as $$
  with gone as (delete from project_imports where expires_at < now() returning 1)
  select count(*)::integer from gone
$$;
