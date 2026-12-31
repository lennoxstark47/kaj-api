import { z } from 'zod';

/** What the API accepts and returns. The web app's types are generated from these. */

export const workspaceRole = z.enum(['admin', 'member']);
export const projectRole = z.enum(['viewer', 'developer', 'manager']);
export const theme = z.enum(['system', 'light', 'dark']);

export const issueType = z.enum(['epic', 'story', 'task', 'bug', 'subtask']);
export const priority = z.enum(['urgent', 'high', 'medium', 'low']);
export const statusCategory = z.enum(['todo', 'active', 'done']);

const id = z.uuid();
const when = z.iso.datetime();
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Enter an email address, such as priya@example.com'));
const personName = z.string().trim().min(1, 'Enter a name').max(100, 'Use 100 characters or fewer');
const projectName = z
  .string()
  .trim()
  .min(1, 'Enter a project name')
  .max(80, 'Use 80 characters or fewer');
const newPassword = z
  .string()
  .min(10, 'Use at least 10 characters')
  .max(200, 'Use 200 characters or fewer');
const linkToken = z.string().min(1).max(200);

// PostgreSQL can't store this character.
const storable = (text: string) => !text.includes('\0');
const issueTitle = z
  .string()
  .overwrite((text) => text.replace(/\s+/g, ' ').trim())
  .min(1, 'Enter a title')
  .max(255, 'Use 255 characters or fewer')
  .refine(storable, 'Remove the hidden character');
const longText = (max: number) =>
  z
    .string()
    .max(max, `Use ${max.toLocaleString('en')} characters or fewer`)
    .refine(storable, 'Remove the hidden character');
const issueKey = z.string().trim().toUpperCase().max(30);
export const storyPoints = [1, 2, 3, 5, 8, 13] as const;
const issueFields = z.object({
  type: issueType,
  title: issueTitle,
  description: longText(50_000),
  statusId: id,
  priority,
  points: z.literal(storyPoints, 'Choose 1, 2, 3, 5, 8 or 13').nullable(),
  /** Hours of work expected, in minutes. Never converted into points. */
  estimateMinutes: z
    .int('Enter a time, such as 6h or 1h 30m')
    .min(1, 'Enter more than 0')
    .max(60_000, 'Enter 1,000 hours or less')
    .nullable(),
  dueOn: z.iso.date('Enter a date').nullable(),
  assigneeId: id.nullable(),
  /** An epic for a story, task or bug. A story, task or bug for a subtask. */
  parent: issueKey.nullable(),
  /** Empty for the backlog. A subtask follows its parent instead. */
  sprintId: id.nullable(),
  labels: z
    .array(
      z
        .string()
        .overwrite((text) => text.replace(/\s+/g, ' ').trim())
        .min(1, 'Enter a label')
        .max(40, 'Use 40 characters or fewer for a label')
        .refine(storable, 'Remove the hidden character'),
    )
    .max(20, 'Use 20 labels or fewer'),
});
/** The same rules for the tools Claude uses. */
export const issueText = {
  title: issueFields.shape.title,
  description: issueFields.shape.description,
  points: issueFields.shape.points,
  estimateMinutes: issueFields.shape.estimateMinutes,
  dueOn: issueFields.shape.dueOn,
  label: issueFields.shape.labels.element,
};
const version = z.int().min(1);

// Requests
export const createIssueBody = issueFields
  .partial()
  .required({ type: true, title: true })
  .extend({
    project: z.string().trim().max(10),
    /** Created with it, in this order. All of them are created, or nothing is. */
    subtasks: z
      .array(z.object({ title: issueTitle }))
      .max(20, 'Use 20 subtasks or fewer')
      .optional(),
    /** Files that were added while it was being written. */
    attachments: z.array(id).max(100, 'Add 100 files or fewer').optional(),
  });
export const updateIssueBody = issueFields
  .partial()
  .extend({ version })
  .refine((body) => Object.keys(body).length > 1, 'Send something to change');
/** Placed just after or just before another issue. What isn't sent stays the same. */
export const moveIssueBody = z
  .object({ version, statusId: id, sprintId: id.nullable(), after: issueKey, before: issueKey })
  .partial({ statusId: true, sprintId: true, after: true, before: true })
  .refine((body) => Object.keys(body).length > 1, 'Send something to change')
  .refine((body) => !(body.after && body.before), 'Send after or before, not both');
export const commentBody = z.object({
  body: longText(20_000).refine((text) => text.trim() !== '', 'Write a comment'),
});
const calendarDay = z.iso.date('Enter a date');
const workDay = calendarDay.refine((day) => day >= '2000-01-01', 'Enter a later date');
const timeFields = z.object({
  minutes: z
    .int('Enter a time, such as 1h 30m or 1.5h')
    .min(1, 'Enter at least a minute')
    .max(1440, 'Enter 24 hours or less for one day'),
  workedOn: workDay,
  note: longText(1_000).overwrite((text) => text.trim()),
});
/** The same rules for the tools Claude uses. */
export const timeText = timeFields.shape;
/** Without a day it is today, in the workspace's time zone. */
export const logTimeBody = timeFields.partial({ workedOn: true, note: true });
export const updateTimeBody = timeFields
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
/** Said to the person it belongs to, so it can't be empty. */
export const timesheetReasonBody = z.object({
  reason: longText(500)
    .overwrite((text) => text.trim())
    .min(1, 'Say what needs to change'),
});
/** The Monday of a week, in an address. */
export const monday = workDay.refine((day) => new Date(day).getUTCDay() === 1, 'Use a Monday');
const whose = z.union([z.literal('me'), id], 'Choose a person');
/** Any day of the week. Without it, this week. */
export const weekQuery = z.object({ week: workDay, person: whose }).partial();
export const timeExportQuery = z.object({ from: workDay, to: workDay, person: id.optional() });
/** A sprint by id, or "current" for the active one. */
export const sprintChoice = z.union([z.literal('current'), id]);
export const reportQuery = z
  .object({
    /** Issues assigned to one person, or to nobody. */
    person: z.union([z.literal('none'), id], 'Choose a person'),
    epic: issueKey,
  })
  .partial();
export const reportExportQuery = reportQuery.extend({ sprint: sprintChoice });
const sprintFields = z.object({
  name: z
    .string()
    .overwrite((text) => text.replace(/\s+/g, ' ').trim())
    .min(1, 'Enter a name')
    .max(60, 'Use 60 characters or fewer')
    .refine(storable, 'Remove the hidden character')
    // Claude and the filters use these words for something else.
    .refine(
      (text) => !['backlog', 'current', 'none'].includes(text.toLowerCase()),
      'Choose another name. This word has a meaning in Kaj',
    ),
  goal: longText(500).nullable(),
  startsOn: calendarDay.nullable(),
  endsOn: calendarDay.nullable(),
});
export const createSprintBody = sprintFields.partial({ goal: true, startsOn: true, endsOn: true });
export const updateSprintBody = sprintFields
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
/** Without a start date the sprint keeps its own, or starts today. */
export const startSprintBody = z.object({ startsOn: calendarDay, endsOn: calendarDay }).partial();
/** "backlog", or the id of a planned sprint. Required, so that someone decides. */
export const completeSprintBody = z.object({
  moveUnfinishedTo: z.union([z.literal('backlog'), id], 'Choose where unfinished issues go'),
});
/** An issue that exists, or one that is being written. An epic is taken by nobody. */
export const suggestionsBody = z.union(
  [
    z.strictObject({ issue: issueKey }),
    z.strictObject({
      title: issueTitle,
      type: issueType.exclude(['epic']),
      parent: issueKey.nullable().optional(),
      labels: issueFields.shape.labels.optional(),
    }),
  ],
  'Send an issue, or a title and a type',
);
/** Which list: a sprint, or empty for the backlog. */
export const backlogSuggestionsBody = z.object({ sprintId: id.nullable() });
const findingKind = z.enum(['steps', 'end', 'pieces', 'vague', 'short']);
/** The text of an issue that is being written. */
export const ticketCheckBody = z.object({
  type: issueType,
  title: issueTitle,
  description: longText(50_000).default(''),
  /** What the person doesn't want to hear about this one again. */
  dismissed: z.array(findingKind).max(20).default([]),
});
/** What a model should draft from the text: when it is done, or which pieces of work are in it. */
export const writeForMeBody = ticketCheckBody
  .omit({ dismissed: true })
  .extend({ want: z.enum(['end', 'pieces']) });
