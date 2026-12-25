import { z } from 'zod';
import { WaitUntil } from '../jobs.js';
import { appToken, askGithub, readAnswer } from './api.js';
import { githubSettings } from './settings.js';

/*
 * GitHub sends a message once. If Kaj was off, it can be asked to send it again for 3 days, so every
 * hour Kaj looks at what GitHub could not deliver.
 */

const hour = 60 * 60 * 1000;
/** An hour less than GitHub allows, because asking takes a while too. */
const furthestBack = 71 * hour;
const mostPages = 100;
const mostAtOnce = 1000;
/** GitHub allows 180 such requests a minute. */
const pauseMs = 400;

const deliveries = z.array(
  z.object({
    id: z.string().regex(/^\d+$/),
    guid: z.string(),
    delivered_at: z.coerce.date(),
    status_code: z.number(),
  }),
);

type Reviver = (key: string, value: unknown, context: { source?: string }) => unknown;
const parseJson = JSON.parse as (text: string, reviver: Reviver) => unknown;

/** The numbers have 64 bits, which JavaScript would round, so they are read as text. */
const readDeliveries = (text: string) =>
  readAnswer(
    deliveries,
    parseJson(text, (key, value, { source }) => (key === 'id' && source ? source : value)),
    'list deliveries',
  );

let lookedAt: Date | undefined;
/** For tests. */
export const forgetLastLook = () => (lookedAt = undefined);

/** Messages that never arrived since the last look, one number for each. */
async function missedSince(since: Date) {
  const arrived = new Set<string>();
  const failed = new Map<string, string>();
  let cursor: string | undefined;
  for (let page = 0; page < mostPages; page += 1) {
    const response = await askGithub({
      what: 'list deliveries',
      path: `/app/hook/deliveries?per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      token: appToken(githubSettings()!),
    });
    const found = readDeliveries(await response.text());
    for (const { id, guid, delivered_at, status_code } of found) {
      if (status_code >= 200 && status_code < 300) arrived.add(guid);
      // Newest first, so the first one seen is the latest try.
      else if (delivered_at >= since && !failed.has(guid)) failed.set(guid, id);
    }
    // Only the cursor is taken from the answer, never the address.
    const next = /<[^>]*[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/.exec(
      response.headers.get('link') ?? '',
    )?.[1];
    const oldest = found.at(-1)?.delivered_at;
    if (!next || !oldest || oldest < since) break;
    cursor = decodeURIComponent(next);
  }
  return [...failed].filter(([guid]) => !arrived.has(guid)).map(([, id]) => id);
}

/** Asks GitHub to send again what it could not deliver. Returns how many. */
export async function askForMissedMessages(pause = pauseMs) {
  if (!githubSettings()) return 0;
  const started = new Date();
  // After a start, as far back as GitHub allows. Later, with some overlap for a slow look.
  const since = new Date(Math.max(+started - furthestBack, lookedAt ? +lookedAt - 2 * hour : 0));
  // Oldest first, so what happened first arrives first.
  const missed = (await missedSince(since)).reverse();
  let asked = 0;
  let problem: Error | undefined;
  for (const id of missed.slice(0, mostAtOnce)) {
    try {
      await askGithub({
        what: 'send a delivery again',
        path: `/app/hook/deliveries/${id}/attempts`,
        token: appToken(githubSettings()!),
        method: 'POST',
      });
      asked += 1;
    } catch (error) {
      problem = error as Error;
      // Told to wait: the next look will find the rest.
      if (error instanceof WaitUntil) break;
    }
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  if (problem) throw problem;
  if (missed.length <= mostAtOnce) lookedAt = started;
  return asked;
}
