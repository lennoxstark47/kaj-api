import { addDays } from '../calendar.js';
import type { Drafted, Ticket } from './tickets.js';

/** What a ticket without points takes when sprints are planned. It doesn't get them. */
export const usualPoints = 3;
/** Half a year of two weeks each. What doesn't fit waits in the backlog. */
export const mostSprints = 13;

type Plan = { sprintWeeks: number; startsOn: string; sprintPoints: number };

/**
 * Fills sprints in the order of the tickets. When one doesn't fit, the next sprint begins, so a ticket
 * is never planned before one that comes earlier, such as the one it was split from.
 */
export function planSprints(tickets: Pick<Ticket, 'id' | 'points'>[], plan: Plan) {
  const sprints: Drafted['sprints'] = [];
  const sprintOf = new Map<string, string>();
  let left = 0;
  for (const { id, points } of tickets) {
    const size = points ?? usualPoints;
    if (size > left) {
      // One that is larger than a whole sprint is for a person to split. The ones after it go on.
      if (size > plan.sprintPoints) continue;
      if (sprints.length === mostSprints) break;
      const n = sprints.length;
      const startsOn = addDays(plan.startsOn, n * plan.sprintWeeks * 7);
      sprints.push({
        id: `s${n + 1}`,
        name: `Sprint ${n + 1}`,
        startsOn,
        endsOn: addDays(startsOn, plan.sprintWeeks * 7 - 1),
      });
      left = plan.sprintPoints;
    }
    sprintOf.set(id, sprints.at(-1)!.id);
    left -= size;
  }
  return { sprints, sprintOf };
}
