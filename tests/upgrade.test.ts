import { mkdtemp, cp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { bootstrap } from '../src/db/bootstrap.js';
import { runMigrations } from '../src/db/migrate.js';

/**
 * A database that was last migrated in phase 6, upgraded to phase 7. It keeps its own database on
 * the test cluster, because the shared one is already at the newest migration.
 */
const source = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const databaseName = 'kaj_upgrade';
const lastPhase6 = 11;

const urlFor = (base: string) => {
  const url = new URL(base);
  url.pathname = `/${databaseName}`;
  return url.toString();
};

let folder: string;
let owner: pg.Client;
let urls: { superuser: string; owner: string; app: string };
const ids: Record<string, string> = {};

const run = (text: string, values: unknown[] = []) => owner.query(text, values);
const rows = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await owner.query<T>(text, values)).rows;

beforeAll(async () => {
  const given = inject('db');
  const superuser = new pg.Client({ connectionString: given.superuser });
  await superuser.connect();
  await superuser.query(`drop database if exists ${databaseName}`);
  await superuser.query(`create database ${databaseName}`);
  await superuser.end();

  urls = {
    superuser: urlFor(given.superuser),
    owner: urlFor(given.owner),
    app: urlFor(given.app),
  };
  await bootstrap(urls.superuser, urls.owner, urls.app);

  // Only the migrations phase 6 had.
  folder = await mkdtemp(join(tmpdir(), 'kaj-phase6-'));
  await cp(source, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const later = journal.entries.filter((entry) => entry.idx > lastPhase6);
  journal.entries = journal.entries.filter((entry) => entry.idx <= lastPhase6);
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
  for (const entry of later) await rm(join(folder, `${entry.tag}.sql`), { force: true });
  expect(later.length).toBeGreaterThan(0);

  const first = new pg.Client({ connectionString: urls.owner });
  await first.connect();
  await migrate(drizzle(first), { migrationsFolder: folder });
  await first.end();

  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
}, 120_000);

afterAll(async () => {
  await owner?.end();
  if (folder) await rm(folder, { recursive: true, force: true });
  const given = inject('db');
  const superuser = new pg.Client({ connectionString: given.superuser });
  await superuser.connect();
  await superuser.query(`drop database if exists ${databaseName} with (force)`);
  await superuser.end();
});

describe('a phase 6 database', () => {
  it('has no board columns yet', async () => {
    const [table] = await rows<{ n: string }>(
      `select count(*)::text as n from information_schema.tables
       where table_schema = 'public' and table_name = 'board_columns'`,
    );
    expect(table!.n).toBe('0');
  });

  it('keeps its data, and every board looks the same as before', async () => {
    // Arrange: two workspaces, three projects, and issues in each status.
    for (const [slug, name] of [
      ['shebok', 'Shebok Health'],
      ['other', 'Other Company'],
    ] as const) {
      const [workspace] = await rows<{ id: string }>(
        'insert into workspaces (slug, name) values ($1, $2) returning id',
        [slug, name],
      );
      ids[slug] = workspace!.id;
    }
    const [person] = await rows<{ id: string }>(
      `insert into users (email, name, password_hash) values ('a@example.com', 'Priya Sen', 'x')
       returning id`,
    );
    const personId = person!.id;
    for (const workspaceId of Object.values(ids)) {
      await run(`insert into memberships (workspace_id, user_id, role) values ($1, $2, 'admin')`, [
        workspaceId,
        personId,
      ]);
    }

    const projects: { id: string; key: string; workspace: string }[] = [];
    const wanted: Record<string, [string, string][]> = {
      // The four Kaj has always made.
      MED: [
        ['To do', 'todo'],
        ['In progress', 'active'],
        ['In review', 'active'],
        ['Done', 'done'],
      ],
      // Positions with gaps, to show the order is what matters, not the number.
      PHR: [
        ['Waiting', 'todo'],
        ['Building', 'active'],
        ['Shipped', 'done'],
      ],
      // Two statuses that differ only in their capitals. Nothing should have made these.
      RID: [
        ['To do', 'todo'],
        ['TO DO', 'todo'],
        ['to do', 'todo'],
        ['Done', 'done'],
      ],
    };
    const positions: Record<string, number[]> = {
      MED: [0, 1, 2, 3],
      PHR: [0, 5, 9],
      RID: [0, 1, 2, 3],
    };
    for (const [key, list] of Object.entries(wanted)) {
      const workspaceId = key === 'RID' ? ids.other! : ids.shebok!;
      const [project] = await rows<{ id: string }>(
        `insert into projects (workspace_id, key, name, lead_id) values ($1, $2, $3, $4) returning id`,
        [workspaceId, key, `Project ${key}`, personId],
      );
      projects.push({ id: project!.id, key, workspace: workspaceId });
      for (const [index, [name, category]] of list.entries()) {
        const [status] = await rows<{ id: string }>(
          `insert into statuses (workspace_id, project_id, name, category, position)
           values ($1, $2, $3, $4, $5) returning id`,
          [workspaceId, project!.id, name, category, positions[key]![index]],
        );
        await run(
          `insert into issues (workspace_id, project_id, number, type, title, status_id,
             reporter_id, priority, rank)
           values ($1, $2, $3, 'task', $4, $5, $6, 'medium', $7)`,
          [
            workspaceId,
            project!.id,
            index + 1,
            `${key} issue in ${name}`,
            status!.id,
            personId,
            `a${index}`,
          ],
        );
      }
      await run('update projects set next_issue_number = $1 where id = $2', [
        list.length + 1,
        project!.id,
      ]);
    }

    const before = await rows<{ key: string; name: string; position: number; issues: string }>(
      `select p.key, s.name, s.position,
         (select count(*)::text from issues i where i.status_id = s.id) as issues
       from statuses s join projects p on p.id = s.project_id
       order by p.key, s.position, s.id`,
    );
    expect(before).toHaveLength(11);

    // Act: the upgrade a customer runs.
    await runMigrations(urls.owner, urls.app);

    // Assert: nothing was lost.
    const after = await rows<{ key: string; name: string; position: number; issues: string }>(
      `select p.key, s.name, s.position,
         (select count(*)::text from issues i where i.status_id = s.id) as issues
       from statuses s join projects p on p.id = s.project_id
       order by p.key, s.position, s.id`,
    );
    expect(after.map((row) => [row.key, row.position, row.issues])).toEqual(
      before.map((row) => [row.key, row.position, row.issues]),
    );
    const [counts] = await rows<{ issues: string; statuses: string }>(
      `select (select count(*)::text from issues) as issues,
              (select count(*)::text from statuses) as statuses`,
    );
    expect(counts).toEqual({ issues: '11', statuses: '11' });

    // Every status is on the board, in a column of its own, with the same name and order.
    const board = await rows<{
      key: string;
      status: string;
      column: string;
      place: number;
      min: number | null;
      max: number | null;
    }>(
      `select p.key, s.name as status, c.name as "column", c.position as place,
         c.min_cards as min, c.max_cards as max
       from statuses s
       join projects p on p.id = s.project_id
       join board_columns c on c.id = s.column_id and c.project_id = s.project_id
       order by p.key, s.position, s.id`,
    );
    expect(board).toHaveLength(11);
    expect(board.every((row) => row.status === row.column)).toBe(true);
    expect(board.every((row) => row.min === null && row.max === null)).toBe(true);
    expect(board.filter((row) => row.key === 'MED').map((row) => [row.column, row.place])).toEqual([
      ['To do', 0],
      ['In progress', 1],
      ['In review', 2],
      ['Done', 3],
    ]);
    // Gaps in the old positions become 0, 1, 2 on the board, in the same order.
    expect(board.filter((row) => row.key === 'PHR').map((row) => [row.column, row.place])).toEqual([
      ['Waiting', 0],
      ['Building', 1],
      ['Shipped', 2],
    ]);
    const [orphans] = await rows<{ n: string }>(
      'select count(*)::text as n from statuses where column_id is null',
    );
    expect(orphans!.n).toBe('0');

    // Statuses that shared a name were renamed, keeping the first, and the issues stayed put.
    const rid = after.filter((row) => row.key === 'RID').map((row) => row.name);
    expect(rid).toEqual(['To do', 'TO DO 2', 'to do 3', 'Done']);
    expect(new Set(rid.map((name) => name.toLowerCase())).size).toBe(4);
    const kept = await rows<{ title: string; name: string }>(
      `select i.title, s.name from issues i join statuses s on s.id = i.status_id
       join projects p on p.id = i.project_id where p.key = 'RID' order by i.number`,
    );
    expect(kept.map((row) => row.title)).toEqual([
      'RID issue in To do',
      'RID issue in TO DO',
      'RID issue in to do',
      'RID issue in Done',
    ]);
    expect(kept.map((row) => row.name)).toEqual(['To do', 'TO DO 2', 'to do 3', 'Done']);

    // Columns never cross a project, and each project got its own.
    const [crossed] = await rows<{ n: string }>(
      `select count(*)::text as n from statuses s
       join board_columns c on c.id = s.column_id where c.project_id <> s.project_id`,
    );
    expect(crossed!.n).toBe('0');
    const perProject = await rows<{ key: string; n: string }>(
      `select p.key, count(*)::text as n from board_columns c join projects p on p.id = c.project_id
       group by p.key order by p.key`,
    );
    expect(perProject).toEqual([
      { key: 'MED', n: '4' },
      { key: 'PHR', n: '3' },
      { key: 'RID', n: '4' },
    ]);

    // A project that changes nothing starts at settings version 1.
    const versions = await rows<{ settings_version: number }>(
      'select settings_version from projects',
    );
    expect(versions.map((row) => row.settings_version)).toEqual([1, 1, 1]);

    // Every project that was there keeps an open workflow, so moves behave as they did.
    const workflows = await rows<{ workflow: string }>('select workflow from projects');
    expect(workflows.map((row) => row.workflow)).toEqual(['open', 'open', 'open']);
    const moves = await rows<{ n: string }>('select count(*) n from workflow_transitions');
    expect(Number(moves[0]!.n)).toBe(0);

    // Nothing was ever drawn, so no status has a place on the canvas.
    const [placed] = await rows<{ n: string }>(
      `select count(*)::text as n from statuses where canvas_x is not null or canvas_y is not null`,
    );
    expect(placed!.n).toBe('0');
  }, 120_000);

  it('refuses a move whose two ends are in different projects', async () => {
    const [med] = await rows<{ id: string; workspace_id: string }>(
      `select id, workspace_id from projects where key = 'MED'`,
    );
    const [mine] = await rows<{ id: string }>(
      'select id from statuses where project_id = $1 order by position limit 1',
      [med!.id],
    );
    const [theirs] = await rows<{ id: string }>(
      'select id from statuses where project_id <> $1 order by position limit 1',
      [med!.id],
    );
    await expect(
      run(
        `insert into workflow_transitions (workspace_id, project_id, from_status_id, to_status_id)
         values ($1, $2, $3, $4)`,
        [med!.workspace_id, med!.id, mine!.id, theirs!.id],
      ),
    ).rejects.toThrow(/workflow_transitions_to/);
  });

  it('refuses the same move twice, and the same any-status move twice', async () => {
    const [med] = await rows<{ id: string; workspace_id: string }>(
      `select id, workspace_id from projects where key = 'MED'`,
    );
    const statusRows = await rows<{ id: string }>(
      'select id from statuses where project_id = $1 order by position',
      [med!.id],
    );
    const [from, to] = [statusRows[0]!.id, statusRows[1]!.id];
    const add = (fromId: string | null) =>
      run(
        `insert into workflow_transitions (workspace_id, project_id, from_status_id, to_status_id)
         values ($1, $2, $3, $4) returning name`,
        [med!.workspace_id, med!.id, fromId, to],
      );
    // A move needs no name.
    expect((await add(from)).rows).toEqual([{ name: null }]);
    await expect(add(from)).rejects.toThrow(/workflow_transitions_pair/);
    await add(null);
    await expect(add(null)).rejects.toThrow(/workflow_transitions_any/);
  });

  it('refuses half a place on the canvas, and takes a whole one or none', async () => {
    const [status] = await rows<{ id: string }>(
      `select s.id from statuses s join projects p on p.id = s.project_id
       where p.key = 'MED' order by s.position limit 1`,
    );
    const place = (x: number | null, y: number | null) =>
      run('update statuses set canvas_x = $1, canvas_y = $2 where id = $3', [x, y, status!.id]);
    await expect(place(40, null)).rejects.toThrow(/statuses_canvas/);
    await expect(place(null, 40)).rejects.toThrow(/statuses_canvas/);
    await place(40, -80);
    await place(null, null);
  });

  it('refuses two statuses with one name afterwards', async () => {
    const [project] = await rows<{ id: string; workspace_id: string }>(
      `select id, workspace_id from projects where key = 'MED'`,
    );
    await expect(
      run(
        `insert into statuses (workspace_id, project_id, name, category, position)
         values ($1, $2, 'in PROGRESS', 'active', 9)`,
        [project!.workspace_id, project!.id],
      ),
    ).rejects.toThrow(/statuses_project_name/);
  });

  it('refuses a column whose smallest is above its largest', async () => {
    const [project] = await rows<{ id: string; workspace_id: string }>(
      `select id, workspace_id from projects where key = 'MED'`,
    );
    await expect(
      run(
        `insert into board_columns (workspace_id, project_id, name, position, min_cards, max_cards)
         values ($1, $2, 'Too tight', 9, 5, 3)`,
        [project!.workspace_id, project!.id],
      ),
    ).rejects.toThrow(/board_columns_limits/);
  });

  it('refuses a status whose column belongs to another project', async () => {
    const [med] = await rows<{ id: string; workspace_id: string }>(
      `select id, workspace_id from projects where key = 'MED'`,
    );
    const [elsewhere] = await rows<{ id: string }>(
      `select c.id from board_columns c join projects p on p.id = c.project_id where p.key = 'PHR'
       limit 1`,
    );
    await expect(
      run(
        `insert into statuses (workspace_id, project_id, name, category, position, column_id)
         values ($1, $2, 'Borrowed', 'active', 9, $3)`,
        [med!.workspace_id, med!.id, elsewhere!.id],
      ),
    ).rejects.toThrow(/statuses_column/);
  });
});
