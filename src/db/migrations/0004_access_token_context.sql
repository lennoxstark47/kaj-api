-- The lookup for /mcp, made before the workspace is known. It runs as the owner, so it passes the
-- policies. Review any change here as carefully as a policy.
create function access_token_context(p_token_hash text)
returns table (token_id uuid, user_id uuid, workspace_id uuid, workspace_slug text, workspace_role text, scopes text[], mcp_enabled boolean)
language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  -- Once a minute is enough for "used 4 min ago", and saves a write on most calls.
  update access_tokens t set last_used_at = now()
  where t.token_hash = p_token_hash and t.revoked_at is null and t.expires_at > now()
    and (t.last_used_at is null or t.last_used_at < now() - interval '1 minute');
  return query
    select t.id, t.user_id, w.id, w.slug, m.role, t.scopes, w.mcp_enabled
    from access_tokens t
    join workspaces w on w.id = t.workspace_id and w.suspended_at is null
    join memberships m on m.workspace_id = t.workspace_id and m.user_id = t.user_id
      and m.deactivated_at is null
    where t.token_hash = p_token_hash and t.revoked_at is null and t.expires_at > now();
end $$;
