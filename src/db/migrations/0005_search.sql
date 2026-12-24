create extension if not exists pg_trgm;
--> statement-breakpoint
-- Used only by services/search.ts. It isn't in schema.ts, so reading an issue doesn't fetch it.
-- 'simple' assumes no language, so Bangla works. There is no text index: PostgreSQL doesn't use one
-- behind row-level security, and searching inside one workspace's rows is fast without it.
alter table issues add column search tsvector
  generated always as (to_tsvector('simple', title || ' ' || description)) stored;
--> statement-breakpoint
create index issues_updated on issues (workspace_id, updated_at desc);
