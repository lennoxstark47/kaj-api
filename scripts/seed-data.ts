import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { ProjectRole } from '../src/contract/index.js';
import { withWorkspace } from '../src/db/client.js';
import { memberships, users } from '../src/db/schema.js';
import type { Ctx } from '../src/services/context.js';
import { acceptInvitation, invite } from '../src/services/people.js';
import { setProjectMember } from '../src/services/project-members.js';
import { addCommentOnce, createIssues, updateIssues } from '../src/services/batches.js';
import { addComment } from '../src/services/comments.js';
import { createIssue } from '../src/services/issues.js';
import { createProject, getProject } from '../src/services/projects.js';
import { clearLimits } from '../src/services/rate-limit.js';
import { createSprint, startSprint } from '../src/services/sprints.js';
import { createToken } from '../src/services/tokens.js';
import { createWorkspace } from '../src/services/workspace-admin.js';

/** The invented people and projects from the Figma file. Uses the services, so rules and history apply. */
export async function seed(ownerUrl: string, password: string) {
  const email = (name: string) => `${name.split(' ')[0]!.toLowerCase()}@example.com`;
  const start = async (slug: string, name: string, adminName: string) => {
    const { workspaceId, userId } = await createWorkspace(ownerUrl, {
      slug,
      name,
      timeZone: 'Asia/Dhaka',
      admin: { email: email(adminName), name: adminName, password },
    });
    return {
      workspaceId,
      workspaceSlug: slug,
      userId,
      workspaceRole: 'admin',
      accessTokenId: null,
      requestId: randomUUID(),
    } satisfies Ctx;
  };
  const join = async (admin: Ctx, name: string): Promise<Ctx> => {
    const { url } = await invite(admin, { email: email(name), role: 'member' });
    await acceptInvitation({ token: url.split('#')[1]!, name, password }, 'seed', randomUUID());
    clearLimits();
    const [person] = await withWorkspace(admin, (tx) =>
      tx
        .select({ id: users.id })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(users.email, email(name)))
        .orderBy(asc(users.id)),
    );
    return { ...admin, userId: person!.id, workspaceRole: 'member' };
  };

  const priya = await start('shebok', 'Shebok Health', 'Priya Sen');
  const nadia = await join(priya, 'Nadia Rahman');
  const arif = await join(priya, 'Arif Hossain');
  const tom = await join(priya, 'Tom Becker');
  const farah = await join(priya, 'Farah Karim');

  const project = async (lead: Ctx, name: string, key: string, members: [Ctx, ProjectRole][]) => {
    await createProject(lead, { name, key });
    for (const [person, role] of members) await setProjectMember(lead, key, person.userId, role);
  };
  await project(nadia, 'Medicine delivery', 'MED', [
    [arif, 'developer'],
    [priya, 'developer'],
    [tom, 'developer'],
    [farah, 'viewer'],
  ]);
  await project(arif, 'Pharmacy portal', 'PHR', [
    [nadia, 'manager'],
    [priya, 'developer'],
  ]);
  await project(tom, 'Rider app', 'RID', [[nadia, 'developer']]);

  await medicineIssues({ nadia, arif, priya, tom });
  await pharmacyIssues({ nadia, arif, priya, tom });

  // A second customer, with a project that has the same key. Priya belongs to both.
  const karigor = await start('karigor', 'Karigor Studio', 'Rafi Islam');
  await join(karigor, 'Priya Sen');
  await createProject(karigor, { name: 'Medical illustrations', key: 'MED' });
}

type People = Record<'nadia' | 'arif' | 'priya' | 'tom', Ctx>;

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** A sprint that started a week ago and ends in a week. */
async function runningSprint(manager: Ctx, project: string, name: string) {
  const { id } = await createSprint(manager, project, { name });
  await startSprint(manager, id, { startsOn: day(-7), endsOn: day(7) });
  return id;
}

/** Adds issues to a project, with the status by name. Returns the key. */
async function adder(manager: Ctx, project: string) {
  const { statuses } = await getProject(manager, project);
  type Fields = Partial<Parameters<typeof createIssue>[1]>;
  return async (by: Ctx, title: string, status: string, fields: Fields = {}) => {
    const statusId = statuses.find((item) => item.name === status)!.id;
    return (await createIssue(by, { project, type: 'task', title, statusId, ...fields })).key;
  };
}

