import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ticketCheck } from '../src/contract/index.js';
import { checkTicket, type Finding, type Ticket } from '../src/services/ticket-check/patterns.js';
import { createWorld, type Person, type World } from './helpers/world.js';

/* What could be clearer in a ticket. The words are the list in docs/phases/phase-12.md. */

const check = (ticket: Partial<Ticket>, dismissed?: Finding['kind'][]) =>
  checkTicket(
    { type: 'task', title: 'Refunds for orders that were cancelled', description: '', ...ticket },
    dismissed,
  );
const kinds = (ticket: Partial<Ticket>, dismissed?: Finding['kind'][]) =>
  check(ticket, dismissed)?.map((finding) => finding.kind);
const clear = 'Done when: the customer has the full amount back.';

/** What the user said about a finding on 27 December 2026. Not every finding has been marked. */
type Marks = Partial<Record<Finding['kind'], 'useful' | 'wrong'>>;
type Real = Ticket & { key: string; found: Finding['kind'][]; marks: Marks };
const real = JSON.parse(
  readFileSync(new URL('./fixtures/real-tickets.json', import.meta.url), 'utf8'),
) as Real[];

describe('real tickets of our own projects', () => {
  it('are at least 40', () => expect(real.length).toBeGreaterThanOrEqual(40));
  it.each(real.map((ticket) => [ticket.key, ticket] as const))('%s', (_key, ticket) => {
    expect(checkTicket(ticket)?.map((finding) => finding.kind) ?? []).toEqual(ticket.found);
  });

  it('get no more than 1 in 10 findings that the user called wrong, and keep the useful ones', () => {
    const marked = real.flatMap(({ key, found, marks }) =>
      Object.entries(marks).map(([kind, mark]) => ({
        key,
        kind,
        mark,
        found: found.includes(kind as Finding['kind']),
      })),
    );
    expect(marked.filter((one) => one.mark === 'useful' && !one.found)).toEqual([]);
    const said = marked.filter((one) => one.found);
    const wrong = said.filter((one) => one.mark === 'wrong');
    expect(said.length).toBeGreaterThanOrEqual(15);
    expect(wrong.length / said.length).toBeLessThan(0.1);
  });
});

describe('the end of a ticket', () => {
  it('is asked for, with a line to finish', () => {
    expect(check({ description: 'Give people their money back.' })).toEqual([
      {
        kind: 'end',
        title: 'How will you know it’s finished?',
        detail:
          'Add one sentence that anyone can check. For example: “Done when: a customer can download the invoice as a PDF.”',
        add: 'Done when:',
        pieces: [],
        words: [],
      },
    ]);
  });

  it.each([
    clear,
    '**Check:** the tests pass.',
    '- [ ] The customer has the money',
    'The page should show Refunded.',
    'People can’t pay twice.',
    'As a customer, I can see my refund.',
    'A late change returns 409, and the first one stays.',
    'A second refund is refused.',
    'A batch is saved completely or not at all.',
  ])('is there in "%s"', (description) => expect(kinds({ description })).toEqual([]));

  it('isn’t there while the added line is empty, and isn’t added twice', () => {
    for (const description of [
      'Give it back.\n\nDone when:',
      'Give it back.\n\n**Done when:**\n\n',
    ]) {
      const [finding] = check({ description })!;
      expect(finding).toMatchObject({ kind: 'end', add: null, detail: 'Finish “Done when”.' });
    }
    expect(kinds({ description: 'Give it back.\n\nDone when:\n- the money is there' })).toEqual([]);
  });

  it('isn’t found inside another word or in code', () => {
    expect(kinds({ description: 'Look at the checkout and mustard.' })).toEqual(['end']);
    expect(kinds({ description: 'Look at this.\n```\nexpected: 3\n```' })).toEqual(['end']);
  });
});

