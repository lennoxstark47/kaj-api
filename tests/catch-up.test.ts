import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { catchUp } from '../src/contract/index.js';
import { questionsIn, unanswered, type Said } from '../src/services/catch-up/comments.js';
import { pullWaitsFor, saysBlocked } from '../src/services/catch-up/known.js';
import {
  fakeGithub,
  newCommit,
  runJobs,
  useRepository,
  type FakeGithub,
  type FakePull,
  type Repository,
} from './helpers/github.js';
import { asOwner, createWorld, newAccessToken, type Person, type World } from './helpers/world.js';

/* "Catch me up", the part made of code. */

type CatchUp = z.infer<typeof catchUp>;
let world: World;
beforeAll(async () => {
  world = await createWorld();
});

const newIssue = async (fields: object = {}) => {
  const { body } = await world.developer
    .post(`${world.base}/issues`, {
      project: 'MED',
      type: 'task',
      title: 'Split one order',
      assigneeId: world.developer.id,
      ...fields,
    })
    .expect(201);
  return (body as { key: string }).key;
};
const read = async (key: string, person: Person = world.developer) => {
  const { body } = await person.post(`${world.base}/issues/${key}/catch-up`).expect(200);
  return body as CatchUp;
};
const waits = async (key: string, person?: Person) =>
  (await read(key, person)).waitingFor.map(({ kind, text }) => [kind, text]);
const say = async (key: string, body: string, person: Person = world.developer) => {
  const answer = await person.post(`${world.base}/issues/${key}/comments`, { body }).expect(201);
  return (answer.body as { id: string }).id;
};
const change = async (key: string, fields: object) => {
  const path = `${world.base}/issues/${key}`;
  const { body } = await world.developer.get(path).expect(200);
  const { version } = body as { version: number };
  await world.developer.patch(path, { version, ...fields }).expect(200);
};
const statusCalled = async (name: string) =>
  (
    await asOwner<{ id: string }>('select id from statuses where project_id = $1 and name = $2', [
      world.projectId,
      name,
    ])
  )[0]!.id;