/** The issues on the Board, Backlog and Issue screens in Figma. Rider app stays empty, for the Empty board. */
async function medicineIssues({ nadia, arif, priya, tom }: People) {
  const add = await adder(nadia, 'MED');
  const sprintId = await runningSprint(nadia, 'MED', 'Sprint 6');
  const next = (await createSprint(nadia, 'MED', { name: 'Sprint 7' })).id;
  const say = async (key: string, ...lines: [Ctx, string][]) => {
    for (const [by, body] of lines) await addComment(by, key, body);
  };
  const epic = (title: string) => add(nadia, title, 'In progress', { type: 'epic' });
  const prescriptions = await epic('Prescriptions');
  const checkout = await epic('Checkout');
  const payments = await epic('Payments');
  const tracking = await epic('Tracking');
  const signIn = await epic('Sign-in');

  const reject = await add(nadia, 'Pharmacist can reject an unreadable prescription', 'Done', {
    type: 'story',
    sprintId,
    parent: prescriptions,
    priority: 'high',
    points: 3,
    assigneeId: priya.userId,
  });
  for (const title of ['Reason list', 'Tell the customer', 'Keep the photo']) {
    await add(priya, title, 'Done', { type: 'subtask', parent: reject });
  }
  await add(nadia, 'Reconcile bKash payouts daily', 'Done', {
    sprintId,
    parent: payments,
    points: 2,
    assigneeId: tom.userId,
  });
  const limit = await add(nadia, 'Limit how often a sign-in code can be requested', 'In review', {
    sprintId,
    parent: signIn,
    priority: 'high',
    points: 2,
    assigneeId: arif.userId,
  });
  await say(limit, [arif, 'Three codes in ten minutes, then a wait of an hour.']);
  await add(arif, 'Map pin lands on the wrong side of the road', 'In review', {
    type: 'bug',
    sprintId,
    parent: tracking,
    points: 1,
    assigneeId: nadia.userId,
  });

  const split = await add(nadia, 'Split one order across two pharmacies', 'In progress', {
    type: 'story',
    sprintId,
    parent: checkout,
    points: 8,
    dueOn: day(5),
    assigneeId: priya.userId,
    labels: ['orders', 'pharmacy'],
    description: [
      'When no single pharmacy has every item, the order should be filled by two pharmacies instead of being rejected.',
      '**Done when**',
      'The customer sees one order with two delivery times, pays once, and each pharmacy sees only its own items.',
    ].join('\n\n'),
  });
  const subtask = (title: string, statusName: string, assigneeId: string | null) =>
    add(priya, title, statusName, { type: 'subtask', parent: split, assigneeId });
  await subtask('Pick the second pharmacy by distance and stock', 'Done', priya.userId);
  await subtask('Show two delivery times on the order page', 'In progress', priya.userId);
  await subtask('Refund only the missing items if one pharmacy declines', 'To do', null);
  await say(
    split,
    [nadia, 'Cap it at two pharmacies for now. Three made the delivery fee confusing in testing.'],
    [priya, 'Pharmacy matching is merged. The order page still assumes one delivery time.'],
  );
  const live = await add(nadia, 'Show rider’s live location on the order page', 'In progress', {
    type: 'story',
    sprintId,
    parent: tracking,
    priority: 'high',
    points: 5,
    assigneeId: tom.userId,
  });
  for (const [index, title] of ['Send', 'Store', 'Draw', 'Stop sharing'].entries()) {
    await add(tom, title, index < 2 ? 'Done' : 'To do', { type: 'subtask', parent: live });
  }
  await say(live, [tom, 'Every 15 seconds is enough.'], [nadia, 'Agreed.'], [arif, 'Works on 3G.']);

  const photo = await add(arif, 'Prescription photo upload fails on iOS', 'To do', {
    type: 'bug',
    sprintId,
    parent: prescriptions,
    priority: 'urgent',
    points: 2,
    dueOn: day(2),
    assigneeId: arif.userId,
  });
  await say(photo, [arif, 'Only for photos over 10 MB.'], [nadia, 'Four customers so far.']);
  const delivery = await add(nadia, 'Show delivery window before checkout', 'To do', {
    type: 'story',
    sprintId,
    parent: checkout,
    priority: 'high',
    points: 3,
    assigneeId: nadia.userId,
  });
  await say(delivery, [priya, 'Two-hour windows?'], [nadia, 'Yes.']);

  await add(nadia, 'Reorder a past prescription', 'To do', {
    type: 'story',
    sprintId: next,
    parent: prescriptions,
    priority: 'high',
    points: 5,
    assigneeId: nadia.userId,
  });
  await add(nadia, 'Send delivery receipt by SMS', 'To do', {
    sprintId: next,
    parent: payments,
    points: 2,
    assigneeId: arif.userId,
  });
  await add(tom, 'Rider can mark an address as hard to find', 'To do', {
    type: 'story',
    sprintId: next,
    parent: tracking,
    points: 3,
    assigneeId: tom.userId,
  });

  await add(tom, 'প্যাকিং স্লিপে বাংলা ঠিকানা কেটে যায়', 'To do', {
    type: 'bug',
    parent: prescriptions,
    priority: 'high',
    points: 2,
    description: 'দীর্ঘ ঠিকানার **শেষ লাইন** ছাপা হয় না। Long addresses lose their last line.',
    labels: ['ঠিকানা'],
  });
  await add(nadia, 'Archive orders older than two years', 'To do', {
    parent: payments,
    priority: 'low',
    points: 3,
  });
  await add(nadia, 'Share a tracking link with a family member', 'To do', {
    type: 'story',
    parent: tracking,
    priority: 'low',
    points: 3,
  });
  await add(priya, 'Document the pharmacy onboarding checklist', 'To do', {
    parent: signIn,
    priority: 'low',
    points: 1,
    assigneeId: priya.userId,
  });
  await claudeAtWork(priya, split);
}

