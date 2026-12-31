import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { ruleRunsQuery } from '../../contract/index.js';
import { withWorkspace, type Tx } from '../../db/client.js';
import { automationRules, automationRuns, issues } from '../../db/schema.js';
import { database } from '../../db/client.js';
import type { Ctx } from '../context.js';
import type { Changed, RunDetails } from './details.js';
import { describeRule, findRule, readChoices } from './rules.js';

/* What a rule did, in words. The log holds ids, so everything here shows its name of today. */

type Choices = Awaited<ReturnType<typeof readChoices>>;
type Names = { choices: Choices; rules: Map<string, string>; issueKey: string };

const fields: Record<string, string> = {
  assignee: 'Assignee',
  priority: 'Priority',
  points: 'Story points',
  estimate: 'Time estimate',
  due: 'Due date',
  labels: 'Labels',
  sprint: 'Sprint',
  epic: 'Epic',
  type: 'Type',
};
const typeNames: Record<string, string> = {
  epic: 'an epic',
  story: 'a story',
  task: 'a task',
  bug: 'a bug',
  subtask: 'a subtask',
};
const categoryNames: Record<string, string> = {
  todo: 'To do',
  active: 'In progress',
  done: 'Done',
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function startedBy({ start }: RunDetails, rules: Map<string, string>) {
  if (start.rule) return `Rule “${rules.get(start.rule) ?? 'removed'}”`;
  const pull = `Pull request ${start.pull ?? ''}`.trim();
  switch (start.kind) {
    case 'created':
      return 'Issue created';
    case 'status':
      return 'Status changed';
    case 'field':
      return `${fields[start.field ?? ''] ?? 'Field'} changed`;
    case 'comment':
      return 'Comment added';
    case 'subtasks':
      return 'All subtasks finished';
    case 'pull_opened':
      return `${pull} opened`;
    case 'pull_merged':
      return `${pull} merged`;
    case 'pull_closed':
      return `${pull} closed`;
    case 'checks_failed':
      return `Checks failed on pull request ${start.pull ?? ''}`.trim();
  }
}

const statusName = ({ statuses }: Choices, id: string) =>
  statuses.find((status) => status.id === id)?.name ?? 'a removed status';
const labelName = ({ labels }: Choices, id: string) =>
  `“${labels.find((label) => label.id === id)?.name ?? 'removed'}”`;
const personName = ({ people }: Choices, id: string) =>
  people.find((person) => person.id === id)?.name ?? 'someone who left';

function changedWords(changed: Changed, choices: Choices) {
  switch (changed.kind) {
    case 'status':
      return `moved to ${statusName(choices, changed.statusId)}`;
    case 'assign':
      return changed.to ? `assigned ${personName(choices, changed.to)}` : 'unassigned';
    case 'priority':
      return `set priority to ${capital(changed.priority)}`;
    case 'add_label':
      return `added label ${labelName(choices, changed.labelId)}`;
    case 'remove_label':
      return `removed label ${labelName(choices, changed.labelId)}`;
    case 'sprint':
      return changed.to === 'active' ? 'moved to the active sprint' : 'moved to the backlog';
    case 'comment':
      return 'added a comment';
  }
}

/** Why it didn't apply: how the issue was, not what the rule wanted. */
function conditionWords(details: Extract<RunDetails, { why: 'condition' }>, choices: Choices) {
  const { field, is, value } = details.condition;
  const not = is === 'is' ? "isn't" : 'is';
  switch (field) {
    case 'type':
      return `It ${not} ${typeNames[value]}`;
    case 'status':
      return `Its status ${not} ${statusName(choices, value)}`;
    case 'category':
      return `Its kind of status ${not} ${categoryNames[value]}`;
    case 'priority':
      return `Its priority ${not} ${capital(value)}`;
    case 'assignee':
      if (value === null) return 'It has an assignee';
      return `Its assignee ${not} ${personName(choices, value)}`;
    case 'label':
      if (value === null) return 'It has labels';
      return `It ${is === 'is' ? "doesn't have" : 'has'} label ${labelName(choices, value)}`;
    case 'epic': {
      if (value === null) return 'It is in an epic';
      const epic = choices.epics.find((one) => one.id === value);
      return `Its epic ${not} ${epic?.key ?? 'the one it names'}`;
    }
    case 'sprint':
      return `It ${not} in the active sprint`;
  }
}

export function detailWords(details: RunDetails, { choices }: Pick<Names, 'choices'>) {
  if ('changed' in details) {
    const words = details.changed.map((one) => changedWords(one, choices));
    const [last] = words.slice(-1);
    return capital(
      words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${last}` : (last ?? ''),
    );
  }
  switch (details.why) {
    case 'condition':
      return conditionWords(details, choices);
    case 'pull_open':
      return `Pull request ${details.pull} is still open`;
    case 'refused':
      return details.message.replace(/\.$/, '');
    case 'already':
      return 'Everything was already as asked';
    case 'archived':
      return 'It is archived';
    case 'pull_not_open':
      return 'The pull request is no longer open';
    case 'pull_not_merged':
      return 'No pull request was merged';
    case 'pull_not_linked':
      return 'The pull request is no longer linked to it';
    case 'checks_not_failed':
      return 'The checks no longer fail';
    case 'subtasks_open':
      return 'A subtask is unfinished again';
    case 'person':
      return 'The person it acts for can no longer manage rules here';
    case 'steps':
      return '5 rules had started each other, which is the limit';
    case 'again':
      return 'It had already changed this issue in the same chain of rules';
  }
}

async function ruleNames(tx: Tx, all: RunDetails[]) {
  const ids = [...new Set(all.flatMap(({ start }) => start.rule ?? []))];
  const rows =
    ids.length > 0
      ? await tx
          .select({ id: automationRules.id, name: automationRules.name })
          .from(automationRules)
          .where(inArray(automationRules.id, ids))
      : [];
  return new Map(rows.map((row) => [row.id, row.name]));
}

export async function listRuns(
  ctx: Ctx,
  id: string,
  { limit, after }: z.output<typeof ruleRunsQuery>,
) {
  return withWorkspace(ctx, async (tx) => {
    const { project, rule } = await findRule(tx, ctx, id);
    const rows = await tx
      .select({ run: automationRuns, number: issues.number })
      .from(automationRuns)
      .innerJoin(issues, eq(issues.id, automationRuns.issueId))
      .where(
        and(
          eq(automationRuns.ruleId, id),
          after
            ? sql`(${automationRuns.createdAt}, ${automationRuns.id}) <
                (select x.created_at, x.id from automation_runs x where x.id = ${after})`
            : undefined,
        ),
      )
      .orderBy(desc(automationRuns.createdAt), desc(automationRuns.id))
      .limit(limit + 1);
    const shown = rows.slice(0, limit);
    const choices = await readChoices(tx, project);
    const names = await ruleNames(
      tx,
      shown.map(({ run }) => run.details),
    );
    return {
      rule: await describeRule(tx, rule),
      choices,
      runs: shown.map(({ run, number }) => ({
        id: run.id,
        at: run.createdAt.toISOString(),
        issue: { key: `${project.key}-${number}` },
        startedBy: startedBy(run.details, names),
        result: run.result,
        details: detailWords(run.details, { choices }),
      })),
      next: rows.length > limit ? shown.at(-1)!.run.id : null,
    };
  });
}

/** What rules did in every workspace, once it is 90 days old. */
export async function forgetOldRuns() {
  const { rows } = await database().execute<{ removed: number }>(
    sql`select automation_forget_runs() as removed`,
  );
  return rows[0]!.removed;
}