const aiModel = z.string().max(100);
export const updateAiSettingsBody = z
  .object({
    enabled: z.boolean(),
    /** Can be replaced or taken away, but never read back. */
    key: z
      .string()
      .trim()
      .min(20, 'Enter the whole key')
      .max(300, 'This is too long for a key')
      .regex(/^[\x21-\x7e]+$/, 'A key has no spaces')
      .nullable(),
    first: aiModel,
    second: aiModel,
    monthlyLimitCents: z
      .int('Enter an amount in cents')
      .min(0, 'Enter 0 or more')
      .max(100_000, 'Enter $1,000 or less'),
  })
  .partial();
export const boardQuery = z.object({
  /** Separated by commas. Epics and subtasks are left out unless asked for. */
  types: z
    .string()
    .default('story,task,bug')
    .transform((text) => text.split(','))
    .pipe(z.array(issueType)),
});
export const projectActivityQuery = z.object({
  by: z.enum(['everyone', 'people', 'claude', 'github', 'rule']).default('everyone'),
  change: z
    .enum(['any', 'created', 'status', 'details', 'comments', 'archived', 'time'])
    .default('any'),
  /** How far back to look. Leave out for everything. */
  days: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  after: id.optional(),
});
/** One value, or the same name several times: ?type=bug&type=task */
const several = <T extends z.ZodType>(item: T) =>
  z.union([z.array(item).max(50), item.transform((value) => [value] as z.output<T>[])]).optional();
