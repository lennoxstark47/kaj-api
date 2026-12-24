import { sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';

/* Calendar days as text, such as 2026-12-24. Time is logged for a day, not a moment. */

/** Today in the workspace's time zone. */
export async function todayIn(tx: Tx) {
  const { rows } = await tx.execute<{ today: string }>(
    sql`select ((clock_timestamp() at time zone time_zone)::date)::text as today from workspaces`,
  );
  return rows[0]!.today;
}

const dayMs = 24 * 60 * 60 * 1000;
export const addDays = (day: string, days: number) =>
  new Date(Date.parse(day) + days * dayMs).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / dayMs);

/** The Monday of the week a day is in. */
export const mondayOf = (day: string) => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));

const written = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});
/** Such as "14 December". */
export const sayDay = (day: string) => written.format(new Date(day));
