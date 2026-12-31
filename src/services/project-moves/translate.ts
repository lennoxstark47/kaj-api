import { createHash } from 'node:crypto';
import {
  shape,
  tableNames,
  type Column,
  type ProjectFile,
  type Row,
  type TableName,
} from './shape.js';
import { DamagedFile } from './zip.js';

/*
 * Turns the rows of a file into rows of this workspace. Every id is replaced, so that a project can be
 * imported next to the one it came from, and so that a file can never name a row that it doesn't hold.
 */

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const filesInText = /kajfile:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})/gi;

/** The same answer each time, so that an import that is tried again writes over what it began. */
export const newIds = (importId: string) => (old: string) => {
  const hash = createHash('sha256').update(`${importId}/${old.toLowerCase()}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

export type Here = {
  importId: string;
  workspaceId: string;
  key: string;
  /** From the id in the file to the person or placeholder here. */
  people: Map<string, string>;
  /** Repositories and pull requests that are here already. */
  known: Map<string, string>;
  /** The installation that stands for GitHub wherever it came from. */
  githubId: string | null;
};
export type NeededToken = { id: string; userId: string; label: string };

/** Who a change through Claude was for, by table. */
const whose: Partial<Record<TableName, string>> = {
  comments: 'author_id',
  time_entries: 'user_id',
  activity: 'actor_id',
};

export function translate(file: ProjectFile, here: Here) {
  const newId = newIds(here.importId);
  const { tables } = file;
  const idOf = (old: string) => here.known.get(old) ?? newId(old);
  const there = Object.fromEntries(
    tableNames.map((name) => [name, new Set(tables[name].map((row) => row.id))]),
  ) as Record<TableName, Set<unknown>>;
  const personOf = (old: string) => {
    const person = here.people.get(old);
    if (!person) throw new DamagedFile('someone in it is missing');
    return person;
  };

  const oldKey = tables.projects[0]!.key as string;
  const numbers = new Set(tables.issues.map((issue) => String(issue.number)));
  // Not inside an address or the name of a branch, which still belong to the old project.
  const mentions = new RegExp(`(?<![\\w/.#-])${oldKey}-(\\d+)(?![\\w/-])`, 'g');
  const inWords = (text: string) => {
    const moved = text.replace(filesInText, (_all, id: string) => `kajfile:${idOf(id)}`);
    if (oldKey === here.key) return moved;
    return moved.replace(mentions, (all, number: string) =>
      numbers.has(number) ? `${here.key}-${number}` : all,
    );
  };
  const inJson = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return uuid.test(value) ? (here.people.get(value) ?? idOf(value)) : inWords(value);
    }
    if (Array.isArray(value)) return value.map(inJson);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, inside]) => [name, inJson(inside)]),
    );
  };

  const tokens = new Map<string, NeededToken>();
  const tokenFor = (name: TableName, row: Row, label: string) => {
    const userId = personOf(row[whose[name]!] as string);
    const id = newId(`${userId}/${label}`);
    tokens.set(id, { id, userId, label });
    return id;
  };

  const one = (name: TableName, column: Column, value: unknown, row: Row): unknown => {
    switch (column.kind) {
      case 'keep':
        return value;
      case 'id':
      case 'group':
        return idOf(value as string);
      case 'link':
        if (value === null) return null;
        if (!there[column.to].has(value)) throw new DamagedFile('a part of it is missing');
        return idOf(value as string);
      case 'person':
        return value === null ? null : personOf(value as string);
      case 'claude':
        return value === null ? null : tokenFor(name, row, value as string);
      case 'github':
        return value ? here.githubId : null;
      case 'words':
        return inWords(value as string);
      case 'json': {
        const read = column.check.safeParse(inJson(value));
        if (!read.success) throw new DamagedFile('a rule in it has something Kaj does not know');
        return read.data;
      }
      case 'left':
        return undefined;
    }
  };

  const rows = {} as Record<TableName, Row[]>;
  for (const name of tableNames) {
    const columns = Object.entries(shape[name].columns).filter(([, how]) => how.kind !== 'left');
    rows[name] = tables[name]
      // One that is here already stays as it is.
      .filter((row) => !here.known.has(row.id as string))
      .map((row) => ({
        workspace_id: here.workspaceId,
        ...Object.fromEntries(
          columns.map(([column, how]) => [column, one(name, how, row[column], row)]),
        ),
      }));
  }
  // What belongs to a pull request that is here already is here too.
  for (const name of ['pull_request_commits', 'pull_request_tries'] as const) {
    const known = new Set(here.known.values());
    rows[name] = rows[name].filter((row) => !known.has(row.pull_request_id as string));
  }
  return { rows, tokens: [...tokens.values()] };
}
