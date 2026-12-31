import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';
import type { ImportSummary } from './kinds.js';
import { formatVersion, projectFile, type ProjectFile } from './shape.js';
import { DamagedFile, readZip } from './zip.js';

const inflate = promisify(inflateRaw);
/** Of the part that isn't attachments. A project of 10,000 issues has about 40 MB. */
const mostPacked = 60_000_000;
const mostExpanded = 200_000_000;
const mostAttached = 200_000_000;

/** Made by a Kaj that knows more than this one. */
export class NewerFile extends Error {}

/** Reads the project, and then the files that were attached to it, if they are wanted. */
export async function openProjectFile(chunks: AsyncIterable<Uint8Array>) {
  const entries = readZip(chunks, (name) => (name === 'project.json' ? mostPacked : mostAttached));
  const first = await entries.next();
  if (first.done || first.value.name !== 'project.json' || !first.value.deflated) {
    await entries.return(undefined);
    throw new DamagedFile('this is not a project file');
  }
  let file: ProjectFile;
  try {
    file = await parse(first.value);
  } catch (error) {
    await entries.return(undefined);
    throw error;
  }
  return { file, attached: entries, close: () => entries.return(undefined) };
}

async function parse({ bytes, crc }: { bytes: Buffer; crc: number }) {
  let raw: unknown;
  try {
    const json = await inflate(bytes, { maxOutputLength: mostExpanded });
    if (crc32(json) !== crc) throw new Error('changed');
    raw = JSON.parse(json.toString());
  } catch {
    throw new DamagedFile('its contents changed');
  }
  const head = raw as { kaj?: unknown; version?: unknown } | null;
  if (head?.kaj !== 'project') throw new DamagedFile('this is not a project file');
  if (typeof head.version === 'number' && head.version > formatVersion) throw new NewerFile();
  const read = projectFile.safeParse(raw);
  if (!read.success) {
    // The place, never the value: it can be anything that people wrote.
    throw new DamagedFile(`something is wrong in ${read.error.issues[0]!.path.join('.')}`);
  }
  check(read.data);
  return read.data;
}

/** What the database doesn't check by itself. */
function check({ tables }: ProjectFile) {
  if (tables.projects.length !== 1) throw new DamagedFile('it must have one project');
  if (tables.statuses.length === 0) throw new DamagedFile('it has no statuses');
  const types = new Map(tables.issues.map((issue) => [issue.id, issue.type]));
  for (const { type, parent_id: parent } of tables.issues) {
    if (parent === null) continue;
    const above = types.get(parent);
    const fits = type === 'subtask' ? above !== 'epic' && above !== 'subtask' : above === 'epic';
    if (!above || !fits) throw new DamagedFile('an issue is in the wrong place');
  }
}

export function summarise({ tables, people, ...file }: ProjectFile): ImportSummary {
  const [project] = tables.projects;
  const { attachments } = tables;
  const assigned = new Map<unknown, number>();
  for (const { assignee_id: id } of tables.issues) assigned.set(id, (assigned.get(id) ?? 0) + 1);
  return {
    name: project!.name as string,
    key: project!.key as string,
    exportedAt: new Date(file.exported_at).toISOString(),
    counts: {
      issues: tables.issues.length,
      comments: tables.comments.filter((row) => row.deleted_at === null).length,
      sprints: tables.sprints.length,
      timeEntries: tables.time_entries.filter((row) => row.removed_at === null).length,
      rules: tables.automation_rules.filter((row) => row.removed_at === null).length,
      pullRequests: tables.pull_requests.length,
    },
    files: file.files_included
      ? {
          count: attachments.length,
          bytes: attachments.reduce((sum, row) => sum + Number(row.bytes), 0),
        }
      : { count: 0, bytes: 0 },
    filesNotExported: file.files_included ? 0 : attachments.length,
    leadId: project!.lead_id as string,
    people: people.map((person) => ({ ...person, issues: assigned.get(person.id) ?? 0 })),
  };
}
