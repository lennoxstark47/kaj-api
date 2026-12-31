import { tooMany } from './errors.js';

/** Counts in memory, which is enough for one server process. See the architecture document. */
export class RateLimit {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly message?: string,
  ) {}

  /** Refuses when the limit is already reached. Doesn't count. */
  check(key: string) {
    const entry = this.hits.get(key);
    if (!entry) return;
    if (entry.resetAt <= Date.now()) {
      this.hits.delete(key);
    } else if (entry.count >= this.max) {
      throw tooMany(Math.ceil((entry.resetAt - Date.now()) / 1000), this.message);
    }
  }

  add(key: string) {
    const now = Date.now();
    if (this.hits.size > 10_000) {
      for (const [k, entry] of this.hits) if (entry.resetAt <= now) this.hits.delete(k);
    }
    const entry = this.hits.get(key);
    if (entry && entry.resetAt > now) entry.count += 1;
    else this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  /** Counts first and then checks, so requests sent at the same moment can't slip past. */
  take(key: string) {
    this.check(key);
    this.add(key);
  }

  clear(key?: string) {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }
}

const minute = 60 * 1000;
const quarterHour = 15 * minute;

export const limits = {
  passwordByAccount: new RateLimit(10, quarterHour),
  passwordByAddress: new RateLimit(100, quarterHour),
  resetByAccount: new RateLimit(3, quarterHour),
  resetByAddress: new RateLimit(20, quarterHour),
  linkByAddress: new RateLimit(60, quarterHour),
  /** For each access token. */
  claudeCalls: new RateLimit(
    120,
    minute,
    'Kaj allows 120 calls a minute. Wait a minute, then go on.',
  ),
  claudeChanges: new RateLimit(
    30,
    minute,
    'Kaj allows 30 changes a minute. Wait a minute, then go on. One call can create or update up to 50 issues.',
  ),
  /** For each person, in all their workspaces. Answers that Kaj remembers don't count. */
  aiRequests: new RateLimit(
    30,
    60 * minute,
    'You have asked AI 30 times in an hour. Try again later.',
  ),
  /** Files that are read, for each person. */
  documents: new RateLimit(
    100,
    60 * minute,
    'You have chosen 100 files in an hour. Try again later.',
  ),
  /** Files added to issues, for each person. */
  attachments: new RateLimit(
    300,
    60 * minute,
    'You have added 300 files in an hour. Try again later.',
  ),
  /** Projects exported, and files of projects chosen to import, for each person. */
  projectMoves: new RateLimit(
    30,
    60 * minute,
    'You have moved projects 30 times in an hour. Try again later.',
  ),
  projectDrafts: new RateLimit(
    10,
    60 * minute,
    'You have drafted 10 projects in an hour. Try again later.',
  ),
};

export const clearLimits = () => Object.values(limits).forEach((limit) => limit.clear());
