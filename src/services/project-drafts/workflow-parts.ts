import { asc, eq } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { statuses } from '../../db/schema.js';
import type { Ctx } from '../context.js';
import type { FoundProject } from '../projects.js';
import { saveIn } from '../workflow.js';
import type { Drafted } from './tickets.js';

/**
 * Makes the workflow of a new project from what the documents say about finishing work. Everything else
 * stays allowed: any status can lead to any other, and only the way to the last one is narrow.
 */
export async function saveWorkflowParts(
  tx: Tx,
  ctx: Ctx,
  project: FoundProject,
  parts: Drafted['workflow'],
) {
  const all = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, project.id))
    .orderBy(asc(statuses.position));
  const has = (id: Drafted['workflow'][number]['id']) => parts.some((part) => part.id === id);
  const review = all.find(({ name }) => /review/i.test(name));
  const move = (
    toStatusId: string,
    more: { fromStatusId?: string; who?: 'managers'; subtasksDone?: boolean } = {},
  ) => ({
    name: null,
    fromStatusId: more.fromStatusId ?? null,
    toStatusId,
    who: more.who ?? ('anyone' as const),
    requiredFields: [],
    subtasksDone: more.subtasksDone ?? false,
  });
  await saveIn(tx, ctx, project, {
    settingsVersion: project.settingsVersion,
    workflow: 'restricted',
    removed: [],
    moves: all.map(({ id, category }) =>
      category === 'done'
        ? move(id, {
            ...(has('review_first') && review ? { fromStatusId: review.id } : {}),
            ...(has('managers_finish') ? { who: 'managers' } : {}),
            subtasksDone: has('subtasks_first'),
          })
        : move(id),
    ),
  });
}
