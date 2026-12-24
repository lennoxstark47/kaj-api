import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { ProjectRole } from '../src/contract/index.js';
import { withWorkspace } from '../src/db/client.js';
import { memberships, users } from '../src/db/schema.js';
import type { Ctx } from '../src/services/context.js';
import { acceptInvitation, invite } from '../src/services/people.js';
import { setProjectMember } from '../src/services/project-members.js';
import { createProject } from '../src/services/projects.js';
import { clearLimits } from '../src/services/rate-limit.js';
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

  // A second customer, with a project that has the same key. Priya belongs to both.
  const karigor = await start('karigor', 'Karigor Studio', 'Rafi Islam');
  await join(karigor, 'Priya Sen');
  await createProject(karigor, { name: 'Medical illustrations', key: 'MED' });
}