const filterText = z.string().trim().min(1).max(200);
/** People see these in the address of the Issues screen, so they are names and keys, not ids. */
export const issuesQuery = z.object({
  query: z.string().trim().max(200).optional(),
  project: z.string().trim().max(10).optional(),
  status: several(filterText),
  category: several(statusCategory),
  /** An id, "me", or "none". */
  assignee: several(filterText),
  type: several(issueType),
  priority: several(priority),
  /** The key of an epic. */
  epic: several(filterText),
  /** A name, "current" or "backlog". */
  sprint: several(filterText),
  sort: z
    .enum(['relevance', 'board', 'updated', 'created', 'priority', 'due'])
    .default('relevance'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(100).optional(),
});
export const claudeChangesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const issueActivityQuery = z.object({
  show: z.enum(['all', 'comments', 'history']).default('all'),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
export const signInBody = z.object({
  email,
  password: z.string().min(1, 'Enter your password').max(200),
});
export const updateMeBody = z
  .object({ name: personName, theme })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
export const resetRequestBody = z.object({ email });
export const tokenBody = z.object({ token: linkToken });
export const resetPasswordBody = z.object({ token: linkToken, password: newPassword });
export const inviteBody = z.object({ email, role: workspaceRole });
export const updateMailSettingsBody = z.object({ first: z.string().max(253) });
/** A new person sends a name and chooses a password. Someone with an account sends their password. */
export const acceptInvitationBody = z.object({
  token: linkToken,
  name: personName.optional(),
  password: z.string().min(1, 'Enter a password').max(200),
});
export const updateMemberBody = z
  .object({ role: workspaceRole, active: z.boolean() })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
export const createProjectBody = z.object({
  name: projectName,
  key: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Use 2 to 10 letters or numbers, starting with a letter'),
});
const partIds = z.array(z.string().max(40)).max(1000).default([]);
/** What the person decided about a draft. Anything it doesn't name is as Kaj drafted it. */
export const draftChoices = z.object({
  /** Sprints, epics and parts of the workflow aren't made without what is in them, so only these are ticked. */
  unticked: partIds,
  /** What was left out, and is wanted after all. */
  added: partIds,
  /** Questions that need no answer. */
  dismissed: partIds,
  answers: z
    .record(
      z.string().max(40),
      z.string().trim().min(1, 'Write an answer').max(1000).refine(storable),
    )
    .default({}),
});
const draftOptions = z.object({
  sprintWeeks: z.int().min(1, 'Use 1 to 4 weeks').max(4, 'Use 1 to 4 weeks'),
  startsOn: workDay,
  /** The most that Kaj plans into one sprint. */
  sprintPoints: z.int().min(8, 'Use 8 points or more').max(200, 'Use 200 points or fewer'),
  /** Without it, everything is in the backlog. */
  sprints: z.boolean().default(true),
  workflow: z.boolean().default(true),
});
export const draftProjectBody = createProjectBody.extend(draftOptions.shape).extend({
  /** Files that were read within the last hour, in the order that counts. */
  files: z.array(id).min(1, 'Choose at least one file').max(10, 'Choose 10 files at most'),
});
/** With another name or key if the one of the draft is taken by now. */
export const createDraftedBody = draftChoices.extend(createProjectBody.partial().shape);
/** A file as it is, with its name in the header x-kaj-file-name. */
export const documentUpload = z.object({
  name: z.string().trim().min(1, 'The name of the file is missing').max(255).refine(storable),
  bytes: z.instanceof(Uint8Array),
});
export const newAttachmentBody = z.object({
  name: z.string().min(1, 'The name of the file is missing').max(1000).refine(storable),
  bytes: z.int().min(1, 'This file is empty'),
  /** Empty while the issue is still being written. createIssueBody then names the file. */
  issue: issueKey.nullable(),
});
/** One part of a file, as it is. */
export const attachmentPart = z.object({ bytes: z.instanceof(Uint8Array) });
export const attachmentQuery = z.object({
  /** To save it. Without this, a picture can be shown in a page. */
  download: z.literal('1').optional(),
});
export const exportProjectQuery = z.object({
  /** Leaves the attached files out, for a project that is too large with them. */
  without: z.literal('files').optional(),
});
export const newProjectImportBody = z.object({ bytes: z.int().min(1, 'This file is empty') });
export const importProjectBody = createProjectBody.extend({
  /** Who a person of the file is here. Anyone left out becomes a placeholder. */
  people: z.record(id, id).default({}),
});
export const matchPlaceholderBody = z.object({ person: id });
export const updateProjectBody = z
  .object({
    name: projectName,
    archived: z.boolean(),
    /** Whether everyone who can log time sees each other's, from now on. */
    timeShared: z.boolean(),
    timesheetApproval: z.boolean(),
    /** Whether Kaj says what could be clearer in a new issue. */
    ticketCheck: z.boolean(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send something to change');
export const projectMemberBody = z.object({ role: projectRole });

/* The board's shape: statuses, the columns that show them, and where removed issues go. */
const boardName = z
  .string()
  .trim()
  .min(1, 'Enter a name')
  .max(40, 'Use 40 characters or fewer')
  .refine(storable, 'Remove the hidden character');
const cardLimit = z.int().min(1, 'Use 1 or more').max(999, 'Use 999 or fewer').nullable();
/** A place in the statuses sent with it, so a status that doesn't exist yet can be pointed at. */
const statusPlace = z.int().min(0);
export const saveBoardSettingsBody = z
  .object({
    /** From the last read. If someone else saved first, nothing is changed. */
    settingsVersion: z.int(),
    /** Every status the project keeps, in board order. A new one has no id. */
    statuses: z
      .array(
        z.object({
          id: id.nullable().default(null),
          name: boardName,
          category: statusCategory,
        }),
      )
      .min(1, 'Keep at least one status')
      .max(20, 'Use 20 statuses or fewer'),
    /** Every column, in board order. "statuses" are places in the list above. */
    columns: z
      .array(
        z.object({
          id: id.nullable().default(null),
          name: boardName,
          minCards: cardLimit.default(null),
          maxCards: cardLimit.default(null),
          statuses: z.array(statusPlace).max(20),
        }),
      )
      .max(20, 'Use 20 columns or fewer'),
    /** Statuses that go, and where their issues land. */
    removed: z
      .array(z.object({ id, moveTo: statusPlace }))
      .max(20)
      .default([]),
  })
  .refine(
    (body) => body.statuses.some((status) => status.category === 'todo'),
    'Keep at least one To do status',
  )
  .refine(
    (body) => body.statuses.some((status) => status.category === 'done'),
    'Keep at least one Done status',
  );
export const boardSettings = z.object({
  settingsVersion: z.int(),
  statuses: z.array(
    z.object({
      id,
      name: z.string(),
      category: statusCategory,
      /** Empty when the status isn't on the board. */
      columnId: id.nullable(),
      /** Issues in it, archived ones included. */
      issues: z.int(),
      /** Rules that are on and use it. They pause if it is removed. */
      rules: z.array(z.string()),
    }),
  ),
  columns: z.array(
    z.object({
      id,
      name: z.string(),
      minCards: z.int().nullable(),
      maxCards: z.int().nullable(),
    }),
  ),
});
/* Automation: when one thing happens, if all conditions are true, do these actions in order. */

/** An exact branch, or a beginning followed by a star, such as "release/*". Empty for any branch. */
const branchPattern = z
  .string()
  .trim()
  .min(1, 'Enter a branch, or leave it out')
  .max(200, 'Use 200 characters or fewer')
  .refine((text) => /^[^*\s]+\*?$|^\*$/.test(text), 'Use a branch such as main or release/*')
  .refine(storable, 'Remove the hidden character')
  .nullable()
  .default(null);
export const ruleField = z.enum([
  'assignee',
  'priority',
  'points',
  'estimate',
  'due',
  'labels',
  'sprint',
  'epic',
  'type',
]);
export const ruleTrigger = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('created') }),
  /** Empty for any status. */
  z.strictObject({
    kind: z.literal('status'),
    from: id.nullable().default(null),
    to: id.nullable().default(null),
  }),
  z.strictObject({ kind: z.literal('field'), field: ruleField }),
  z.strictObject({ kind: z.literal('comment') }),
  z.strictObject({ kind: z.literal('subtasks') }),
  z.strictObject({ kind: z.literal('pull_opened'), branch: branchPattern }),
  z.strictObject({
    kind: z.literal('pull_merged'),
    branch: branchPattern,
    /** Wait until every linked pull request is merged or closed. */
    every: z.boolean().default(true),
  }),
  z.strictObject({ kind: z.literal('checks_failed') }),
]);
const isOrNot = z.enum(['is', 'is_not']);
/** An id, or null for "is empty". Only "is" goes with empty. */
const idOrEmpty = id.nullable();
export const ruleCondition = z
  .discriminatedUnion('field', [
    z.strictObject({ field: z.literal('type'), is: isOrNot, value: issueType }),
    z.strictObject({ field: z.literal('status'), is: isOrNot, value: id }),
    z.strictObject({ field: z.literal('category'), is: isOrNot, value: statusCategory }),
    z.strictObject({ field: z.literal('priority'), is: isOrNot, value: priority }),
    z.strictObject({ field: z.literal('assignee'), is: isOrNot, value: idOrEmpty }),
    z.strictObject({ field: z.literal('label'), is: isOrNot, value: idOrEmpty }),
    z.strictObject({ field: z.literal('epic'), is: isOrNot, value: idOrEmpty }),
    z.strictObject({ field: z.literal('sprint'), is: isOrNot, value: z.literal('active') }),
  ])
  .refine(
    (condition) => condition.value !== null || condition.is === 'is',
    'Choose a value for "is not"',
  );
export const ruleAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('status'), statusId: id }),
  /** A person by id, the reporter, or nobody. */
  z.strictObject({
    kind: z.literal('assign'),
    to: z.union([z.literal('reporter'), z.literal('nobody'), id], 'Choose who to assign'),
  }),
  z.strictObject({ kind: z.literal('priority'), priority }),
  z.strictObject({ kind: z.literal('add_label'), labelId: id }),
  z.strictObject({ kind: z.literal('remove_label'), labelId: id }),
  z.strictObject({ kind: z.literal('sprint'), to: z.enum(['active', 'backlog']) }),
  /** {issue} becomes its key, and {pull request} the number of the one that started the rule. */
  z.strictObject({
    kind: z.literal('comment'),
    body: longText(2_000).refine((text) => text.trim() !== '', 'Write the comment'),
  }),
]);
const ruleShape = {
  name: z
    .string()
    .overwrite((text) => text.replace(/\s+/g, ' ').trim())
    .min(1, 'Enter a name')
    .max(80, 'Use 80 characters or fewer')
    .refine(storable, 'Remove the hidden character'),
  trigger: ruleTrigger,
  conditions: z.array(ruleCondition).max(5, 'Use 5 conditions or fewer'),
  actions: z.array(ruleAction).min(1, 'Choose what the rule does').max(5, 'Use 5 actions or fewer'),
  enabled: z.boolean(),
};
/** A rule did it, for the person in "by". Both are empty for someone who may not see rules. */
export const byRule = z.object({ id: id.nullable(), name: z.string().nullable() }).nullable();
export const createRuleBody = z.object({
  ...ruleShape,
  conditions: ruleShape.conditions.default([]),
  enabled: ruleShape.enabled.default(false),
});
export const updateRuleBody = z
  .object(ruleShape)
  .partial()
  .extend({ version })
  .refine((body) => Object.keys(body).length > 1, 'Send something to change');
