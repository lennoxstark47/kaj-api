import type { z } from 'zod';
import type { ticketCheck, ticketCheckBody } from '../../contract/index.js';
import { withWorkspace } from '../../db/client.js';
import type { Ctx } from '../context.js';
import { findProjectKey } from '../names.js';
import { requirePermission } from '../permissions.js';
import { findProject } from '../projects.js';
import { checkTicket, type Finding, type Ticket } from './patterns.js';

/** What could be clearer in an issue that is being written. Nothing is saved, and nothing is refused. */
export async function check(
  ctx: Ctx,
  key: string,
  { dismissed, ...ticket }: z.infer<typeof ticketCheckBody>,
): Promise<z.infer<typeof ticketCheck>> {
  const project = await withWorkspace(ctx, (tx) => findProject(tx, ctx, key));
  requirePermission(ctx, 'issue.write', project);
  const findings = project.ticketCheck ? checkTicket(ticket, dismissed) : null;
  return { checked: findings !== null, findings: findings ?? [] };
}

type Named = Partial<Ticket> & { title: string; parent?: string | null | undefined };

/**
 * The same for issues that are created in one go, in a few words each, in the order they were given.
 * A list that comes with its subtasks is split already.
 */
export async function checkNamed(ctx: Ctx, projectName: string, issues: Named[]) {
  const project = await withWorkspace(ctx, async (tx) =>
    findProject(tx, ctx, await findProjectKey(tx, ctx, projectName)),
  );
  requirePermission(ctx, 'issue.write', project);
  const same = (text: string) => text.trim().toLowerCase();
  const split = new Set(
    issues.flatMap(({ type, parent }) => (type === 'subtask' && parent ? [same(parent)] : [])),
  );
  return issues.map(({ type = 'task', title, description = '' }) => {
    if (!project.ticketCheck) return [];
    const done: Finding['kind'][] = split.has(same(title)) ? ['pieces'] : [];
    return (checkTicket({ type, title, description }, done) ?? []).map((finding) =>
      finding.pieces.length > 0 ? `${finding.title}: ${finding.pieces.join('; ')}` : finding.title,
    );
  });
}
