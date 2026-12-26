import { beforeEach, describe, expect, it } from 'vitest';
import { claudeOf } from './helpers/claude.js';
import { createWorld, type Person, type World } from './helpers/world.js';

/* suggest_assignee: the same answer as the web app, in words, and never an order of people. */

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const create = async (title: string, fields: object = {}) => {
  const { body } = await world.manager
    .post(`${world.base}/issues`, { project: 'MED', type: 'task', title, ...fields })
    .expect(201);
  return body as { key: string };
};
const finish = async (title: string, person: Person, fields: object = {}) => {
  const { body } = await world.manager.get(`${world.base}/projects/MED`).expect(200);
  const { id } = body.statuses.find((one: { name: string }) => one.name === 'Done');
  return create(title, { assigneeId: person.id, statusId: id, ...fields });
};

describe('suggest_assignee', () => {
  it('gives a name with reasons, for an issue or for a title', async () => {
    const done = await finish('Sort by the earliest date for refunds', world.developer, {
      points: 3,
    });
    await world.developer
      .post(`${world.base}/issues/${done.key}/time`, { minutes: 120 })
      .expect(201);
    const open = await create('Sort by the earliest date for the basket');
    const claude = await claudeOf(world.manager, world);
    const about = {
      suggested: {
        name: 'Developer',
        because: 'Finished the only issue like this one. It was done on the first try, in 2 h.',
        open_points: 0,
      },
      also_possible: [],
      little_to_go_on: true,
      finished_like_it: [
        {
          key: done.key,
          title: 'Sort by the earliest date for refunds',
          tries: 'First try',
          logged_minutes: 120,
          url: expect.stringMatching(`/MED/issues/${done.key}$`),
        },
      ],
      points: 3,
      went_wrong_before: [],
      notice: expect.any(String),
    };
    expect(await claude.ok('suggest_assignee', { issue: open.key })).toEqual({
      ...about,
      open_like_it: [],
    });
    const title = 'Sort by the earliest date for riders';
    expect(await claude.ok('suggest_assignee', { project: 'Medicine', title })).toMatchObject({
      ...about,
      open_like_it: [{ key: open.key, status: 'To do', assignee: null }],
    });
  });

  it('leaves out hours that this person may not see, also in the reason', async () => {
    const done = await finish('Sort by the earliest date for refunds', world.manager);
    await world.manager.post(`${world.base}/issues/${done.key}/time`, { minutes: 120 }).expect(201);
    const claude = await claudeOf(world.developer, world);
    const answer = await claude.ok('suggest_assignee', {
      project: 'MED',
      title: 'Sort by the earliest date for riders',
    });
    expect(answer.finished_like_it[0].logged_minutes).toBeNull();
    expect(JSON.stringify(answer)).not.toMatch(/120|2 h/);
  });

  it('takes the title of an epic, and says which there are', async () => {
    await create('Payments', { type: 'epic' });
    const claude = await claudeOf(world.developer, world);
    const input = { project: 'MED', title: 'Pay at the door' };
    await claude.ok('suggest_assignee', { ...input, epic: 'payments' });
    const wrong = await claude.use('suggest_assignee', { ...input, epic: 'Riders' });
    expect(wrong.error).toMatch(/Its epics: MED-1 \(Payments\)/);
  });
});