export const ruleOrderBody = z.object({ rules: z.array(id).max(200) });
export const ruleResult = z.enum(['done', 'nothing', 'refused', 'stopped']);
const rulePerson = z.object({ id, name: z.string() });
export const rule = z.object({
  id,
  name: z.string(),
  trigger: ruleTrigger,
  conditions: z.array(ruleCondition),
  actions: z.array(ruleAction),
  enabled: z.boolean(),
  /** Whoever turned it on or last changed it. It can only do what they can. */
  actsFor: rulePerson,
  changedAt: when,
  /** Kaj turned it off by itself, and why. */
  paused: z.object({ at: when, reason: z.string() }).nullable(),
  lastRun: z.object({ at: when, result: ruleResult }).nullable(),
  /** Removed, and kept because history points to it. */
  removed: z.boolean(),
  version: z.int(),
});
/** What a rule can refer to, so that its ids can be shown as names and chosen. */
export const ruleChoices = z.object({
  statuses: z.array(z.object({ id, name: z.string(), category: statusCategory })),
  labels: z.array(z.object({ id, name: z.string() })),
  epics: z.array(z.object({ id, key: z.string(), title: z.string() })),
  people: z.array(rulePerson),
  /** The project uses a repository, so pull requests can start a rule. */
  github: z.boolean(),
});
export const ruleList = z.object({
  /** In the order they run. */
  rules: z.array(rule),
  /** The most that can be on at once. */
  mostActive: z.int(),
  choices: ruleChoices,
});
export const ruleRunsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: id.optional(),
});
export const ruleRuns = z.object({
  rule,
  choices: ruleChoices,
  /** Newest first, for 90 days. */
  runs: z.array(
    z.object({
      id,
      at: when,
      issue: z.object({ key: z.string() }),
      /** In words, such as "Pull request 128 merged". */
      startedBy: z.string(),
      result: ruleResult,
      /** In words: what it changed, or why it didn't. */
      details: z.string(),
    }),
  ),
  next: id.nullable(),
});
/** The parts of one move in a restricted workflow. */
export const moveWho = z.enum(['anyone', 'assignee', 'managers']);
export const moveField = z.enum(['assignee', 'points', 'estimate', 'due', 'description']);
/** What people call a move, such as "Start work". Empty when it has no name. */
const moveName = z
  .string()
  .trim()
  .min(1, 'Enter a name, or leave it out')
  .max(40, 'Use 40 characters or fewer')
  .refine(storable, 'Remove the hidden character')
  .nullable();
/** A place on the canvas. Both parts are empty for a status that was never placed. */
const canvasPlace = z.int().min(-100_000).max(100_000).nullable();
const moveShape = {
  name: moveName.default(null),
  /** Empty for "any status". */
  fromStatusId: id.nullable().default(null),
  toStatusId: id,
  who: moveWho.default('anyone'),
  requiredFields: z.array(moveField).max(5).default([]),
  subtasksDone: z.boolean().default(false),
};
export const saveWorkflowBody = z
  .object({
    /** From the last read. If someone else saved first, nothing is changed. */
    settingsVersion: z.int(),
    workflow: z.enum(['open', 'restricted']),
    /** Replaces every move. Kept while the workflow is open, so turning it back on loses nothing. */
    moves: z.array(z.object(moveShape)).max(200, 'Use 200 moves or fewer').default([]),
    /**
     * Every status the project keeps, with its place on the canvas. Leave it out to change only the
     * moves. The order means nothing here: the board settings decide it. A new status has isNew and
     * an id made up by the sender, which only this request uses, so its moves can point at it.
     */
    statuses: z
      .array(
        z.object({
          id,
          isNew: z.boolean().default(false),
          name: boardName,
          category: statusCategory,
          x: canvasPlace.default(null),
          y: canvasPlace.default(null),
        }),
      )
      .min(1, 'Keep at least one status')
      .max(20, 'Use 20 statuses or fewer')
      .optional(),
    /** Statuses that go, and the kept or new status where their issues land. */
    removed: z
      .array(z.object({ id, moveTo: id }))
      .max(20)
      .default([]),
  })
  .refine(
    (body) => !body.statuses || body.statuses.some((status) => status.category === 'todo'),
    'Keep at least one To do status',
  )
  .refine(
    (body) => !body.statuses || body.statuses.some((status) => status.category === 'done'),
    'Keep at least one Done status',
  )
  .refine(
    (body) => !body.statuses || body.statuses.every((s) => (s.x === null) === (s.y === null)),
    'A place on the canvas needs both x and y',
  )
  .refine(
    (body) => body.statuses !== undefined || body.removed.length === 0,
    'Send every status when you remove one',
  )
  .refine(
    (body) => body.workflow === 'open' || body.moves.length > 0,
    'A restricted workflow needs at least one move',
  )
  .refine(
    (body) => body.moves.every((move) => move.fromStatusId !== move.toStatusId),
    "A move can't lead to the status it starts from",
  )
  .refine((body) => {
    const seen = new Set(
      body.moves.map((move) => `${move.fromStatusId ?? 'any'}>${move.toStatusId}`),
    );
    return seen.size === body.moves.length;
  }, 'The same move is in the list twice');
export const workflowSettings = z.object({
  settingsVersion: z.int(),
  workflow: z.enum(['open', 'restricted']),
  statuses: z.array(
    z.object({
      id,
      name: z.string(),
      category: statusCategory,
      /** Its place on the canvas. Both are empty until someone saves the drawing. */
      x: z.int().nullable(),
      y: z.int().nullable(),
      /** Issues in it, archived ones included. */
      issues: z.int(),
      /** Rules that are on and use it. They pause if it is removed. */
      rules: z.array(z.string()),
    }),
  ),
  moves: z.array(
    z.object({
      name: z.string().nullable(),
      fromStatusId: id.nullable(),
      toStatusId: id,
      who: moveWho,
      requiredFields: z.array(moveField),
      subtasksDone: z.boolean(),
    }),
  ),
});
export const updateWorkspaceBody = z.object({ mcpEnabled: z.boolean() });
export const createTokenBody = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(60, 'Use 60 characters or fewer'),
  /** False for a token that can only read. */
  canChange: z.boolean(),
  expiresInDays: z.int().min(1).max(365).default(90),
});
export const listProjectsQuery = z.object({
  archived: z.enum(['true', 'false']).default('false'),
});

export const newPasswordRule = newPassword;

export const signInToGithubBody = z.object({
  /** Both come back from GitHub, in the address. */
  state: linkToken,
  installationId: z.int().positive(),
});
/** Leave the number out to let Kaj find it. */
export const finishGithubBody = z.object({ installationId: z.int().positive().optional() });
export const confirmGithubBody = z.object({ state: linkToken, code: linkToken });
export const chooseRepositoriesBody = z.object({ repositories: z.array(id).max(200) });

