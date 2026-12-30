import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { config } from '../config.js';
import {
  newPasswordRule,
  type acceptInvitationBody,
  type inviteBody,
  type updateMemberBody,
  type updateWorkspaceBody,
} from '../contract/index.js';
import { database, withWorkspace, type Tx } from '../db/client.js';
import {
  invitations,
  memberships,
  projectMembers,
  projects,
  users,
  workspaces,
} from '../db/schema.js';
import { record } from './activity.js';
import { aiIsOn } from './ai/settings.js';
import { pauseRulesOf } from './automation/pausing.js';
import { startSession, verifyPassword } from './auth.js';
import type { Ctx } from './context.js';
import { AppError, brokenUniqueRule, conflict, invalid, notFound } from './errors.js';
import { mostFileBytes } from './files/attachments.js';
import { canSendMail, sendMail } from './mail.js';
import { can, permissionsInWorkspace, requirePermission } from './permissions.js';
import { replaceLead, requireOtherManager } from './project-members.js';
import { limits } from './rate-limit.js';
import { hashPassword, hashToken, newToken } from './secrets.js';
import { revokeAllTokens } from './tokens.js';

const invitationLifetimeMs = 7 * 24 * 60 * 60 * 1000;

export async function getWorkspace(ctx: Ctx) {
  requirePermission(ctx, 'workspace.view');
  const row = await withWorkspace(ctx, async (tx) => {
    const [found] = await tx
      .select({
        slug: workspaces.slug,
        name: workspaces.name,
        timeZone: workspaces.timeZone,
        mcpEnabled: workspaces.mcpEnabled,
      })
      .from(workspaces);
    return found && { ...found, ai: await aiIsOn(tx) };
  });
  if (!row) throw notFound('This workspace');
  return {
    ...row,
    mostFileBytes: mostFileBytes(),
    role: ctx.workspaceRole,
    permissions: permissionsInWorkspace(ctx),
  };
}

/** Turning Claude off refuses every token at once. Turning it on again lets them back in. */
export async function updateWorkspace(
  ctx: Ctx,
  { mcpEnabled }: z.infer<typeof updateWorkspaceBody>,
) {
  requirePermission(ctx, 'workspace.mcp');
  await withWorkspace(ctx, async (tx) => {
    const [before] = await tx.select().from(workspaces).for('update');
    if (before!.mcpEnabled === mcpEnabled) return;
    await tx.update(workspaces).set({ mcpEnabled }).where(eq(workspaces.id, ctx.workspaceId));
    await record(tx, ctx, {
      action: 'workspace.updated',
      field: 'mcp_enabled',
      oldValue: before!.mcpEnabled,
      newValue: mcpEnabled,
    });
  });
  return getWorkspace(ctx);
}

export async function listMembers(ctx: Ctx) {
  requirePermission(ctx, 'people.view');
  const manages = can(ctx, 'people.manage');
  const rows = await withWorkspace(ctx, (tx) =>
    tx
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: memberships.role,
        deactivatedAt: memberships.deactivatedAt,
        placeholder: users.placeholder,
        placeholderEmail: memberships.placeholderEmail,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(manages ? undefined : isNull(memberships.deactivatedAt))
      .orderBy(asc(sql`lower(${users.name})`), asc(users.id)),
  );
  return rows.map(({ deactivatedAt, email, placeholderEmail, ...row }) => ({
    ...row,
    ...(manages || row.id === ctx.userId ? { email: placeholderEmail ?? email } : {}),
    active: deactivatedAt === null,
  }));
}

export async function updateMember(
  ctx: Ctx,
  userId: string,
  changes: z.infer<typeof updateMemberBody>,
) {
  requirePermission(ctx, 'people.manage');
  return withWorkspace(ctx, async (tx) => {
    // Lock every admin, in one order, so two admins can't remove each other at the same moment.
    const admins = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.role, 'admin'), isNull(memberships.deactivatedAt)))
      .orderBy(asc(memberships.id))
      .for('update');
    const [before] = await tx
      .select()
      .from(memberships)
      .where(eq(memberships.userId, userId))
      .for('update');
    if (!before) throw notFound('This person');
    if (before.placeholderEmail !== null) {
      throw conflict(
        'placeholder',
        'This person is not in Kaj yet. Invite them, then say who they are here.',
      );
    }

    const role = changes.role ?? before.role;
    const wasActive = before.deactivatedAt === null;
    const active = changes.active ?? wasActive;
    const staysAdmin = active && can({ workspaceRole: role }, 'people.manage');
    if (!staysAdmin && admins.length === 1 && admins[0]!.userId === userId) {
      throw conflict(
        'last_admin',
        'A workspace needs at least one admin. Make someone else an admin first.',
      );
    }
    if (wasActive && !active) {
      await leaveProjects(tx, userId);
      await revokeAllTokens(tx, userId);
    }

    await tx
      .update(memberships)
      .set({ role, deactivatedAt: active ? null : (before.deactivatedAt ?? new Date()) })
      .where(eq(memberships.id, before.id));
    await pauseRulesOf(tx, ctx, userId);
    if (role !== before.role) {
      await record(tx, ctx, {
        action: 'person.role_changed',
        field: 'role',
        oldValue: { userId, role: before.role },
        newValue: { userId, role },
      });
    }
    if (active !== wasActive) {
      await record(tx, ctx, {
        action: active ? 'person.reactivated' : 'person.deactivated',
        newValue: { userId },
      });
    }
    const [person] = await tx
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    return { ...person!, role, active, placeholder: false };
  });
}

