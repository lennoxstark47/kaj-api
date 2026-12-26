import { beforeAll, describe, expect, it } from 'vitest';
import { branchName } from '../src/services/branch-name.js';
import { findKeys } from '../src/services/github/keys.js';
import { claudeOf } from './helpers/claude.js';
import { createWorld, type World } from './helpers/world.js';

/* One rule for the name of a branch, wherever it is shown. */

describe('the name of a branch', () => {
  it.each([
    ['Split one order across two pharmacies', 'med-42-split-one-order-across-two-pharmacies'],
    ['Show the rider’s “live” location!', 'med-42-show-the-riders-live-location'],
    ['Ouvrir le café à Noël', 'med-42-ouvrir-le-cafe-a-noel'],
    ['একটি অর্ডার ভাগ করুন', 'med-42'],
    ['', 'med-42'],
    ['--force; rm -rf ~', 'med-42-force-rm-rf'],
    ['3 codes an hour', 'med-42-3-codes-an-hour'],
    // Never a second key, which would link the pull request to another issue too.
    ['Follow up MED 7 and PHR-12', 'med-42-follow-up-med7-and-phr12'],
    ['Phase 11: who could take it', 'med-42-phase11-who-could-take-it'],
  ])('for "%s" is %s', (title, name) => {
    expect(branchName('MED-42', title)).toBe(name);
    expect(findKeys([name], ['MED', 'PHR', 'PHASE'])).toEqual([{ project: 'MED', number: 42 }]);
  });

  it('stops at a whole word', () => {
    const name = branchName('MED-42', 'Remind people '.repeat(20));
    expect(name).toBe('med-42-remind-people-remind-people-remind-people-remind');
    expect(branchName('MED-42', 'x'.repeat(300))).toBe('med-42');
  });
});

describe('the same name', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  it.each([
    ['in English', 'Split one order across two pharmacies'],
    ['in Bangla', 'একটি অর্ডার ভাগ করুন'],
    [
      'that is long',
      'Remind people to refill their prescriptions before they run out of them at home',
    ],
  ])('is given everywhere, for a title %s', async (_kind, title) => {
    const { body } = await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'task', title })
      .expect(201);
    const wanted = branchName(body.key, title);
    const get = async (path: string) =>
      (await world.developer.get(`${world.base}${path}`).expect(200)).body;
    const own = (rows: { key: string; branch: string }[]) =>
      rows.find((row) => row.key === body.key)!.branch;
    expect(body.branch).toBe(wanted);
    expect((await get(`/issues/${body.key}`)).branch).toBe(wanted);
    expect(own((await get('/issues?project=MED')).issues)).toBe(wanted);
    expect(own((await get('/projects/MED/backlog')).backlog.rows)).toBe(wanted);
    expect(own((await get('/projects/MED/board')).columns[0].issues)).toBe(wanted);
    const claude = await claudeOf(world.developer, world);
    expect((await claude.ok('get_issue', { key: body.key })).branch).toBe(wanted);
    const made = await claude.ok('create_issues', { project: 'MED', issues: [{ title }] });
    expect(made.issues[0].branch).toBe(branchName(made.issues[0].key, title));
  });

  it('follows the title when that changes', async () => {
    const { body } = await world.developer
      .post(`${world.base}/issues`, { project: 'MED', type: 'task', title: 'Before' })
      .expect(201);
    const changed = await world.developer
      .patch(`${world.base}/issues/${body.key}`, { title: 'After', version: body.version })
      .expect(200);
    expect(changed.body.branch).toBe(`${body.key.toLowerCase()}-after`);
  });
});