describe('an issue waits for', () => {
  it('nothing, when someone has it and nothing is missing', async () => {
    expect(await read(await newIssue())).toMatchObject({ finishedAt: null, waitingFor: [] });
  });

  it('someone to take it, and says since when', async () => {
    const key = await newIssue();
    await change(key, { assigneeId: null });
    const [waiting] = (await read(key)).waitingFor;
    expect(waiting).toMatchObject({
      kind: 'assignee',
      text: 'Someone to take it. Nobody has it now.',
      sources: [{ kind: 'change', by: { name: 'Developer' }, throughClaude: false }],
    });
    // It never had one, so the source is its creation.
    const untouched = await newIssue({ assigneeId: null });
    expect((await read(untouched)).waitingFor[0]!.sources).toHaveLength(1);
    expect(await waits(await newIssue({ type: 'epic', assigneeId: null }))).toEqual([]);
  });

  it('subtasks that aren’t finished, and the issues of an epic', async () => {
    const key = await newIssue({ type: 'story' });
    const first = await newIssue({ type: 'subtask', parent: key, title: 'Pick the pharmacy' });
    const second = await newIssue({ type: 'subtask', parent: key, title: 'Show two times' });
    await change(first, { statusId: await statusCalled('Done') });
    const [waiting] = (await read(key)).waitingFor;
    expect(waiting).toEqual({
      kind: 'subtask',
      text: '1 of 2 subtasks to be finished.',
      sources: [
        {
          kind: 'issue',
          key: second,
          title: 'Show two times',
          status: expect.objectContaining({ name: 'To do' }),
        },
      ],
    });
    await change(second, { statusId: await statusCalled('Done') });
    expect(await waits(key)).toEqual([]);

    const epic = await newIssue({ type: 'epic' });
    await newIssue({ parent: epic });
    expect(await waits(epic)).toEqual([['subtask', '1 of 1 issue to be finished.']]);
  });

  it('whatever holds it up, when its status says so', async () => {
    const key = await newIssue();
    const review = await statusCalled('In review');
    await change(key, { statusId: review });
    expect(await waits(key)).toEqual([]);
    await asOwner(`update statuses set name = 'Blocked' where id = $1`, [review]);
    const [waiting] = (await read(key)).waitingFor;
    await asOwner(`update statuses set name = 'In review' where id = $1`, [review]);
    expect(waiting).toMatchObject({
      kind: 'status',
      text: 'Whatever holds it up. Its status is “Blocked”.',
      sources: [{ kind: 'change', by: { name: 'Developer' } }],
    });
    for (const name of ['On hold', 'on-hold', 'Waiting for client', 'QA blocked', 'আটকে আছে']) {
      expect(saysBlocked(name), name).toBe(true);
    }
    for (const name of ['Unblocked', 'In progress', 'Review']) {
      expect(saysBlocked(name), name).toBe(false);
    }
  });

  it('an answer, until somebody else writes', async () => {
    const key = await newIssue();
    const asked = await say(
      key,
      'I looked at it.\n\n- Who pays the second fee? The order page is done.',
    );
    await say(key, 'It is for the whole team.');
    const [waiting] = (await read(key)).waitingFor;
    expect(waiting).toMatchObject({
      kind: 'answer',
      text: 'An answer to “Who pays the second fee?”',
      sources: [{ kind: 'comment', id: asked, by: { name: 'Developer' } }],
    });
    // A deleted comment asks and answers nothing.
    const reply = await say(key, 'The customer.', world.manager);
    expect(await waits(key)).toEqual([]);
    await world.manager.delete(`${world.base}/comments/${reply}`).expect(204);
    expect(await waits(key)).toHaveLength(1);
    await world.developer.delete(`${world.base}/comments/${asked}`).expect(204);
    expect(await waits(key)).toEqual([]);
  });

  it('an answer that a person gives to their own Claude', async () => {
    const key = await newIssue();
    const id = await say(key, 'Should both pharmacies get a message?');
    const { id: token } = await newAccessToken(world.developer, world);
    await asOwner('update comments set access_token_id = $1 where id = $2', [token, id]);
    expect((await read(key)).waitingFor[0]!.sources[0]).toMatchObject({ throughClaude: true });
    await say(key, 'Yes, both.');
    expect(await waits(key)).toEqual([]);
  });

  it('nothing any more, once it is finished', async () => {
    const key = await newIssue({ assigneeId: null });
    await say(key, 'Is this right?');
    await change(key, { statusId: await statusCalled('Done') });
    const { finishedAt, waitingFor } = await read(key);
    expect(finishedAt).toEqual(expect.any(String));
    expect(waitingFor).toEqual([]);
  });
});

describe('questions', () => {
  it('are found in any script, and not in code, quotes or addresses', () => {
    expect(questionsIn('Which **one** first? See [the page](https://a.example/?a=1).')).toEqual([
      'Which one first?',
    ]);
    expect(questionsIn('ফি কে দেবে? আমি জানি না।')).toEqual(['ফি কে দেবে?']);
    expect(questionsIn('من يدفع؟')).toEqual(['من يدفع؟']);
    expect(questionsIn('Does `a?b` work?')).toEqual(['Does a?b work?']);
    expect(questionsIn('> Who pays?\n\nThe customer.')).toEqual([]);
    expect(questionsIn('```\nreally?\n```\nIt works. https://a.example/?b')).toEqual([]);
    expect(questionsIn('??')).toEqual([]);
    expect(questionsIn(`${'long '.repeat(100)}?`)[0]).toHaveLength(200);
  });

  it('count only after the last comment by someone else, and say how many there are', () => {
    const comment = (id: string, person: string, body: string): Said => ({
      id,
      at: new Date(),
      by: { id: person, name: person },
      throughClaude: false,
      body,
    });
    const newestFirst = [
      comment('4', 'a', 'And when? And how?'),
      comment('3', 'a', 'No question here.'),
      comment('2', 'b', 'Who pays?'),
      comment('1', 'a', 'Why?'),
    ];
    expect(unanswered(newestFirst).map((one) => [one.comment.id, one.questions])).toEqual([
      ['4', ['And when?', 'And how?']],
    ]);
    expect(unanswered([])).toEqual([]);
  });
});

