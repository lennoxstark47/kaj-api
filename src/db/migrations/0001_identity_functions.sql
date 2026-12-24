-- Lookups made before the workspace is known. They run as the owner, so they pass the policies.
-- Each returns only what is needed. Review any change here as carefully as a policy.

create function session_context(p_token_hash text, p_slug text)
returns table (user_id uuid, email text, name text, theme text, workspace_id uuid, workspace_role text)
language sql stable security definer set search_path = public, pg_temp as $$
  select u.id, u.email, u.name, u.theme, w.id, case when w.id is not null then m.role end
  from sessions s
  join users u on u.id = s.user_id
  left join memberships m on m.user_id = u.id and m.deactivated_at is null
    and m.workspace_id = (select x.id from workspaces x where x.slug = p_slug and x.suspended_at is null)
  left join workspaces w on w.id = m.workspace_id
  where s.token_hash = p_token_hash and s.expires_at > now()
$$;
--> statement-breakpoint
create function session_create(p_user_id uuid, p_token_hash text, p_expires_at timestamptz)
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from sessions where user_id = p_user_id and expires_at <= now();
  insert into sessions (user_id, token_hash, expires_at) values (p_user_id, p_token_hash, p_expires_at);
$$;
--> statement-breakpoint
create function session_delete(p_token_hash text)
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from sessions where token_hash = p_token_hash
$$;
--> statement-breakpoint
create function user_for_sign_in(p_email text)
returns table (user_id uuid, password_hash text)
language sql stable security definer set search_path = public, pg_temp as $$
  select id, password_hash from users where email = lower(p_email)
$$;
--> statement-breakpoint
create function user_create(p_email text, p_name text, p_password_hash text)
returns uuid language sql security definer set search_path = public, pg_temp as $$
  insert into users (email, name, password_hash) values (lower(p_email), p_name, p_password_hash) returning id
$$;
--> statement-breakpoint
create function user_workspaces(p_user_id uuid)
returns table (slug text, name text, role text)
language sql stable security definer set search_path = public, pg_temp as $$
  select w.slug, w.name, m.role
  from memberships m join workspaces w on w.id = m.workspace_id
  where m.user_id = p_user_id and m.deactivated_at is null and w.suspended_at is null
  order by lower(w.name), w.slug
$$;
--> statement-breakpoint
create function invitation_by_token(p_token_hash text)
returns table (invitation_id uuid, workspace_id uuid, workspace_slug text, workspace_name text, email text, user_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select i.id, w.id, w.slug, w.name, i.email, u.id
  from invitations i
  join workspaces w on w.id = i.workspace_id
  left join users u on u.email = i.email
  where i.token_hash = p_token_hash and i.accepted_at is null and i.expires_at > now()
    and w.suspended_at is null
$$;
--> statement-breakpoint
-- Returns false when nobody has this address. A new link replaces any earlier one.
create function password_reset_create(p_email text, p_token_hash text, p_expires_at timestamptz)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid;
begin
  select id into v_user from users where email = lower(p_email) for update;
  if v_user is null then return false; end if;
  delete from password_resets where user_id = v_user;
  insert into password_resets (user_id, token_hash, expires_at) values (v_user, p_token_hash, p_expires_at);
  return true;
end $$;
--> statement-breakpoint
create function password_reset_valid(p_token_hash text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from password_resets
    where token_hash = p_token_hash and used_at is null and expires_at > now())
$$;
--> statement-breakpoint
-- Uses the link once, sets the password and signs the person out everywhere.
create function password_reset_use(p_token_hash text, p_password_hash text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid;
begin
  update password_resets set used_at = now()
    where token_hash = p_token_hash and used_at is null and expires_at > now()
    returning user_id into v_user;
  if v_user is null then return false; end if;
  update users set password_hash = p_password_hash where id = v_user;
  delete from sessions where user_id = v_user;
  return true;
end $$;
