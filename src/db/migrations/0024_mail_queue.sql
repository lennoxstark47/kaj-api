ALTER TABLE "invitations" ADD COLUMN "email_state" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "emailed_by" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "link_locked" text;--> statement-breakpoint
ALTER TABLE "password_resets" ADD COLUMN "link_locked" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "mail_service" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_email_state" CHECK (email_state in ('waiting', 'sent', 'failed'));--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_link_locked" CHECK (link_locked is null or email_state = 'waiting');--> statement-breakpoint
drop function password_reset_create(text, text, timestamptz);
--> statement-breakpoint
-- Returns false when nobody has this address. A new link replaces any earlier one. The email is a job,
-- and a job needs a workspace: one the person can open, if there is one. It holds the number of the
-- link only.
create function password_reset_create(p_email text, p_token_hash text, p_expires_at timestamptz, p_link text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid; v_reset uuid;
begin
  select id into v_user from users where email = lower(p_email) and not placeholder for update;
  if v_user is null then return false; end if;
  delete from password_resets where user_id = v_user;
  insert into password_resets (user_id, token_hash, expires_at, link_locked)
    values (v_user, p_token_hash, p_expires_at, p_link) returning id into v_reset;
  insert into jobs (workspace_id, kind, payload)
    select m.workspace_id, 'mail.password_reset', jsonb_build_object('reset', v_reset)
    from memberships m join workspaces w on w.id = m.workspace_id
    where m.user_id = v_user
    order by w.suspended_at is not null, m.deactivated_at is not null, m.created_at, m.id
    limit 1;
  return true;
end $$;
--> statement-breakpoint
-- For the job that sends the email. Only for someone of the workspace the job runs in, and only while
-- the link still works. The link is encrypted.
create function password_reset_to_send(p_reset uuid)
returns table (email text, link text)
language sql stable security definer set search_path = public, pg_temp as $$
  select u.email, r.link_locked
  from password_resets r join users u on u.id = r.user_id
  where r.id = p_reset and r.link_locked is not null and r.used_at is null and r.expires_at > now()
    and exists (select 1 from memberships m where m.user_id = r.user_id
      and m.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
$$;
--> statement-breakpoint
create function password_reset_sent(p_reset uuid)
returns void language sql security definer set search_path = public, pg_temp as $$
  update password_resets r set link_locked = null
  where r.id = p_reset and exists (select 1 from memberships m where m.user_id = r.user_id
    and m.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
$$;
