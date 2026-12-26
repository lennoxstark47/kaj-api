ALTER TABLE "github_new_installations" ADD COLUMN "requested_by" bigint;--> statement-breakpoint
ALTER TABLE "github_sign_ins" ADD COLUMN "finding" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- As before, and it also keeps who had asked an owner for the app, if someone had. The new value may be
-- left out, for a server that is still running the version before. Review any change here as carefully
-- as a policy.
drop function github_receive(uuid, bigint, text, bigint);
--> statement-breakpoint
create function github_receive(p_delivery uuid, p_installation bigint, p_account text, p_installed_by bigint, p_requested_by bigint default null)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_workspace uuid;
begin
  insert into github_deliveries (id) values (p_delivery) on conflict do nothing;
  if not found then return null; end if;
  if p_installed_by is not null then
    insert into github_new_installations (installation_id, account_name, installed_by, requested_by)
    values (p_installation, p_account, p_installed_by, p_requested_by) on conflict do nothing;
  end if;
  select i.workspace_id into v_workspace from github_installations i
  where i.installation_id = p_installation and i.removed_at is null;
  return v_workspace;
end $$;
--> statement-breakpoint
create or replace function github_forget()
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from github_deliveries where created_at < now() - interval '7 days';
  delete from github_new_installations
  where created_at < now() - case when requested_by is null then interval '1 day' else interval '30 days' end;
$$;
--> statement-breakpoint
drop function github_installed_by(bigint, bigint);
--> statement-breakpoint
-- Whether GitHub's signed message named this person as the one who installed the app, a day ago at most,
-- or who had asked an owner for it, 30 days ago at most. Empty while no such message has come. It
-- answers only about a number and a person that are already known. Review any change here as carefully
-- as a policy.
create function github_belongs_to(p_installation bigint, p_person bigint)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select (installed_by = p_person and created_at > now() - interval '1 day')
    or coalesce(requested_by = p_person, false)
  from github_new_installations
  where installation_id = p_installation
    and created_at > now() - case when requested_by is null then interval '1 day' else interval '30 days' end;
$$;
--> statement-breakpoint
-- The installations that belong to this person in the same way, and that no workspace has connected.
-- Only for someone who has just signed in at GitHub. Review any change here as carefully as a policy.
create function github_waiting_for(p_person bigint)
returns setof bigint language sql stable security definer set search_path = public, pg_temp as $$
  select n.installation_id from github_new_installations n
  where (n.installed_by = p_person or n.requested_by = p_person)
    and github_belongs_to(n.installation_id, p_person)
    and not exists (select 1 from github_installations i where i.installation_id = n.installation_id)
  order by n.created_at desc
  limit 10;
$$;
