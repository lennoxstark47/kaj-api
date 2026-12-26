import type { RuleCondition } from '../../contract/index.js';

/** What can start a rule, as it is kept in a job and in the log. */
export type EventKind =
  | 'created'
  | 'status'
  | 'field'
  | 'comment'
  | 'subtasks'
  | 'pull_opened'
  | 'pull_merged'
  | 'pull_closed'
  | 'checks_failed';

/**
 * What the log keeps about a run, besides its result. Ids and field names, never titles or comments.
 * It is turned into words when someone reads it, so a renamed status shows its new name.
 */
export type RunDetails = {
  start: {
    kind: EventKind;
    field?: string;
    /** The pull request's number on GitHub. */
    pull?: number;
    /** The rule that made the change, when one rule started another. */
    rule?: string;
  };
} & (
  | {
      /** Each thing it changed, in order. */
      changed: Changed[];
    }
  | { why: 'condition'; condition: RuleCondition }
  | { why: 'pull_open'; pull: number }
  | {
      why:
        | 'already'
        | 'archived'
        | 'pull_not_open'
        | 'pull_not_merged'
        | 'pull_not_linked'
        | 'checks_not_failed'
        | 'subtasks_open'
        | 'person'
        | 'steps'
        | 'again';
    }
  /** What the service answered. Our own sentence, which names statuses and keys but no titles. */
  | { why: 'refused'; code: string; message: string }
);

export type Changed =
  | { kind: 'status'; statusId: string }
  | { kind: 'assign'; to: string | null }
  | { kind: 'priority'; priority: string }
  | { kind: 'add_label' | 'remove_label'; labelId: string }
  | { kind: 'sprint'; to: 'active' | 'backlog' }
  | { kind: 'comment' };
