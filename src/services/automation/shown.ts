import type { Ctx } from '../context.js';
import { can, type ProjectAccess } from '../permissions.js';

/**
 * The rule that made a change. A viewer sees that a rule did it, because the person it acts for
 * didn't, but not which one.
 */
export function showRule(
  ctx: Ctx,
  project: ProjectAccess,
  rule: { id: string; name: string } | null,
) {
  if (!rule) return null;
  return can(ctx, 'automation.view', project) ? rule : { id: null, name: null };
}