// Responses
export const me = z.object({ id, email: z.string(), name: z.string(), theme });
export const workspaceSummary = z.object({
  slug: z.string(),
  name: z.string(),
  role: workspaceRole,
});
export const workspace = workspaceSummary.extend({
  permissions: z.array(z.string()),
  /** Whether Claude may connect. */
  mcpEnabled: z.boolean(),
  /** Whether an admin turned AI on. Without it, buttons that need a model aren't shown. */
  ai: z.boolean(),
  /** How large an attached file may be. Empty when Kaj has nowhere to keep files. */
  mostFileBytes: z.number().int().nullable(),
});
export const aiSettings = z.object({
  enabled: z.boolean(),
  /** Who saved it and when. Never the key itself. */
  key: z.object({ setBy: z.object({ id, name: z.string() }), setAt: when }).nullable(),
  first: z.string(),
  /** Asked once when the first one fails. */
  second: z.string(),
  choices: z.array(z.object({ id: z.string(), name: z.string() })),
  /** A chosen model that disappeared, or costs more than when it was chosen. */
  problems: z.array(z.object({ model: z.string(), problem: z.enum(['gone', 'dearer']) })),
  monthlyLimitCents: z.int(),
  /** Dollars, with fractions of a cent. */
  spentThisMonth: z.number(),
  /** Such as 2026-12. Months begin at midnight in UTC. */
  month: z.string(),
});
/** The services this server can send email with, the one that goes first at the top. */
export const mailSettings = z.object({
  services: z.array(z.object({ id: z.string(), name: z.string() })),
});
/** A page on GitHub to open next. */
export const githubAddress = z.object({ url: z.string() });
export const github = z.object({
  /** Whether this server has a GitHub App. Without one, nothing can be connected. */
  available: z.boolean(),
  accounts: z.array(
    z.object({
      id,
      name: z.string(),
      connectedBy: z.object({ id, name: z.string() }),
      connectedAt: when,
      /** When Kaj last read which repositories it has. */
      readAt: when,
      /** Its owner paused Kaj on GitHub, so nothing is updated. */
      paused: z.boolean(),
      manageUrl: z.string().nullable(),
    }),
  ),
  repositories: z.array(
    z.object({
      id,
      accountId: id,
      /** With its account, such as shebok-health/order-service. */
      name: z.string(),
      private: z.boolean(),
      /** The keys of the projects that use it. */
      projects: z.array(z.string()),
    }),
  ),
});
export const accessToken = z.object({
  id,
  name: z.string(),
  canChange: z.boolean(),
  createdAt: when,
  lastUsedAt: when.nullable(),
  expiresAt: when,
  expired: z.boolean(),
});
/** The token itself is shown once. Only its hash is kept. */
export const newAccessToken = accessToken.extend({ token: z.string() });
export const invitationPreview = z.object({
  workspaceName: z.string(),
  email: z.string(),
  hasAccount: z.boolean(),
});
export const accepted = z.object({ workspace: z.string() });
export const invitation = z.object({
  id,
  email: z.string(),
  role: workspaceRole,
  createdAt: when,
  expiresAt: when,
  expired: z.boolean(),
  /** Empty when this server can't send email. Kaj tries again for some hours before it says failed. */
  emailState: z.enum(['waiting', 'sent', 'failed']).nullable(),
  /** The mail service that sent it, such as Amazon SES. */
  emailedBy: z.string().nullable(),
});
/** The link is shown once. */
export const newInvitation = invitation.extend({ url: z.string() });
export const member = z.object({
  id,
  name: z.string(),
  /** Your own, or everyone's if you can manage members. */
  email: z.string().optional(),
  role: workspaceRole,
  active: z.boolean(),
  /** Stands for someone in an imported project who isn't here. Only shown if you can manage members. */
  placeholder: z.boolean(),
});
const person = z.object({ id, name: z.string() });
const status = z.object({ id, name: z.string(), category: statusCategory });
const sprintState = z.enum(['planned', 'active', 'completed']);
export const sprint = z.object({
  id,
  name: z.string(),
  goal: z.string().nullable(),
  state: sprintState,
  startsOn: z.string().nullable(),
  endsOn: z.string().nullable(),
  completedAt: when.nullable(),
  /** Until the end date, in the workspace's time zone. Negative when late. Active sprints only. */
  daysLeft: z.number().int().nullable(),
  /** Stories, tasks and bugs, as in the points. A completed sprint keeps only finished ones. */
  issues: z.number().int(),
  /** For a completed sprint, what it held when it ended. */
  points: z.object({ total: z.number().int(), done: z.number().int() }),
  /** Every status of the project, in order, also those with nothing in them. */
  statuses: z.array(status.extend({ issues: z.number().int(), points: z.number().int() })),
});
export const completedSprint = z.object({
  sprint,
  finished: z.number().int(),
  moved: z.number().int(),
  /** Empty for the backlog. */
  movedTo: z.object({ id, name: z.string() }).nullable(),
});
export const projectSummary = z.object({
  id,
  key: z.string(),
  name: z.string(),
  lead: person,
  archived: z.boolean(),
  createdAt: when,
  /** What you can do in it, as when reading one project. */
  permissions: z.array(z.string()),
  openIssues: z.number().int(),
  myOpenIssues: z.number().int(),
  statuses: z.array(status),
  /** The active one. */
  sprint: sprint.nullable(),
  lastChange: z.object({
    at: when,
    action: z.string(),
    by: z.string(),
    throughClaude: z.boolean(),
  }),
});
export const project = z.object({
  id,
  key: z.string(),
  name: z.string(),
  lead: person,
  archived: z.boolean(),
  createdAt: when,
  /** Your role here. Empty for an admin who isn't a member. */
  role: projectRole.nullable(),
  permissions: z.array(z.string()),
  statuses: z.array(status),
  epics: z.array(z.object({ key: z.string(), title: z.string() })),
  labels: z.array(z.string()),
  time: z.object({
    /** Empty while time is private. */
    sharedFrom: when.nullable(),
    approval: z.boolean(),
  }),
  /** Whether Kaj says what could be clearer in a new issue. */
  ticketCheck: z.boolean(),
  /** Someone changed the time settings in the last 30 days, since you joined. Not your own change. */
  timeNotice: z
    .object({
      id,
      at: when,
      by: z.string(),
      changed: z.array(z.enum(['timeShared', 'timesheetApproval'])),
    })
    .nullable(),
});
/** Set for 24 hours when the latest change came through Claude, until a person changes the issue. */
const claudeMark = z.object({
  action: z.enum(['created', 'moved', 'updated', 'restored']),
  at: when,
  /** Whose Claude it was. */
  by: z.string(),
});
const pullRequestState = z.enum(['draft', 'open', 'merged', 'closed']);
/** Left out when there is none, and for someone who may not see pull requests. */
const pullRequestMark = z.object({
  /** Those that were closed without merging only count when there are no others. */
  total: z.number().int(),
  merged: z.number().int(),
  /** Set when one state says it all. */
  state: pullRequestState.nullable(),
});
export const pullRequest = z.object({
  id,
  /** With its account, such as shebok-health/order-service. */
  repository: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  /** A name on GitHub, which may not be someone in Kaj. */
  author: z.string(),
  state: pullRequestState,
  review: z.enum(['none', 'waiting', 'approved', 'changes']),
  /** All checks on its latest commit, as one result. */
  checks: z.enum(['none', 'running', 'passed', 'failed']),
  fromFork: z.boolean(),
  /** False when Kaj can't read it any more, so this is how it last was. */
  updating: z.boolean(),
  openedAt: when,
  updatedAt: when,
  mergedAt: when.nullable(),
  closedAt: when.nullable(),
  /** Newest first. GitHub gives the first 250, and commitCount says how many there are. */
  commits: z.array(
    z.object({ sha: z.string(), message: z.string(), author: z.string(), at: when }),
  ),
  commitCount: z.number().int(),
});
export const linkPullRequestBody = z.object({ url: z.string().trim().min(1).max(500) });
/** What a card needs. Short, because a board can hold hundreds. */
export const card = z.object({
  key: z.string(),
  /** What to call its branch, so that Kaj links the two. */
  branch: z.string(),
  /** Which status in its column holds it. A column can show more than one. */
  statusId: id,
  type: issueType,
  title: z.string(),
  priority,
  points: z.number().nullable(),
  dueOn: z.string().nullable(),
  assignee: person.nullable(),
  parent: z.object({ key: z.string(), title: z.string() }).nullable(),
  /** Empty for the backlog, and for epics and subtasks. */
  sprintId: id.nullable(),
  version: z.number(),
  comments: z.number(),
  subtasks: z.object({ done: z.number(), total: z.number() }),
  claude: claudeMark.nullable(),
  pullRequests: pullRequestMark.optional(),
});
/** A line in the Backlog, Issues and My issues. */
export const issueRow = z.object({
  key: z.string(),
  /** What to call its branch, so that Kaj links the two. */
  branch: z.string(),
  type: issueType,
  title: z.string(),
  status,
  priority,
  points: z.number().nullable(),
  dueOn: z.string().nullable(),
  assignee: person.nullable(),
  parent: z.object({ key: z.string(), title: z.string(), type: issueType }).nullable(),
  sprint: z.object({ id, name: z.string() }).nullable(),
  version: z.number(),
  updatedAt: when,
  claude: claudeMark.nullable(),
});
export const issueList = z.object({
  issues: z.array(issueRow),
  total: z.number().int(),
  /** Send as "cursor" for more. Empty at the end. */
  next: z.string().nullable(),
  /** How many match for each person, whoever is chosen. An empty id is nobody. */
  people: z.array(z.object({ id: id.nullable(), issues: z.number().int() })),
});
export const backlog = z.object({
  /** The active sprint first, then the planned ones. */
  sprints: z.array(sprint.extend({ rows: z.array(issueRow) })),
  /** Open issues in no sprint. issues can be more than the rows, which stop at 500. */
  backlog: z.object({
    issues: z.number().int(),
    points: z.number().int(),
    rows: z.array(issueRow),
  }),
});
export const board = z.object({
  /** False for a project where nothing has been created yet. */
  hasIssues: z.boolean(),
  /** The active one. Without it, the board shows every open issue. */
  sprint: sprint.nullable(),
  columns: z.array(
    z.object({
      id,
      name: z.string(),
      /** In order. A card names which of them it is in. */
      statuses: z.array(status),
      minCards: z.int().nullable(),
      maxCards: z.int().nullable(),
      /** What the limits are measured against: every card here, filters ignored. */
      cards: z.int(),
      /** In the order they sit in the column, whichever status they are in. */
      issues: z.array(card),
    }),
  ),
  /** Issues in statuses that aren't on this board. They still show in lists and search. */
  offBoard: z.int(),
  /** Open: a card may go anywhere. Restricted: only where "moves" says. */
  workflow: z.enum(['open', 'restricted']),
  /**
   * Where a card in each status may be dropped, so the board can dim the rest while one is
   * dragged. Empty while the workflow is open, where everything is allowed.
   */
  moves: z.array(z.object({ fromStatusId: id, toStatusIds: z.array(id) })),
});
/** Where an issue may go, and why not where it can't. Phase 8. */
export const moveChoice = z.object({
  statusId: id,
  name: z.string(),
  /** What the project calls the move that leads there, if it has a name. */
  move: z.string().nullable(),
  allowed: z.boolean(),
  /** Empty when it is allowed. */
  reason: z.string().nullable(),
  /** The same in a few words, for a menu. */
  short: z.string().nullable(),
  why: z.enum(['not_allowed', 'not_ready', 'not_you']).nullable(),
});
export const attachment = z.object({
  id,
  name: z.string(),
  bytes: z.number().int(),
  /** A picture can be shown. Anything else is only for saving. */
  image: z.boolean(),
  by: person,
  at: when,
  canDelete: z.boolean(),
});
/** How to send a file: in parts of this size, one after the other. The last may be smaller. */
export const startedAttachment = z.object({
  id,
  partBytes: z.number().int(),
  parts: z.number().int(),
});
/** The file once its last part is there. */
export const receivedPart = z.object({ attachment: attachment.nullable() });
export const issue = z.object({
  id,
  key: z.string(),
  /** What to call its branch, so that Kaj links the two. */
  branch: z.string(),
  /** Every other status, with whether this person may move the issue there now. */
  moves: z.array(moveChoice),
  project: z.object({ key: z.string(), name: z.string() }),
  type: issueType,
  title: z.string(),
  description: z.string(),
  status,
  priority,
  points: z.number().nullable(),
  estimateMinutes: z.number().int().nullable(),
  /** Time on it and its subtasks. Empty for someone who can't log time. */
  time: z
    .object({
      minutes: z.number().int(),
      onSubtasks: z.number().int(),
      /** Only people whose time you may see. */
      people: z.array(person.extend({ minutes: z.number().int() })),
      /** The rest of the total. */
      others: z.number().int(),
    })
    .nullable(),
  dueOn: z.string().nullable(),
  assignee: person.nullable(),
  reporter: person,
  parent: z.object({ key: z.string(), title: z.string(), type: issueType }).nullable(),
  /** A subtask shows the sprint of its parent. */
  sprint: z.object({ id, name: z.string(), state: sprintState }).nullable(),
  labels: z.array(z.string()),
  /** Subtasks, or the issues in an epic. Archived ones are left out. */
  children: z.array(
    z.object({
      key: z.string(),
      type: issueType,
      title: z.string(),
      status,
      assignee: person.nullable(),
      claude: claudeMark.nullable(),
    }),
  ),
  /** Oldest first. */
  attachments: z.array(attachment),
  version: z.number(),
  /**
   * Open ones first, at most 50. Left out for someone who may not see them, and when there are none
   * and the project uses no repository.
   */
  pullRequests: z.array(pullRequest).optional(),
  archived: z.boolean(),
  createdAt: when,
  completedAt: when.nullable(),
  lastChange: z.object({ at: when, by: person, throughClaude: z.boolean(), rule: byRule }),
  permissions: z.array(z.string()),
});
/** Someone who finished issues like it, and why them. There is never a score or a place. */
const suggestedPerson = person.extend({
  openPoints: z.number().int(),
  /** Which of "alike" they finished. */
  issues: z.array(z.string()),
  /** In sentences, such as "Finished 3 issues like this one. All were merged on the first try." */
  reason: z.string(),
  /** In one line, such as "3 like it, 2 on the first try". */
  short: z.string(),
});
export const suggestions = z.object({
  /** Finished stories, tasks and bugs in the project. */
  finished: z.number().int(),
  /** Too few finished ones are like it to rely on. */
  little: z.boolean(),
  /** Empty when nobody who could take it finished one like it. */
  person: suggestedPerson.nullable(),
  /** At most two more, by open points. */
  others: z.array(suggestedPerson),
  /** Finished ones like it, at most five, the closest first. */
  alike: z.array(
    z.object({
      key: z.string(),
      type: issueType,
      title: z.string(),
      /** Such as "First try" or "Fixed once". */
      tries: z.string(),
      fixed: z.number().int(),
      /** Left empty when nothing is logged, or it isn't yours to know. */
      minutes: z.number().int().nullable(),
      points: z.number().int().nullable(),
    }),
  ),
  /** Open ones that say much the same, at most three. Perhaps it exists already. */
  open: z.array(
    z.object({
      key: z.string(),
      type: issueType,
      title: z.string(),
      status,
      assignee: person.nullable(),
    }),
  ),
  /** What most of "alike" have, and which ones. */
  points: z.object({ points: z.number().int(), from: z.array(z.string()) }).nullable(),
  /** What people wrote when one like it went wrong, in their own words. */
  mistakes: z.array(
    z.object({
      issue: z.object({ key: z.string(), title: z.string() }),
      text: z.string(),
      from: z.enum(['comment', 'commit']),
    }),
  ),
});
export const backlogSuggestions = z.object({
  /** How many issues in the list have nobody. Only the first 50 are here. */
  total: z.number().int(),
  issues: z.array(
    issueRow.extend({
      suggested: person.extend({ reason: z.string() }).nullable(),
      little: z.boolean(),
    }),
  ),
  /** Everyone who could take one, with the points they have open now. */
  people: z.array(person.extend({ openPoints: z.number().int() })),
});
/** One thing that could be clearer. Nobody has to do anything about it. */
export const ticketFinding = z.object({
  kind: findingKind,
  title: z.string(),
  detail: z.string().nullable(),
  /** To put at the end of the description and finish. Empty when there is nothing to put there. */
  add: z.string().nullable(),
  /** What could each be a subtask. */
  pieces: z.array(z.string()),
  /** The words it is about, in small letters. */
  words: z.array(z.string()),
});
export const ticketCheck = z.object({
  /** False when it is off for the project, or Kaj can't judge this one. That doesn't mean it is clear. */
  checked: z.boolean(),
  /** At most three, the most useful first. */
  findings: z.array(ticketFinding),
  /** It isn't checked because it is in another language. With AI it can be translated and checked. */
  otherLanguage: z.boolean(),
  /** A long paragraph that patterns can't split. With AI it can be. */
  longParagraph: z.boolean(),
});
/**
 * A draft to edit. If the text doesn't say enough, there is only a question. All are empty when there
 * is nothing to split.
 */
