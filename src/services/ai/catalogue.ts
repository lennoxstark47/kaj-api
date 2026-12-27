import { sql } from 'drizzle-orm';
import { database } from '../../db/client.js';
import { models } from './models.js';
import { readOffers } from './openrouter.js';

/*
 * Models disappear, and prices change. Once a day Kaj reads OpenRouter's public list of providers,
 * which costs nothing. The settings page says so if none that Kaj may use has a chosen model, or if
 * all of them ask more. It is kept in memory: after a restart it is simply read again.
 */

let list: { offers: Awaited<ReturnType<typeof readOffers>>; readAt: number } | null = null;
const day = 24 * 60 * 60 * 1000;

/** Called every hour. Does nothing while no workspace uses AI, so that no request leaves the server. */
export async function readCatalogue(now = Date.now()) {
  if (list && now - list.readAt < day) return;
  const { rows } = await database().execute<{ used: boolean }>(sql`select ai_is_used() as used`);
  if (!rows[0]!.used) return;
  list = { offers: await readOffers(), readAt: now };
}

export type ModelProblem = { model: string; problem: 'gone' | 'dearer' };

export function modelProblems(ids: string[]): ModelProblem[] {
  if (!list) return [];
  const { offers } = list;
  return ids.flatMap((model): ModelProblem[] => {
    const now = offers.get(model);
    if (!now) return [{ model, problem: 'gone' }];
    const then = models.find((one) => one.id === model)?.price;
    if (!then) return [];
    // A little more is the same, because prices are written with many digits.
    const same = now.some((offer) => offer.in <= then.in * 1.01 && offer.out <= then.out * 1.01);
    return same ? [] : [{ model, problem: 'dearer' }];
  });
}

/** For tests. */
export const forgetCatalogue = () => (list = null);
