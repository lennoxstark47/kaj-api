import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { readWorkspace, withWorkspace, type Tx } from '../../db/client.js';
import { record } from '../activity.js';
import type { Ctx } from '../context.js';
import { AppError, conflict } from '../errors.js';
import { keyOf } from '../files/attachments.js';
import { fileStorage, readAll } from '../files/storage.js';
import { requirePermission } from '../permissions.js';
import { findProject } from '../projects.js';
import { limits } from '../rate-limit.js';
import {
  formatVersion,
  shape,
  tableNames,
  type Column,
  type ProjectFile,
  type Row,
  type TableName,
} from './shape.js';
import { writeZip, zipBytes, type Entry } from './zip.js';

/* A project as one file, for any other workspace. It leaves out passwords, tokens and connections. */

/** Also the most that can be imported. */
export const mostProjectBytes = 500_000_000;
const deflate = promisify(deflateRaw);

const sqlOf = (name: string, column: Column) => {
  switch (column.kind) {
    case 'claude':
      return `(select k.client_label from access_tokens k where k.id = t.${name}) as ${name}`;
    case 'github':
      return `t.${name} is not null as ${name}`;
    default:
      return `t."${name}"`;
  }
};

async function readTable(tx: Tx, name: TableName, projectId: string): Promise<Row[]> {
  const { rows, columns } = shape[name];
  const wanted = Object.entries(columns)
    .filter(([, column]) => column.kind !== 'left')
    .map(([column, how]) => sqlOf(column, how));
  // Only names from the list above, never anything that a person wrote.
  const [before, ...after] = rows.split('$1');
  const where = after.reduce(
    (all, part) => sql`${all}${projectId}::uuid${sql.raw(part)}`,
    sql.raw(before!),
  );
  const found = await tx.execute<{ row: Row }>(
    sql`select to_jsonb(x) as row from (
      select ${sql.raw(wanted.join(', '))} from ${sql.raw(name)} t where ${where}
      order by t.created_at, t.id) x`,
  );
  return found.rows.map(({ row }) => row);
}

const uuids = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g;

/** Everyone the file names, also those that only its history or a rule does. */
async function readPeople(tx: Tx, tables: ProjectFile['tables']) {
  const ids = new Set<string>();
  for (const name of tableNames) {
    for (const [column, how] of Object.entries(shape[name].columns)) {
      if (how.kind !== 'person' && how.kind !== 'json') continue;
      for (const row of tables[name]) {
        const value = row[column];
        if (value === null) continue;
        const found =
          how.kind === 'person' ? [value as string] : JSON.stringify(value).match(uuids);
        for (const id of found ?? []) ids.add(id);
      }
    }
  }
  const { rows } = await tx.execute<ProjectFile['people'][number]>(
    sql`select u.id, u.name, coalesce(m.placeholder_email, u.email) as email
      from users u join memberships m on m.user_id = u.id
      where u.id = any(${sql.param([...ids])}::uuid[]) order by lower(u.name), u.id`,
  );
  return rows;
}

const nameOfFile = (key: string) =>
  `kaj-${key.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.zip`;

/** The file, ready to be sent. Its attachments are read one at a time while it is. */
export async function exportProject(ctx: Ctx, key: string, withFiles: boolean) {
  const { project, file } = await readWorkspace(ctx, async (tx) => {
    const project = await findProject(tx, ctx, key);
    requirePermission(ctx, 'project.export');
    limits.projectMoves.take(ctx.userId);
    const tables = {} as ProjectFile['tables'];
    for (const name of tableNames) tables[name] = await readTable(tx, name, project.id);
    // Nobody can read these any more, and the export doesn't change that.
    for (const comment of tables.comments) if (comment.deleted_at !== null) comment.body = '';
    const { rows } = await tx.execute<{ now: string }>(sql`select to_jsonb(now()) as now`);
    const file: ProjectFile = {
      kaj: 'project',
      version: formatVersion,
      exported_at: rows[0]!.now,
      files_included: withFiles,
      people: await readPeople(tx, tables),
      tables,
    };
    return { project, file };
  });

  const attached = withFiles ? file.tables.attachments : [];
  const storage = fileStorage();
  if (attached.length > 0 && !storage) {
    throw conflict('files_off', 'Files are not set up in Kaj any more. Export without them.');
  }
  const json = Buffer.from(JSON.stringify(file));
  const packed = await deflate(json);
  const sizes = [
    { name: 'project.json', bytes: packed.length },
    ...attached.map((row) => ({ name: `files/${String(row.id)}`, bytes: Number(row.bytes) })),
  ];
  const bytes = zipBytes(sizes);
  if (bytes > mostProjectBytes) {
    throw new AppError(
      413,
      'too_large',
      withFiles
        ? `With its files, this project is larger than ${mostProjectBytes / 1_000_000} MB. Export it without them.`
        : `This project is larger than ${mostProjectBytes / 1_000_000} MB.`,
    );
  }
  await withWorkspace(ctx, (tx) =>
    record(tx, ctx, {
      projectId: project.id,
      action: 'project.exported',
      newValue: { files: withFiles },
    }),
  );

  async function* entries(): AsyncGenerator<Entry> {
    yield { name: 'project.json', bytes: packed, expanded: json.length, crc: crc32(json) };
    for (const row of attached) {
      const id = String(row.id);
      const content = await readAll(
        await storage!.read(keyOf({ workspaceId: ctx.workspaceId, id })),
      );
      if (content.length !== row.bytes) throw new Error('A stored file has another size');
      yield { name: `files/${id}`, bytes: content };
    }
  }
  return { name: nameOfFile(project.key), bytes, read: () => writeZip(entries()) };
}
export type Download = Awaited<ReturnType<typeof exportProject>>;