export const writtenForMe = z.object({
  /** To put at the end of the description. */
  line: z.string().nullable(),
  /** What could each be a subtask. */
  pieces: z.array(z.string()),
  question: z.string().nullable(),
});
// Projects drafted from documents
export const readFile = z.object({
  id,
  name: z.string(),
  pages: z.int(),
  /** Pages without any text, such as scans. Kaj can't see what is on them. */
  withoutText: z.array(z.int()),
});
const draftSource = z.object({
  /** The place of the file in documents. */
  document: z.int(),
  /** Empty when the file doesn't say where its pages begin. */
  page: z.int().nullable(),
  /** The heading above it. */
  under: z.string().nullable(),
  text: z.string(),
});
const draftTicket = z.object({
  id: z.string(),
  type: z.enum(['story', 'task', 'bug']),
  title: z.string(),
  /** Lines that the document has below it. */
  notes: z.string(),
  doneWhen: z.string().nullable(),
  points: z.int().nullable(),
  epic: z.string().nullable(),
  /** Empty for the backlog. */
  sprint: z.string().nullable(),
  /** At least one, so that everybody can check where it comes from. */
  sources: z.array(draftSource).min(1),
  byAi: z.boolean(),
  /** What the ticket check says could be clearer. */
  findings: z.array(z.string()),
});
export const draftedProject = z.object({
  /** Whether a model wrote any of it. */
  byAi: z.boolean(),
  /** Whether a model could look for statements that can't both be true. */
  compared: z.boolean(),
  documents: z.array(z.object({ name: z.string(), pages: z.int(), withoutText: z.array(z.int()) })),
  epics: z.array(z.object({ id: z.string(), name: z.string(), notes: z.string() })),
  sprints: z.array(
    z.object({ id: z.string(), name: z.string(), startsOn: z.string(), endsOn: z.string() }),
  ),
  tickets: z.array(draftTicket),
  leftOut: z.array(
    draftTicket.extend({ why: z.enum(['later', 'done', 'no_work', 'not_sure', 'too_many']) }),
  ),
  /**
   * Where the other sentences stand that nothing was made of, so that nothing is left out unseen.
   * Drafts from before KDEV-80 don't have it.
   */
  setAside: z
    .array(
      z.object({
        document: z.int(),
        page: z.int().nullable(),
        under: z.string().nullable(),
        sentences: z.int(),
      }),
    )
    .default([]),
  questions: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['conflict', 'no_date', 'late']),
      question: z.string(),
      detail: z.string(),
      sources: z.array(draftSource),
      /** Those that the answer is about. Empty when it is about the project. */
      tickets: z.array(z.string()),
    }),
  ),
  /** The day the documents give for it to be ready. Drafts from before KDEV-78 don't have it. */
  deadline: z.object({ day: z.string(), source: draftSource }).nullable().default(null),
  workflow: z.array(
    z.object({
      id: z.enum(['managers_finish', 'review_first', 'subtasks_first']),
      source: draftSource,
    }),
  ),
});
export const projectDraft = z.object({
  id,
  name: z.string(),
  key: z.string(),
  state: z.enum(['reading', 'ready', 'failed']),
  /** Why it failed, and what to do. */
  problem: z.string().nullable(),
  /** Requests to a model that are answered, of all that are needed. Only while it reads. */
  progress: z.object({ done: z.int(), of: z.int() }).nullable(),
  createdAt: when,
  expiresAt: when,
  draft: draftedProject.nullable(),
  choices: draftChoices,
});
export const projectDraftSummary = projectDraft
  .pick({ id: true, name: true, key: true, state: true, createdAt: true, expiresAt: true })
  .extend({ issues: z.int() });
