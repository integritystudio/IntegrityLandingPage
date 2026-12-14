/**
 * The tables, columns and unique constraints the migrations define, read from
 * `supabase/migrations/*.sql` in order, so the fake backend answers as the real schema does
 * and has no hand-kept copy of it to drift.
 *
 * Reads only what those files use: `create table`, `alter table … add/drop/rename column`,
 * inline and table-level `unique` / `primary key`, and `create unique index`, whose `where`
 * may be `<col> is null` or `(<col> = '<value>'::<type>)`. A partial index with any other
 * predicate throws when a row is checked against it, never silently passes.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Row = Record<string, unknown>;

export interface UniqueConstraint {
  name: string;
  columns: string[];
  /** For a partial index: whether a row is covered by it. */
  covers: (row: Row) => boolean;
}

export interface TableSchema {
  columns: string[];
  uniques: UniqueConstraint[];
}

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');
const NON_COLUMN_ENTRIES = new Set(['constraint', 'primary', 'unique', 'foreign', 'check', 'exclude', 'like']);
const IDENT = String.raw`"?(\w+)"?`;
const TABLE_NAME = String.raw`(?:public\.)?${IDENT}`;

const stripComments = (sql: string) => sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const columnList = (list: string) => list.split(',').map((c) => c.trim().replace(/"/g, ''));

/** Split a create table body on its top-level commas. */
function topLevelEntries(body: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of body) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      entries.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current.trim());
  return entries;
}

function predicate(indexName: string, where: string | undefined): (row: Row) => boolean {
  if (!where) return () => true;
  const text = where.trim().replace(/^\((.*)\)$/s, '$1').trim();
  const isNull = text.match(new RegExp(String.raw`^${IDENT}\s+is\s+null$`, 'i'));
  if (isNull) return (row) => row[isNull[1]] == null;
  const equals = text.match(new RegExp(String.raw`^${IDENT}\s*=\s*'([^']*)'(?:::[\w.]+)?$`, 'i'));
  if (equals) return (row) => row[equals[1]] === equals[2];
  return () => {
    throw new Error(`migration-schema: unsupported predicate on ${indexName}: ${where}`);
  };
}

function loadSchema(): Map<string, TableSchema> {
  const tables = new Map<string, TableSchema>();
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    for (const raw of stripComments(readFileSync(join(MIGRATIONS_DIR, file), 'utf8')).split(';')) {
      const statement = raw.trim();

      const create = statement.match(new RegExp(String.raw`^create\s+table\s+(?:if\s+not\s+exists\s+)?${TABLE_NAME}\s*\(([\s\S]*)\)`, 'i'));
      if (create) {
        const [, table, body] = create;
        if (tables.has(table)) continue;
        const schema: TableSchema = { columns: [], uniques: [] };
        for (const entry of topLevelEntries(body)) {
          const words = entry.split(/\s+/);
          const first = words[0].toLowerCase();
          const keyed = entry.match(new RegExp(String.raw`^(?:constraint\s+${IDENT}\s+)?(unique|primary\s+key)\s*\(([^)]*)\)`, 'i'));
          if (keyed) {
            const [, name, kind, list] = keyed;
            const columns = columnList(list);
            const suffix = /primary/i.test(kind) ? 'pkey' : `${columns.join('_')}_key`;
            schema.uniques.push({ name: name ?? `${table}_${suffix}`, columns, covers: () => true });
            continue;
          }
          if (NON_COLUMN_ENTRIES.has(first)) continue;
          const column = words[0].replace(/"/g, '');
          schema.columns.push(column);
          if (/\bprimary\s+key\b/i.test(entry)) schema.uniques.push({ name: `${table}_pkey`, columns: [column], covers: () => true });
          else if (/\bunique\b/i.test(entry)) schema.uniques.push({ name: `${table}_${column}_key`, columns: [column], covers: () => true });
        }
        tables.set(table, schema);
        continue;
      }

      const alter = statement.match(new RegExp(String.raw`^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${TABLE_NAME}\s+([\s\S]*)$`, 'i'));
      const altered = alter && tables.get(alter[1]);
      if (alter && altered) {
        const actions = alter[2];
        for (const [, column] of actions.matchAll(new RegExp(String.raw`add\s+column\s+(?:if\s+not\s+exists\s+)?${IDENT}`, 'gi'))) {
          if (!altered.columns.includes(column)) altered.columns.push(column);
        }
        for (const [, column] of actions.matchAll(new RegExp(String.raw`drop\s+column\s+(?:if\s+exists\s+)?${IDENT}`, 'gi'))) {
          altered.columns = altered.columns.filter((c) => c !== column);
        }
        for (const [, from, to] of actions.matchAll(new RegExp(String.raw`rename\s+column\s+${IDENT}\s+to\s+${IDENT}`, 'gi'))) {
          altered.columns = altered.columns.map((c) => (c === from ? to : c));
        }
        for (const [, name, list] of actions.matchAll(new RegExp(String.raw`add\s+constraint\s+${IDENT}\s+unique\s*\(([^)]*)\)`, 'gi'))) {
          altered.uniques.push({ name, columns: columnList(list), covers: () => true });
        }
        continue;
      }

      const index = statement.match(new RegExp(String.raw`^create\s+unique\s+index\s+(?:if\s+not\s+exists\s+)?${IDENT}\s+on\s+${TABLE_NAME}\s+(?:using\s+\w+\s*)?\(([^)]*)\)(?:\s+where\s+([\s\S]+))?$`, 'i'));
      const indexed = index && tables.get(index[2]);
      if (index && indexed) {
        const [, name, , list, where] = index;
        indexed.uniques.push({ name, columns: columnList(list), covers: predicate(name, where) });
      }
    }
  }
  return tables;
}

export const MIGRATION_SCHEMA: ReadonlyMap<string, TableSchema> = loadSchema();

/** The table's schema; throws for a table no migration creates. */
export function tableSchema(table: string): TableSchema {
  const schema = MIGRATION_SCHEMA.get(table);
  if (!schema) throw new Error(`migration-schema: no migration creates table ${table}`);
  return schema;
}
