import type { claudeOf } from './helpers/claude.js';

export type Claude = Awaited<ReturnType<typeof claudeOf>>;
type Role = 'admin' | 'member' | 'viewer' | 'developer' | 'manager';

/**
 * One case for every tool. As for the routes, the expected answers come from the requirements:
 * member isn't in the project, admin is a workspace admin who isn't in it either.
 */
export type ToolCase = {
  /** Input for project MED, which exists in every test workspace. "own" is an issue made for this. */
  input: (own: string) => object;
  /** Input the tool must refuse, and what the message must say. */
  bad: [object, RegExp];
  expect: Record<Role, 'ok' | 'hidden' | 'forbidden'>;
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

let made = 0;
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
  list_sprints: {
    input: () => ({ project: 'MED' }),
    bad: [{ project: 'MED', state: 'late' }, /state/],
    expect: projectMembers,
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
  archive_issues: {
    input: (own) => ({ keys: [own], archived: true }),
    bad: [{ keys: ['MED-1', 'MED-99999'], archived: true }, /MED-99999: .+doesn't exist/],
    expect: issueWriters,
  },
};