/** A project file on its way in. Read it again until it is ready, and after importing until it is done. */
export const projectImport = z.object({
  id,
  partBytes: z.int(),
  parts: z.int(),
  partsReceived: z.int(),
  state: z.enum(['receiving', 'ready', 'importing', 'done', 'failed']),
  /** Why it can't be imported, or what to change first. */
  problem: z.string().nullable(),
  /** What is in the file, once all of it is here. */
  preview: z
    .object({
      name: z.string(),
      key: z.string(),
      keyTaken: z.boolean(),
      exportedAt: when,
      counts: z.object({
        issues: z.int(),
        comments: z.int(),
        sprints: z.int(),
        timeEntries: z.int(),
        rules: z.int(),
        pullRequests: z.int(),
      }),
      /** What comes with it, and what can't. */
      files: z.object({ count: z.int(), bytes: z.int(), leftOut: z.int() }),
      people: z.array(
        z.object({
          id,
          name: z.string(),
          email: z.string(),
          /** Issues assigned to them. */
          issues: z.int(),
          lead: z.boolean(),
          /** Someone here with the same address. */
          suggested: z.object({ id, name: z.string(), placeholder: z.boolean() }).nullable(),
        }),
      ),
    })
    .nullable(),
  /** The key of the project it became. */
  project: z.string().nullable(),
});
export const createdProject = z.object({ key: z.string(), name: z.string(), issues: z.int() });