describe('a bug', () => {
  const bug = { type: 'bug' as const, title: 'The total on the order page is wrong' };

  it('needs steps, and then isn’t asked for an end as well', () => {
    const found = check({ ...bug, description: 'The total is wrong for some people.' })!;
    expect(found).toMatchObject([{ kind: 'steps', add: 'Steps:\nExpected:\nHappened:' }]);
  });

  it('needs no steps once its cause or fix is known', () => {
    for (const description of [
      '**Cause:** the total is rounded twice.',
      'The suggested fix is a newer version.',
    ]) {
      expect(kinds({ ...bug, description }), description).toEqual([]);
    }
    expect(kinds({ ...bug, description: 'It is wrong, and what is the cause?' })).toEqual([
      'steps',
    ]);
  });

  it('is told which of the added lines are still empty', () => {
    expect(check({ ...bug, description: 'Steps:\nExpected:\nHappened:' })).toMatchObject([
      { kind: 'steps', add: null, detail: 'Finish “Steps”, “Expected” and “Happened”.' },
    ]);
    expect(
      check({ ...bug, description: 'Steps: pay twice\nExpected:\nHappened: 0' }),
    ).toMatchObject([{ kind: 'end', add: null, detail: 'Finish “Expected”.' }]);
    expect(kinds({ ...bug, description: 'Steps: pay twice\nExpected: 5\nHappened: 0' })).toEqual(
      [],
    );
  });

  it('isn’t split, because its list is how to see it', () => {
    const description = '1. Open the page\n2. Add an item\n3. Remove it\n\nExpected: 0';
    expect(kinds({ ...bug, description })).toEqual([]);
  });
});

describe('an empty description', () => {
  it.each(['story', 'task'] as const)('gets one hint, in a %s in any language', (type) => {
    for (const title of ['Implement Teams plugin', 'Improve it', 'টিমস প্লাগইন বানান']) {
      expect(check({ type, title, description: ' \n' })).toMatchObject([
        { kind: 'short', title: 'Describe what should happen', add: null },
      ]);
    }
  });
  it('gets the lines to fill in, in a bug', () => {
    for (const title of ['Better total', 'মোট দাম ভুল']) {
      expect(check({ type: 'bug', title, description: '' })).toMatchObject([
        { kind: 'steps', add: 'Steps:\nExpected:\nHappened:' },
      ]);
    }
  });
  it('gets no other hint once that one is dismissed', () => {
    expect(kinds({ title: 'Improve it', description: '' }, ['short'])).toEqual([]);
  });
});

describe('several pieces', () => {
  const list = '- Give the money back\n- Send an email\n- Update the history';

  it('are found in a list of orders', () => {
    expect(check({ description: `Three things to do:\n${list}\n\n${clear}` })).toMatchObject([
      {
        kind: 'pieces',
        title: 'This looks like 3 pieces of work',
        pieces: ['Give the money back', 'Send an email', 'Update the history'],
      },
    ]);
  });

  it('are found in sentences, as in screen 46', () => {
    const description =
      'Customers should get their money back. Show it in the order history, and tell the pharmacy.';
    expect(check({ description })![0]!.pieces).toEqual([
      'Customers should get their money back',
      'Show it in the order history',
      'Tell the pharmacy',
    ]);
  });

  it('are found in what people do with money and news', () => {
    for (const first of ['Refund the money', 'Return the money', 'Give the money back']) {
      const description = `${first} for a cancelled order. Show it on the order page. Inform the pharmacy.`;
      expect(check({ description })!.map((finding) => finding.pieces)).toContainEqual([
        `${first} for a cancelled order`,
        'Show it on the order page',
        'Inform the pharmacy',
      ]);
    }
    // The noun isn't an order.
    const refunds = 'Refunds are slow. Returns take a week. Information is missing.';
    expect(kinds({ description: refunds })).toEqual(['end']);
  });

  it('aren’t a list of things, a list of checks, or a checklist', () => {
    for (const description of [
      `- The total\n- The email\n- The history\n\n${clear}`,
      `Give it back.\n\n**Done when:**\n${list}`,
      `Give it back.\n\n## Check\n\n${list}`,
      list.replaceAll('- ', '- [ ] '),
    ]) {
      expect(kinds({ description }), description).toEqual([]);
    }
  });

  it('are found again after the checks', () => {
    expect(kinds({ description: `**Check:** all pass.\n\n${list}` })).toEqual(['pieces']);
    expect(kinds({ description: `## Check\n- all pass\n\n## Plan\n${list}` })).toEqual(['pieces']);
  });

  it('become titles that Kaj accepts, each once', () => {
    const long = `Show ${'a very long name '.repeat(30)}`;
    const description = `- **Show** \`total\`.\n- show total\n- ${long}\n- Send it\n\n${clear}`;
    const { pieces } = check({ description })![0]!;
    expect(pieces.map((piece) => piece.length <= 255)).toEqual(pieces.map(() => true));
    expect(pieces[0]).toBe('Show total');
    expect(pieces).toHaveLength(3);
    const many = Array.from({ length: 60 }, (_, n) => `- Add part ${n}`).join('\n');
    expect(check({ description: `${many}\n\n${clear}` })![0]!.pieces).toHaveLength(20);
  });
});