/** Sprint 4 of Pharmacy portal on Home: 18 of 24 points done. */
async function pharmacyIssues({ arif, nadia, priya }: People) {
  const add = await adder(arif, 'PHR');
  const sprintId = await runningSprint(arif, 'PHR', 'Sprint 4');
  const done: [string, number][] = [
    ['Show today’s orders first', 5],
    ['Print a label for each order', 8],
    ['Pharmacist can pause new orders', 5],
  ];
  for (const [title, points] of done) {
    await add(arif, title, 'Done', { type: 'story', sprintId, points, assigneeId: arif.userId });
  }
  await add(arif, 'Remember the last printer used', 'In review', {
    sprintId,
    points: 2,
    assigneeId: nadia.userId,
  });
  await add(nadia, 'Stock count goes negative after a refund', 'In progress', {
    type: 'bug',
    sprintId,
    priority: 'high',
    points: 3,
    assigneeId: priya.userId,
  });
  await add(nadia, 'Pharmacist can mark an item as out of stock', 'To do', {
    type: 'story',
    sprintId,
    points: 1,
    assigneeId: priya.userId,
  });
}

/** What the Figma screens show Claude doing for Priya. The token itself is thrown away, so it opens nothing. */
async function claudeAtWork(priya: Ctx, split: string) {
  const { id } = await createToken(priya, {
    name: 'Work laptop',
    canChange: true,
    expiresInDays: 90,
  });
  const claude = () => ({ ...priya, accessTokenId: id, requestId: randomUUID() });
  await createIssues(claude(), {
    project: 'MED',
    issues: [
      {
        title: 'Write refund policy copy',
        parent: 'Payments',
        priority: 'low',
        points: 1,
        sprint: 'Sprint 6',
      },
      { title: 'Pay with bKash at the door', type: 'story', parent: 'Payments', points: 5 },
    ],
  });
  await updateIssues(claude(), { keys: [split], changes: { priority: 'high' } });
  await addCommentOnce(claude(), {
    key: split,
    body: 'The order page now reads two delivery times. **Still to do:** the refund for missing items.',
  });
}