const entry = z.object({ id, at: when, by: person, throughClaude: z.boolean(), rule: byRule });
export const comment = entry.extend({
  kind: z.literal('comment'),
  body: z.string(),
  editedAt: when.nullable(),
  /** Whether you wrote it, so may edit or delete it. */
  own: z.boolean(),
});
const historyEntry = entry.extend({
  kind: z.literal('change'),
  /** It happened on GitHub. "by" is who connected it. */
  throughGithub: z.boolean(),
  action: z.string(),
  field: z.string().nullable(),
  oldValue: z.unknown(),
  newValue: z.unknown(),
});
export const issueActivity = z.object({
  entries: z.array(z.discriminatedUnion('kind', [comment, historyEntry])),
  /** Older entries exist. Ask again with a higher limit. */
  more: z.boolean(),
});
/** Where a statement comes from, so that anyone can check it. */
const source = z.discriminatedUnion('kind', [
  entry.extend({ kind: z.literal('comment') }),
  entry.extend({ kind: z.literal('change'), throughGithub: z.boolean() }),
  z.object({
    kind: z.literal('pull'),
    repository: z.string(),
    number: z.number().int(),
    url: z.string(),
    updatedAt: when,
  }),
  z.object({ kind: z.literal('issue'), key: z.string(), title: z.string(), status }),
]);
const statement = z.object({ text: z.string(), sources: z.array(source).min(1) });
/** Where an issue stands, as far as Kaj can tell by itself. No model is asked. */
export const catchUp = z.object({
  finishedAt: when.nullable(),
  /** The most pressing first. Empty when it is finished, or waits for nothing that Kaj can see. */
  waitingFor: z.array(
    statement.extend({
      kind: z.enum([
        'status',
        'changes',
        'checks',
        'review',
        'merge',
        'answer',
        'subtask',
        'assignee',
      ]),
    }),
  ),
  /** The latest changes, newest first. Those of a description come without its text. */
  changes: z.array(historyEntry),
  discussion: z.object({
    /** few: quicker to read than to summarise. off: AI is off, or not for this person. */
    ai: z.enum(['few', 'off', 'ready']),
    /** Changes when the comments do. Empty unless it is ready. */
    version: z.string(),
  }),
});
/** What the comments decided and left open, by a model. Each statement names its comments. */
export const catchUpDiscussion = z.object({
  decided: z.array(statement),
  open: z.array(statement),
  writtenAt: when,
  /** The comments it was written about. The same as in catchUp while nothing changed. */
  version: z.string(),
  /** How many comments were read, the newest ones, and how many there are. */
  read: z.number().int(),
  total: z.number().int(),
});
const change = entry.extend({
  /** It happened on GitHub. "by" is who connected it. */
  throughGithub: z.boolean(),
  /** The token it came through, to group one Claude's changes. Empty for a person's own. */
  tokenId: id.nullable(),
  action: z.string(),
  field: z.string().nullable(),
  oldValue: z.unknown(),
  newValue: z.unknown(),
  issue: z.object({ key: z.string(), type: issueType, title: z.string() }).nullable(),
  /** Who was added, changed or removed, when the change is about a member. */
  about: person.nullable(),
});
/** Newest first. */
export const claudeChanges = z.array(change.extend({ project: z.string() }));
export const projectActivity = z.object({
  /** Newest first. */
  changes: z.array(change),
  /** Send as "after" for older changes. Empty when there are none. */
  next: id.nullable(),
});
export const timeEntry = z.object({
  id,
  person,
  issue: z.object({ key: z.string(), title: z.string(), type: issueType }),
  minutes: z.number().int(),
  workedOn: z.string(),
  note: z.string(),
  createdAt: when,
  throughClaude: z.boolean(),
  own: z.boolean(),
});
/** What is logged on the issue now, with its subtasks. */
export const loggedTime = z.object({
  entry: timeEntry,
  logged: z.object({
    minutes: z.number().int(),
    estimateMinutes: z.number().int().nullable(),
  }),
});
const sheetStatus = z.enum(['open', 'submitted', 'approved', 'returned']);
const sheet = z.object({
  /** "open" is a week that isn't submitted. */
  status: sheetStatus,
  submittedAt: when.nullable(),
  /** Who approved, returned or reopened it, and why. */
  decidedBy: person.nullable(),
  decidedAt: when.nullable(),
  reason: z.string().nullable(),
});
/** Minutes from Monday to Sunday. */
const weekDays = z.array(z.number().int());
export const timeWeek = z.object({
  /** The Monday. */
  week: z.string(),
  /** In the workspace's time zone. */
  today: z.string(),
  /** Whose time you see: your own, what the project shares, or everyone's. */
  sees: z.enum(['own', 'shared', 'all']),
  sharedFrom: when.nullable(),
  /** Whether the project approves timesheets. */
  approval: z.boolean(),
  /** You first, then by name. */
  people: z.array(
    z.object({
      person,
      own: z.boolean(),
      days: weekDays,
      minutes: z.number().int(),
      issues: z.array(
        z.object({
          key: z.string(),
          title: z.string(),
          type: issueType,
          days: weekDays,
          minutes: z.number().int(),
        }),
      ),
      /** Empty when approval is off, or the week isn't yours to know about. */
      sheet: sheet.nullable(),
    }),
  ),
  days: weekDays,
  minutes: z.number().int(),
  /** Last logged first. */
  entries: z.array(timeEntry.extend({ canChange: z.boolean() })),
  /** Who can approve your week: project managers, and workspace admins. */
  approvers: z.array(person.extend({ manager: z.boolean() })),
  /** Your weeks that are submitted, returned or reopened, latest first. */
  ownWeeks: z.array(sheet.extend({ week: z.string(), minutes: z.number().int() })),
  /** Weeks with timesheets that you can approve or return. */
  waiting: z.array(z.object({ week: z.string(), count: z.number().int() })),
});
const count = z.number().int();
export const report = z.object({
  /** Empty when no sprint is active. Only velocity has figures then. */
  sprint: sprint.nullable(),
  today: z.string(),
  progress: z
    .object({
      /** The total is empty for part of a completed sprint, because what moved out isn't known. */
      points: z.object({ total: count.nullable(), done: count }),
      issues: z.object({ total: count, done: count }),
      /** These three are about the whole sprint, whatever the filters. Empty before it starts. */
      left: count.nullable(),
      plan: count.nullable(),
      /** Points left above the plan. Negative when ahead. */
      behind: count.nullable(),
      minutes: count,
      estimateMinutes: count,
      withoutEstimate: count,
      over: z.array(z.object({ key: z.string(), title: z.string(), minutes: count })),
    })
    .nullable(),
  /** The whole sprint, whatever the filters. */
  burndown: z
    .object({
      planned: count,
      /** Values are empty for days to come. */
      days: z.array(
        z.object({
          day: z.string(),
          total: count.nullable(),
          done: count.nullable(),
          left: count.nullable(),
          plan: count,
        }),
      ),
      added: z.object({ onLastDay: count, sinceStart: count }),
    })
    .nullable(),
  status: z.array(status.extend({ issues: count, points: count })),
  /** Most time first. */
  time: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      type: issueType,
      status,
      assignee: person.nullable(),
      points: z.number().nullable(),
      minutes: count,
      estimateMinutes: count.nullable(),
    }),
  ),
  /** Up to four completed sprints, oldest first. */
  velocity: z.object({
    sprints: z.array(z.object({ id, name: z.string(), planned: count, finished: count })),
    average: z.number().nullable(),
  }),
  /** Most open points first. An empty person is unassigned work. */
  workload: z.array(
    z.object({
      person: person.nullable(),
      openIssues: count,
      openPoints: count,
      doneIssues: count,
      minutes: count,
      today: count,
    }),
  ),
});
export const projectMember = z.object({
  id,
  name: z.string(),
  role: projectRole,
  workspaceRole,
});
export const apiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()),
  }),
});

export type WorkspaceRole = z.infer<typeof workspaceRole>;
export type IssueType = z.infer<typeof issueType>;
export type ProjectRole = z.infer<typeof projectRole>;
export type RuleTrigger = z.infer<typeof ruleTrigger>;
export type RuleCondition = z.infer<typeof ruleCondition>;
export type RuleAction = z.infer<typeof ruleAction>;
export type RuleResult = z.infer<typeof ruleResult>;
