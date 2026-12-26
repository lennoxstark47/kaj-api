CREATE TABLE "board_columns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"min_cards" integer,
	"max_cards" integer,
	CONSTRAINT "board_columns_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "board_columns_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "board_columns_limits" CHECK ((min_cards is null or min_cards > 0) and (max_cards is null or max_cards > 0)
        and (min_cards is null or max_cards is null or min_cards <= max_cards))
);
--> statement-breakpoint
ALTER TABLE "board_columns" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "settings_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "statuses" ADD COLUMN "column_id" uuid;--> statement-breakpoint
ALTER TABLE "board_columns" ADD CONSTRAINT "board_columns_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_columns" ADD CONSTRAINT "board_columns_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_columns_project" ON "board_columns" USING btree ("project_id","position");--> statement-breakpoint
ALTER TABLE "statuses" ADD CONSTRAINT "statuses_column" FOREIGN KEY ("project_id","column_id") REFERENCES "public"."board_columns"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Two statuses in one project should never have shared a name, and nothing made one, but until now
-- nothing stopped it either. Keep the first by position and number the rest, counting up until the
-- name is free, so the unique index below can be created whatever the database holds.
do $$
declare
  dup record;
  candidate text;
  n int;
begin
  for dup in
    select s.id, s.project_id, s.name,
      row_number() over (partition by s.project_id, lower(s.name) order by s.position, s.id) as rank
    from statuses s
  loop
    if dup.rank > 1 then
      n := dup.rank;
      loop
        candidate := dup.name || ' ' || n;
        exit when not exists (
          select 1 from statuses t
          where t.project_id = dup.project_id and lower(t.name) = lower(candidate) and t.id <> dup.id);
        n := n + 1;
      end loop;
      update statuses set name = candidate where id = dup.id;
    end if;
  end loop;
end $$;--> statement-breakpoint
CREATE UNIQUE INDEX "statuses_project_name" ON "statuses" USING btree ("project_id",lower("name"));--> statement-breakpoint
-- Every project keeps the board it has: one column for each status, with the same name and order.
with ordered as (
  select id as status_id, workspace_id, project_id, name,
    row_number() over (partition by project_id order by position, id) - 1 as place
  from statuses
), made as (
  insert into board_columns (workspace_id, project_id, name, position)
  select workspace_id, project_id, name, place from ordered
  returning id as new_id, project_id, position
)
update statuses s
set column_id = made.new_id
from made join ordered o on o.project_id = made.project_id and o.place = made.position
where s.id = o.status_id;--> statement-breakpoint
CREATE POLICY "workspace_only" ON "board_columns" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);