import { describe, expect, it } from 'vitest';
import {
  can,
  projectPermissionNames,
  workspacePermissionNames,
  type ProjectPermission,
  type WorkspacePermission,
} from '../src/services/permissions.js';

// Copied by hand from "People and roles" in docs/01-product-requirements.md. When the two disagree,
// the document is right. Columns: viewer, developer, project manager.
const requirements: [row: string, permissions: ProjectPermission[], answers: string][] = [
  [
    'See issues, the board and history, and comment',
    ['project.view', 'comment.create'],
    'yes yes yes',
  ],
  ['Create, change and archive issues', ['issue.write'], 'no yes yes'],
  ['Delete files that others added', ['attachment.delete_any'], 'no no yes'],
  [
    'See pull requests, and what automation rules did',
    ['development.view', 'automation.view'],
    'no yes yes',
  ],
  ['See who could take an issue', ['suggestion.view'], 'no yes yes'],
  ['Ask AI for a draft, or to check an issue in another language', ['ai.use'], 'no yes yes'],
  ['Create, change and turn on automation rules', ['automation.manage'], 'no no yes'],
  ['Log own time', ['time.log_own'], 'no yes yes'],
  ['Create, start and complete sprints', ['sprint.manage'], 'no no yes'],
  ['Make a move a restricted workflow keeps for managers', ['issue.move_restricted'], 'no no yes'],
  ["See everyone's time", ['time.read_shared'], 'no if-shared yes'],
  ["See everyone's time, including what was logged before sharing", ['time.read_all'], 'no no yes'],
  ['See reports', ['report.view'], 'no no yes'],
  [
    "Correct other people's time, and decide timesheets",
    ['time.correct', 'timesheet.decide'],
    'no no yes',
  ],
  [
    'Change settings, statuses and members, archive the project',
    ['project.settings', 'project.members', 'project.archive'],
    'no no yes',
  ],
];

const workspaceRequirements: Record<WorkspacePermission, { member: boolean; admin: boolean }> = {
  'workspace.view': { member: true, admin: true },
  'people.view': { member: true, admin: true },
  'token.manage_own': { member: true, admin: true },
  'project.create': { member: true, admin: true },
  'people.manage': { member: false, admin: true },
  'workspace.rename': { member: false, admin: true },
  'workspace.export': { member: false, admin: true },
  'project.export': { member: false, admin: true },
  'project.import': { member: false, admin: true },
  'workspace.mcp': { member: false, admin: true },
  'workspace.integrations': { member: false, admin: true },
  'project.view_all': { member: false, admin: true },
};

const member = { workspaceRole: 'member' } as const;
const admin = { workspaceRole: 'admin' } as const;
const shared = new Date('2026-12-01');

describe('project permissions', () => {
  it('covers every permission', () => {
    expect(requirements.flatMap(([, names]) => names).sort()).toEqual(
      [...projectPermissionNames].sort(),
    );
  });

  for (const [row, names, answers] of requirements) {
    for (const name of names) {
      const [viewer, developer, manager] = answers.split(' ');
      it.each([
        ['viewer', viewer],
        ['developer', developer],
        ['manager', manager],
      ] as const)(`${row} (${name}): %s %s`, (role, answer) => {
        expect(can(member, name, { role, timeSharedFrom: null })).toBe(answer === 'yes');
        expect(can(member, name, { role, timeSharedFrom: shared })).toBe(answer !== 'no');
      });
      it(`${name}: refused outside the project, allowed for an admin`, () => {
        expect(can(member, name, { role: null, timeSharedFrom: shared })).toBe(false);
        expect(can(admin, name, { role: null, timeSharedFrom: null })).toBe(true);
      });
    }
  }
});

describe('workspace permissions', () => {
  it('covers every permission', () => {
    expect(Object.keys(workspaceRequirements).sort()).toEqual([...workspacePermissionNames].sort());
  });
  it.each(Object.entries(workspaceRequirements))('%s', (name, expected) => {
    expect(can(member, name as WorkspacePermission)).toBe(expected.member);
    expect(can(admin, name as WorkspacePermission)).toBe(expected.admin);
  });
});

describe('the default', () => {
  it('is no, even for an admin', () => {
    const project = { role: 'manager', timeSharedFrom: shared } as const;
    for (const name of ['issue.destroy', 'toString', 'constructor', '__proto__', '']) {
      expect(can(admin, name as ProjectPermission, project)).toBe(false);
    }
  });
  it('is no when the project is missing', () => {
    expect(can(admin, 'project.view', undefined as never)).toBe(false);
  });
});
