import type { claudeOf } from './helpers/claude.js';
import { asOwner, type World } from './helpers/world.js';
import { newSprint } from './route-cases.js';

export type Claude = Awaited<ReturnType<typeof claudeOf>>;
type Role = 'admin' | 'member' | 'viewer' | 'developer' | 'manager';

/**
 * One case for every tool. As for the routes, the expected answers come from the requirements:
 * member isn't in the project, admin is a workspace admin who isn't in it either.
 */
export type ToolCase = {
  /** Input for project MED, which exists in every test workspace. "own" is an issue made for this. */
  input: (own: string, world: World, role: Role) => object | Promise<object>;
  /** Something the input needs, such as an active sprint. */
  arrange?: (world: World) => Promise<unknown>;
  /** Input the tool must refuse, and what the message must say. */
  bad: [object, RegExp];
  expect: Record<Role, 'ok' | 'hidden' | 'forbidden'>;
  /** What a refusal says, when it isn't only about the role. */
  forbidden?: RegExp;
};

const everyone = {
  admin: 'ok',
  member: 'ok',
  viewer: 'ok',
  developer: 'ok',
  manager: 'ok',
} as const;
const projectMembers = { ...everyone, member: 'hidden' } as const;
const issueWriters = { ...projectMembers, viewer: 'forbidden' } as const;

const projectManagers = { ...projectMembers, viewer: 'forbidden', developer: 'forbidden' } as const;

let made = 0;
/** Gives the latest sprint this name, and takes it from any that had it. */
async function renameNewest(world: World, name: string) {
  const { body } = await world.manager.get(`${world.base}/projects/MED/sprints`).expect(200);
  const all = body as { id: string; name: string; state: string }[];
  await asOwner(`update sprints set name = id::text where project_id = $1 and name = $2`, [
    world.projectId,
    name,
  ]);
  const newest = all.filter((sprint) => sprint.state === 'planned').at(-1)!;
  await world.manager.patch(`${world.base}/sprints/${newest.id}`, { name }).expect(200);
}

export const toolCases: Record<string, ToolCase> = {
  // Nothing can be wrong with an empty input, so this checks that extra input can't pick a workspace.
  get_workspace: { input: () => ({}), bad: [{ workspace: 5 }, /^$/], expect: everyone },
  get_project: {
    input: () => ({ project: 'MED' }),
    bad: [{ project: 'NOPE' }, /"NOPE" doesn't exist.+MED \(Medicine\)/],
    expect: projectMembers,
  },
  search_issues: {
    input: () => ({ project: 'MED', query: 'task' }),
    bad: [
      { project: 'MED', status: 'Reviewing' },
      /"Reviewing" is not a status in MED\. Use one of: To do, In progress, In review, Done\./,
    ],
    expect: projectMembers,
  },
  get_issue: {
    input: (own) => ({ key: own, include_history: true }),
    bad: [{ key: 'the login bug' }, /doesn't exist/],
    expect: projectMembers,
  },
  suggest_assignee: {
    input: (own) => ({ issue: own }),
    bad: [{ project: 'MED' }, /Give the key of an issue, or a project and a title/],
    expect: issueWriters,
  },
  list_sprints: {
    input: () => ({ project: 'MED' }),
    bad: [{ project: 'MED', state: 'late' }, /state/],
    expect: projectMembers,
  },
  list_time: {
    input: () => ({ project: 'MED', group_by: 'day' }),
    bad: [{ project: 'MED', from: 'last week' }, /from: Enter a date/],
    expect: issueWriters,
  },
  get_report: {
    input: () => ({ project: 'MED' }),
    bad: [{ project: 'MED', sprint: 'Sprint X' }, /"Sprint X" is not a sprint in MED\./],
    expect: projectManagers,
    forbidden: /^Reports are for project managers of MED\. You can use `search_issues`/,
  },
  list_activity: {
    input: () => ({ project: 'MED', since: 'today' }),
    bad: [{ since: 'last tuesday' }, /today, yesterday, a date/],
    expect: projectMembers,
  },
  create_project: {
    input: () => ({ name: 'New', key: `T${(made += 1)}X` }),
    bad: [{ name: 'Again', key: 'MED' }, /MED is already used/],
    expect: everyone,
  },
  create_issues: {
    input: () => ({ project: 'MED', issues: [{ title: 'From Claude' }] }),
    bad: [
      { project: 'MED', issues: [{ title: 'Fine' }, { title: 'Bad', assignee: 'Nobody Here' }] },
      /Issue 2 \("Bad"\): "Nobody Here" is not in MED\. Use one of: Developer, Manager, Viewer\. Nothing was changed/,
    ],
    expect: issueWriters,
  },
  update_issues: {
    input: (own) => ({ keys: [own], changes: { status: 'in review' } }),
    bad: [{ keys: ['MED-1'], changes: {} }, /Send something to change/],
    expect: issueWriters,
  },
  add_comment: {
    input: (own) => ({ key: own, body: 'Done with the first half.' }),
    bad: [{ key: 'MED-1', body: '  ' }, /Write a comment/],
    expect: projectMembers,
  },
  log_time: {
    input: (own) => ({ key: own, minutes: 90 }),
    bad: [{ key: 'MED-1' }, /minutes/],
    expect: issueWriters,
  },
  // Each with an entry of their own. Someone who can't log time gets the developer's.
  update_time: {
    input: async (own, world, role) => {
      const person = role === 'manager' || role === 'admin' ? world[role] : world.developer;
      const { body } = await person
        .post(`${world.base}/issues/${own}/time`, { minutes: 60 })
        .expect(201);
      return { entry: body.entry.id, minutes: 45 };
    },
    bad: [{ entry: 'the last one', minutes: 5 }, /entry from list_time/],
    expect: { ...projectMembers, viewer: 'hidden' },
  },
  create_sprint: {
    input: () => ({ project: 'MED', name: `Plan ${(made += 1)}` }),
    bad: [
      { project: 'MED', name: 'Late', start: '2027-01-10', end: '2027-01-02' },
      /end date can't be before/,
    ],
    expect: projectManagers,
  },
  start_sprint: {
    arrange: async (world) => {
      await newSprint(world);
      await renameNewest(world, 'Ready');
    },
    input: () => ({ project: 'MED', sprint: 'Ready' }),
    bad: [{ project: 'MED', sprint: 'Sprint X' }, /"Sprint X" is not a sprint in MED\./],
    expect: projectManagers,
  },
  complete_sprint: {
    arrange: (world) => newSprint(world, true),
    input: () => ({ project: 'MED', sprint: 'current', move_unfinished_to: 'backlog' }),
    bad: [{ project: 'MED', sprint: 'current' }, /move_unfinished_to/],
    expect: projectManagers,
  },
  archive_issues: {
    input: (own) => ({ keys: [own], archived: true }),
    bad: [{ keys: ['MED-1', 'MED-99999'], archived: true }, /MED-99999: .+doesn't exist/],
    expect: issueWriters,
  },
};