/** Every project must keep a manager who can still sign in, and a lead who is still here. */
async function leaveProjects(tx: Tx, userId: string) {
  const theirs = await tx
    .select({ id: projects.id, key: projects.key, name: projects.name, leadId: projects.leadId })
    .from(projects)
    .innerJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, userId)),
    )
    .orderBy(asc(projects.id))
    .for('update', { of: projects });
  for (const project of theirs) {
    await requireOtherManager(tx, project, userId);
    await replaceLead(tx, project, userId);
  }
}

/**
 * Says who a placeholder is. Everything that was theirs in an imported project becomes this person's:
 * issues, comments, time and history. It can't be undone, so only an admin does it, for one at a time.
 */
export async function matchPlaceholder(ctx: Ctx, id: string, person: string) {
  requirePermission(ctx, 'people.manage');
  await withWorkspace(ctx, async (tx) => {
    const rows = await tx
      .select({ id: users.id, name: users.name, placeholder: users.placeholder })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(or(eq(users.id, id), eq(users.id, person)))
      .orderBy(asc(memberships.id))
      .for('update', { of: memberships });
    const placeholder = rows.find((row) => row.id === id && row.placeholder);
    if (!placeholder) throw notFound('This placeholder');
    if (!rows.some((row) => row.id === person && !row.placeholder)) {
      throw invalid({ person: 'Choose someone in this workspace' });
    }
    await tx.execute(sql`select placeholder_replace(${id}, ${person})`);
    await record(tx, ctx, {
      action: 'person.matched',
      newValue: { userId: person, name: placeholder.name },
    });
  }).catch((error: unknown) => {
    const { constraint } = ((error as { cause?: unknown }).cause ?? error) as {
      constraint?: string;
    };
    if (constraint !== 'timesheets_not_own') throw error;
    throw conflict(
      'own_timesheet',
      'They can’t be the same person: one approved or returned a timesheet of the other.',
    );
  });
}

// Invitations

const invitationColumns = {
  id: invitations.id,
  email: invitations.email,
  role: invitations.role,
  createdAt: invitations.createdAt,
  expiresAt: invitations.expiresAt,
};

type InvitationRow = {
  id: string;
  email: string;
  role: 'admin' | 'member';
  createdAt: Date;
  expiresAt: Date;
};

const showInvitation = (row: InvitationRow) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  expired: row.expiresAt <= new Date(),
});

export async function listInvitations(ctx: Ctx) {
  requirePermission(ctx, 'people.manage');
  const rows = await withWorkspace(ctx, (tx) =>
    tx
      .select(invitationColumns)
      .from(invitations)
      .where(isNull(invitations.acceptedAt))
      .orderBy(asc(invitations.createdAt)),
  );
  return rows.map(showInvitation);
}

