import { sql, type SQL } from 'drizzle-orm';
import { database, withWorkspace, type Tx } from '../db/client.js';

/*
 * The points in an active sprint, one row for each day. A change writes today's row, and a task adds
 * rows for days when nothing changed. Days follow the workspace's time zone.
 */

// Not now(), which is when the transaction began: it may have waited for another past midnight.
const today = sql`(clock_timestamp() at time zone w.time_zone)::date`;

/** Adds the days since the last row, with the same points. Any change would have written a row. */
const fillDays = (tx: Tx, only: SQL = sql`true`) =>
  tx.execute(sql`
    insert into sprint_days (workspace_id, sprint_id, day, points_total, points_done)
    select s.workspace_id, s.id, d::date, last.points_total, last.points_done
    from sprints s
    join workspaces w on w.id = s.workspace_id
    cross join lateral (
      select x.day, x.points_total, x.points_done from sprint_days x
      where x.sprint_id = s.id order by x.day desc limit 1) last
    cross join lateral generate_series(last.day + 1, ${today}, interval '1 day') d
    where s.state = 'active' and ${only}
    on conflict (sprint_id, day) do nothing`);

/** Points count for stories, tasks and bugs. The project must be locked. */
export async function saveToday(tx: Tx, projectId: string) {
  await fillDays(tx, sql`s.project_id = ${projectId}`);
  await tx.execute(sql`
    insert into sprint_days (workspace_id, sprint_id, day, points_total, points_done)
    select s.workspace_id, s.id, ${today}, coalesce(sum(i.points), 0),
      coalesce(sum(i.points) filter (where st.category = 'done'), 0)
    from sprints s
    join workspaces w on w.id = s.workspace_id
    left join issues i on i.sprint_id = s.id and i.archived_at is null
    left join statuses st on st.id = i.status_id
    where s.state = 'active' and s.project_id = ${projectId}
    group by s.id, w.id
    on conflict (sprint_id, day)
      do update set points_total = excluded.points_total, points_done = excluded.points_done`);
}

/** Every workspace, one at a time. Running it twice, or in two processes at once, does no harm. */
export async function fillAllDays() {
  const { rows } = await database().execute<{ workspace_id: string }>(
    sql`select workspace_id from workspaces_with_active_sprints()`,
  );
  for (const { workspace_id } of rows) {
    await withWorkspace({ workspaceId: workspace_id, userId: null }, (tx) => fillDays(tx));
  }
}

/** Hourly, because midnight comes at a different hour in each time zone. Returns how to stop it. */
export function keepDaysFilled(onError: (error: unknown) => void) {
  const run = () => void fillAllDays().catch(onError);
  run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
