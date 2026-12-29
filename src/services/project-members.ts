import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import type { ProjectRole } from '../contract/index.js';
import { withWorkspace, type Tx } from '../db/client.js';
import { memberships, projectMembers, projects, users } from '../db/schema.js';
import { record } from './activity.js';
import { pauseRulesOf } from './automation/pausing.js';
import type { Ctx } from './context.js';
import { conflict, notFound } from './errors.js';
import { can, requirePermission } from './permissions.js';
import { findProject } from './projects.js';

const activePerson = and(
  eq(memberships.workspaceId, projectMembers.workspaceId),
  eq(memberships.userId, projectMembers.userId),
  isNull(memberships.deactivatedAt),
);

/** Someone other than this person must be able to manage the project. The project must be locked. */
export async function requireOtherManager(
  tx: Tx,
  project: { id: string; key: string; name: string },
  leavingUserId: string,
) {
  const others = await tx
    .select({ userId: projectMembers.userId, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(memberships, activePerson)
    .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.role, 'manager')));
  const isManager = others.some((row) => row.userId === leavingUserId);
  if (isManager && others.length === 1) {
    throw conflict(
      'last_manager',
      `${project.name} needs at least one project manager. Make someone else a project manager first.`,
      { project: project.key },
    );
  }
}

/** If the lead leaves, the longest-serving manager becomes lead. */
export async function replaceLead(
  tx: Tx,
  project: { id: string; leadId: string },
  leavingUserId: string,
) {
  if (project.leadId !== leavingUserId) return;
  const [next] = await tx
    .select({ userId: projectMembers.userId })
    .from(projectMembers)
    .innerJoin(memberships, activePerson)
    .where(
      and(
        eq(projectMembers.projectId, project.id),
        eq(projectMembers.role, 'manager'),
        ne(projectMembers.userId, leavingUserId),
      ),
    )
    .orderBy(asc(projectMembers.createdAt), asc(projectMembers.id))
    .limit(1);
  if (next) {
    await tx.update(projects).set({ leadId: next.userId }).where(eq(projects.id, project.id));
  }
}

export async function listProjectMembers(ctx: Ctx, key: string) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    return tx
      .select({
        id: users.id,
        name: users.name,
        role: projectMembers.role,
        workspaceRole: memberships.role,
      })
      .from(projectMembers)
      .innerJoin(memberships, activePerson)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(eq(projectMembers.projectId, project.id))
      .orderBy(
        sql`array_position(array['manager', 'developer', 'viewer'], ${projectMembers.role})`,
        asc(sql`lower(${users.name})`),
      );
  });
}

/** Adds someone from the workspace, or changes the role they have. */
export async function setProjectMember(ctx: Ctx, key: string, userId: string, role: ProjectRole) {
  return withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key, { lock: true });
    requirePermission(ctx, 'project.members', project);
    const [person] = await tx
      .select({ id: users.id, name: users.name, workspaceRole: memberships.role })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.userId, userId), isNull(memberships.deactivatedAt)));
    if (!person) throw notFound('This person');

    const [before] = await tx
      .select({ id: projectMembers.id, role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
    if (!before) {
      await tx
        .insert(projectMembers)
        .values({ workspaceId: ctx.workspaceId, projectId: project.id, userId, role });
      await record(tx, ctx, {
        projectId: project.id,
        action: 'member.added',
        newValue: { userId, role },
      });
    } else if (before.role !== role) {
      const keepsManaging = can({ workspaceRole: 'member' }, 'project.members', {
        role,
        timeSharedFrom: null,
      });
      if (!keepsManaging) await requireOtherManager(tx, project, userId);
      await tx.update(projectMembers).set({ role }).where(eq(projectMembers.id, before.id));
      await pauseRulesOf(tx, ctx, userId);
      await record(tx, ctx, {
        projectId: project.id,
        action: 'member.role_changed',
        field: 'role',
        oldValue: { userId, role: before.role },
        newValue: { userId, role },
      });
    }
    return { ...person, role };
  });
}

export async function removeProjectMember(ctx: Ctx, key: string, userId: string) {
  await withWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key, { lock: true });
    requirePermission(ctx, 'project.members', project);
    const [before] = await tx
      .select({ id: projectMembers.id, role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
    if (!before) throw notFound('This person');
    await requireOtherManager(tx, project, userId);
    await replaceLead(tx, project, userId);
    await tx.delete(projectMembers).where(eq(projectMembers.id, before.id));
    await pauseRulesOf(tx, ctx, userId);
    await record(tx, ctx, {
      projectId: project.id,
      action: 'member.removed',
      oldValue: { userId, role: before.role },
    });
  });
}