export async function invite(ctx: Ctx, { email, role }: z.infer<typeof inviteBody>) {
  requirePermission(ctx, 'people.manage');
  const token = newToken();
  const { row, workspaceName } = await withWorkspace(ctx, async (tx) => {
    const [existing] = await tx
      .select({ deactivatedAt: memberships.deactivatedAt })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(users.email, email));
    if (existing) {
      throw existing.deactivatedAt
        ? conflict(
            'person_deactivated',
            'This person was here before. Reactivate them in the list instead.',
          )
        : conflict('already_member', 'This person is already in the workspace.');
    }
    const fresh = {
      role,
      tokenHash: hashToken(token),
      invitedBy: ctx.userId,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + invitationLifetimeMs),
    };
    const [created] = await tx
      .insert(invitations)
      .values({ workspaceId: ctx.workspaceId, email, ...fresh })
      .onConflictDoUpdate({
        target: [invitations.workspaceId, invitations.email],
        targetWhere: sql`accepted_at is null`,
        set: fresh,
      })
      .returning(invitationColumns);
    await record(tx, ctx, { action: 'invitation.created', newValue: { email, role } });
    const [workspace] = await tx.select({ name: workspaces.name }).from(workspaces);
    return { row: created!, workspaceName: workspace!.name };
  });

  // After the #, so the token never reaches a server log.
  const url = `${config().KAJ_URL}/invite#${token}`;
  let emailed = false;
  if (canSendMail()) {
    // The admin gets the link either way, so a mail problem must not lose the invitation.
    emailed = await sendMail({
      to: email,
      subject: `Join ${workspaceName} on Kaj`,
      text: `You are invited to join ${workspaceName} on Kaj.\n\nAccept the invitation: ${url}\n\nThe link works once, for seven days.`,
    }).then(
      () => true,
      () => false,
    );
  }
  return { ...showInvitation(row), url, emailed };
}

export async function withdrawInvitation(ctx: Ctx, id: string) {
  requirePermission(ctx, 'people.manage');
  await withWorkspace(ctx, async (tx) => {
    const [row] = await tx
      .delete(invitations)
      .where(and(eq(invitations.id, id), isNull(invitations.acceptedAt)))
      .returning({ email: invitations.email });
    if (!row) throw notFound('This invitation');
    await record(tx, ctx, { action: 'invitation.withdrawn', oldValue: { email: row.email } });
  });
}

type InvitationByToken = {
  invitation_id: string;
  workspace_id: string;
  workspace_slug: string;
  workspace_name: string;
  email: string;
  user_id: string | null;
};

const deadInvitation = () =>
  new AppError(
    410,
    'link_not_valid',
    'This invitation has expired or was already used. Ask for a new one.',
  );

async function findInvitation(token: string, address: string) {
  limits.linkByAddress.take(address);
  const { rows } = await database().execute<InvitationByToken>(
    sql`select * from invitation_by_token(${hashToken(token)})`,
  );
  if (!rows[0]) throw deadInvitation();
  return rows[0];
}

export async function previewInvitation(token: string, address: string) {
  const found = await findInvitation(token, address);
  return {
    workspaceName: found.workspace_name,
    email: found.email,
    hasAccount: found.user_id !== null,
  };
}

/** Joins the workspace and signs in. Someone with an account proves it is theirs first. */
export async function acceptInvitation(
  { token, name, password }: z.infer<typeof acceptInvitationBody>,
  address: string,
  requestId: string,
) {
  const found = await findInvitation(token, address);
  let passwordHash: string | undefined;
  if (found.user_id) {
    if (!(await verifyPassword(found.email, password, address))) {
      throw new AppError(401, 'wrong_credentials', 'The password is wrong. Try again.');
    }
  } else {
    if (!name) throw invalid({ name: 'Enter your name' });
    const rule = newPasswordRule.safeParse(password);
    if (!rule.success) throw invalid({ password: rule.error.issues[0]!.message });
    passwordHash = await hashPassword(password);
  }

  const where = { workspaceId: found.workspace_id, userId: found.user_id };
  try {
    const session = await withWorkspace(where, async (tx) => {
      const [claimed] = await tx
        .update(invitations)
        .set({ acceptedAt: new Date() })
        .where(
          and(
            eq(invitations.id, found.invitation_id),
            eq(invitations.tokenHash, hashToken(token)),
            isNull(invitations.acceptedAt),
            gt(invitations.expiresAt, new Date()),
          ),
        )
        .returning({ role: invitations.role });
      if (!claimed) throw deadInvitation();
      let userId = found.user_id;
      if (!userId) {
        const { rows } = await tx.execute<{ id: string }>(
          sql`select user_create(${found.email}, ${name!}, ${passwordHash!}) as id`,
        );
        userId = rows[0]!.id;
      }
      await tx
        .insert(memberships)
        .values({ workspaceId: found.workspace_id, userId, role: claimed.role });
      await record(
        tx,
        { workspaceId: found.workspace_id, userId, accessTokenId: null, requestId },
        { action: 'person.joined', newValue: { userId, role: claimed.role } },
      );
      return startSession(userId, tx);
    });
    return { session, workspace: found.workspace_slug };
  } catch (error) {
    // They joined, or created an account from another workspace's invitation, at the same moment.
    if (brokenUniqueRule(error)) {
      throw conflict('already_joined', 'You already have an account. Open the link again.');
    }
    throw error;
  }
}