describe('words', () => {
  it('that say little are named', () => {
    const found = check({ title: 'Improve the order page', description: `Nicer, etc. ${clear}` })!;
    expect(found).toMatchObject([
      { kind: 'vague', title: '“improve”, “nicer” and “etc” can mean many things' },
    ]);
    expect(kinds({ description: `Rename \`better\` to \`best\`. ${clear}` })).toEqual([]);
  });

  it('are counted with the title', () => {
    expect(kinds({ title: 'Refunds', description: 'Must work' })).toEqual(['short']);
    expect(kinds({ title: 'Pay back orders cancelled in time', description: 'Must work' })).toEqual(
      [],
    );
  });
});

describe('what is said', () => {
  const bad = {
    title: 'Improve it',
    description: 'Show it. Tell us. Send it.',
  };
  it('is at most three things, and not what was dismissed', () => {
    expect(kinds(bad)).toEqual(['end', 'pieces', 'vague']);
    expect(kinds(bad, ['end'])).toEqual(['pieces', 'vague']);
  });

  it('is nothing about epics, subtasks and other scripts', () => {
    expect(check({ type: 'epic' })).toBeNull();
    expect(check({ type: 'subtask' })).toBeNull();
    expect(check({ title: 'অর্ডার পেজ', description: 'আরও ভালো করুন' })).toBeNull();
    // Mixed, with longer words in English. The ones that say what to do aren't.
    const mixed = 'Refund হলে order history তে দেখাতে হবে, যাতে customer আর support এ ফোন না করে।';
    expect(check({ title: 'Order history তে refund দেখানো', description: mixed })).toBeNull();
    // An English ticket about Bangla is still an English one.
    expect(kinds({ description: 'The address কলকাতা is cut off on the slip.' })).toEqual(['end']);
  });

  it('takes no longer for a text made to be slow', () => {
    for (const part of ['\n', ' \n', '**', 'As a ', 'should ', 'Steps:\n', 'Show it, and ', '- ']) {
      const started = performance.now();
      check({ description: part.repeat(50_000 / part.length) });
      expect(performance.now() - started, JSON.stringify(part)).toBeLessThan(250);
    }
  });
});

describe('through the API', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  const path = () => `${world.base}/projects/MED`;
  const ask = async (person: Person = world.developer, body: object = {}) =>
    (
      await person
        .post(`${path()}/ticket-check`, { type: 'task', title: 'Refunds', ...body })
        .expect(200)
    ).body as z.infer<typeof ticketCheck>;

  const unchecked = { checked: false, findings: [], otherLanguage: false, longParagraph: false };

  it('answers, and says when it can’t judge', async () => {
    const answer = await ask(world.developer, { description: 'Pay it back' });
    expect(answer.checked).toBe(true);
    expect(answer.findings.map((finding) => finding.kind)).toEqual(['end', 'short']);
    expect(
      (await ask(world.developer, { description: 'Pay it back', dismissed: ['end'] })).findings,
    ).toHaveLength(1);
    expect(await ask(world.developer, { type: 'epic' })).toEqual(unchecked);
  });

  it('is turned off by a project manager, and history says so', async () => {
    for (const person of [world.viewer, world.developer]) {
      await person.patch(path(), { ticketCheck: false }).expect(403);
    }
    const { body } = await world.manager.patch(path(), { ticketCheck: false }).expect(200);
    expect(body.ticketCheck).toBe(false);
    expect(await ask()).toEqual(unchecked);
    // Saying the same again is no change.
    await world.manager.patch(path(), { ticketCheck: false }).expect(200);
    const history = await world.manager.get(`${path()}/activity`).expect(200);
    const changes = history.body.changes.filter(
      (entry: { action?: string }) => entry.action === 'project.ticket_check',
    );
    expect(changes).toMatchObject([{ oldValue: true, newValue: false }]);
    await world.manager.patch(path(), { name: 'Medicine' }).expect(200);
    expect((await ask()).checked).toBe(false);
    await world.manager.patch(path(), { ticketCheck: true }).expect(200);
    expect((await ask()).checked).toBe(true);
  });
});
