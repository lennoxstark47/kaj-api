import { and, eq, isNull } from 'drizzle-orm';
import { withWorkspace, type Tx } from '../db/client.js';
import { automationRules, comments, issues, projects, users } from '../db/schema.js';
import { record } from './activity.js';
import { showRule } from './automation/shown.js';
import type { Ctx } from './context.js';
import { AppError, conflict, notFound } from './errors.js';
import { findIssue, showComment } from './issue-views.js';
import { requirePermission } from './permissions.js';
import { findProject } from './projects.js';

/*
 * History says that a comment was added, edited or deleted, but never holds its words. Otherwise a
 * deleted comment could still be read there.
 */

const me = async (tx: Tx, ctx: Ctx) => {
  const [person] = await tx
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, ctx.userId));
  return person!;
};

export const addComment = (ctx: Ctx, key: string, body: string) =>
  withWorkspace(ctx, (tx) => commentIn(tx, ctx, key, body));

export async function commentIn(tx: Tx, ctx: Ctx, key: string, body: string) {
  const { project, issue } = await findIssue(tx, ctx, key);
  requirePermission(ctx, 'comment.create', project);
  if (issue.archivedAt || project.archivedAt) {
    throw conflict('issue_archived', 'This is archived. Restore it before commenting.');
  }
  const [comment] = await tx
    .insert(comments)
    .values({
      workspaceId: ctx.workspaceId,
      issueId: issue.id,
      authorId: ctx.userId,
      accessTokenId: ctx.accessTokenId,
      automationRuleId: ctx.automation?.ruleId ?? null,
      body,
    })
    .returning();
  await record(tx, ctx, {
    projectId: project.id,
    issueId: issue.id,
    action: 'comment.added',
    newValue: { commentId: comment!.id },
  });
  return showComment(ctx, comment!, await me(tx, ctx));
}

async function findOwnComment(tx: Tx, ctx: Ctx, id: string) {
  const [found] = await tx
    .select({
      comment: comments,
      projectKey: projects.key,
      projectId: projects.id,
      rule: { id: automationRules.id, name: automationRules.name },
    })
    .from(comments)
    .leftJoin(automationRules, eq(automationRules.id, comments.automationRuleId))
    .innerJoin(issues, eq(issues.id, comments.issueId))
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(and(eq(comments.id, id), isNull(comments.deletedAt)))
    .for('update', { of: comments });
  if (!found) throw notFound('This comment');
  const project = await findProject(tx, ctx, found.projectKey, { what: 'This comment' });
  requirePermission(ctx, 'comment.create', project);
  if (found.comment.authorId !== ctx.userId) {
    throw new AppError(403, 'forbidden', 'You can only change your own comments.');
  }
  return { ...found, rule: showRule(ctx, project, found.rule) };
}

export async function editComment(ctx: Ctx, id: string, body: string) {
  return withWorkspace(ctx, async (tx) => {
    const { comment, projectId, rule } = await findOwnComment(tx, ctx, id);
    if (body === comment.body) return showComment(ctx, comment, await me(tx, ctx), rule);
    const [edited] = await tx
      .update(comments)
      .set({ body, editedAt: new Date() })
      .where(eq(comments.id, id))
      .returning();
    await record(tx, ctx, {
      projectId,
      issueId: comment.issueId,
      action: 'comment.edited',
      newValue: { commentId: id },
    });
    return showComment(ctx, edited!, await me(tx, ctx), rule);
  });
}

export async function deleteComment(ctx: Ctx, id: string) {
  await withWorkspace(ctx, async (tx) => {
    const { comment, projectId } = await findOwnComment(tx, ctx, id);
    await tx.update(comments).set({ deletedAt: new Date() }).where(eq(comments.id, id));
    await record(tx, ctx, {
      projectId,
      issueId: comment.issueId,
      action: 'comment.deleted',
      oldValue: { commentId: id },
    });
  });
}