describe('the latest changes', () => {
  it('come from history, without comments, order, hours or the text of a description', async () => {
    const key = await newIssue();
    await change(key, { priority: 'high' });
    await change(key, { description: 'A long new description' });
    await change(key, { points: 3 });
    await say(key, 'Done with the first part.');
    await world.developer
      .post(`${world.base}/issues/${key}/time`, { minutes: 30, workedOn: '2026-12-01' })
      .expect(201);
    const { changes } = await read(key);
    expect(changes.map(({ field }) => field)).toEqual(['points', 'description', 'priority']);
    expect(changes[1]).toMatchObject({ oldValue: null, newValue: null });
    expect(changes[2]).toMatchObject({ oldValue: 'medium', newValue: 'high' });
  });
});

describe('pull requests', () => {
  let github: FakeGithub;
  let installation: number;
  let repository: Repository;
  beforeAll(async () => {
    github = await fakeGithub();
    ({ installation, repository } = await useRepository(github, world));
    await runJobs(world);
  });
  afterAll(() => github.stop());
  const announce = async (pull: FakePull) => {
    await github.announcePull(installation, repository, pull);
    await runJobs(world);
  };

  it('are waited for by those who may see them, and a viewer gets nothing about them', async () => {
    const key = await newIssue();
    const commit = newCommit();
    const pull = github.open(repository, {
      title: `${key} A secret title`,
      reviewers: ['nadia'],
      commits: [commit],
    });
    github.runs.set(commit.sha, [{ status: 'in_progress', conclusion: null }]);
    await announce(pull);

    const short = `${repository.full_name.split('/')[1]} #${pull.number}`;
    const mine = await read(key);
    expect(mine.waitingFor).toEqual([
      {
        kind: 'review',
        text: `A review of ${short}. Its checks are still running.`,
        sources: [
          {
            kind: 'pull',
            repository: repository.full_name,
            number: pull.number,
            url: github.addressOf(repository, pull),
            updatedAt: expect.any(String),
          },
        ],
      },
    ]);
    expect(mine.changes[0]).toMatchObject({ action: 'development.linked', throughGithub: true });

    const theirs = await read(key, world.viewer);
    expect(theirs.waitingFor).toEqual([]);
    expect(theirs.changes.map(({ action }) => action)).toEqual(['issue.created']);
    expect(JSON.stringify(theirs)).not.toMatch(/secret|pull|#\d/i);

    github.change(pull, { state: 'closed', merged: true });
    await announce(pull);
    expect(await waits(key)).toEqual([]);
  });

  it.each([
    ['open', 'waiting', 'passed', 'A review of web-shop #7.'],
    ['open', 'waiting', 'failed', 'A review of web-shop #7. Its checks failed.'],
    ['open', 'changes', 'passed', 'Changes to web-shop #7, which a reviewer asked for.'],
    ['open', 'approved', 'passed', 'web-shop #7 to be merged. It is approved.'],
    ['open', 'approved', 'running', 'The checks of web-shop #7, which are still running.'],
    ['open', 'none', 'failed', 'A fix for web-shop #7. Its checks failed.'],
    ['open', 'none', 'passed', undefined],
    ['draft', 'waiting', 'none', undefined],
    ['draft', 'none', 'failed', 'A fix for web-shop #7. Its checks failed.'],
    ['merged', 'approved', 'failed', undefined],
    ['closed', 'waiting', 'running', undefined],
  ] as const)('%s, review %s, checks %s: %s', (state, review, checks, text) => {
    const pull = { repository: 'shebok/web-shop', number: 7, state, review, checks };
    expect(pullWaitsFor({ ...pull, updating: true })?.text).toBe(text);
    // Nobody knows how it is now.
    expect(pullWaitsFor({ ...pull, updating: false })).toBeNull();
  });
});
