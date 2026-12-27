/**
 * What BetaNYC's local tables other than spending share (#77): how a table describes its filters,
 * its kinds of record and its groups, and the SQL made from that. Each table's own description is
 * in its file (src/local-contracts.ts); opening files and running SQL is src/local-store.ts.
 *
 * Filters come in as the same Criteria an API request is built from. A value the copy does not
 * have (an unknown code, say) is a NotInCopyError, so the caller can ask the live API: it is never
 * answered with "no records", and a filter is never dropped.
 */
import type { Criteria } from "./checkbook.js";
import type { LocalQuery, LocalRow, LocalStore, LocalTable, LocalTableSpec } from "./local-store.js";

/** Days after which an answer says the copy is old. */
export const LOCAL_OLD_AFTER_DAYS = 14;

/** A filter value that cannot be right on either side. The message says what to send. */
export class BadFilterError extends Error {}
/** A filter this copy has no answer for, though the live API may. */
export class NotInCopyError extends Error {
  /** `advice` is what to do instead when only the copy can answer. */
  constructor(message: string, readonly advice = "Leave that filter out, or use search_spending to list the checks.") {
    super(message);
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export function realDate(s: string): string {
  if (!DATE.test(s) || new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) !== s) {
    throw new BadFilterError(`"${s.slice(0, 40)}" is not a real date. Write dates as YYYY-MM-DD, for example 2025-07-01.`);
  }
  return s;
}
export function amount(s: string): string {
  if (Math.abs(Number(s)) >= 1e13) throw new BadFilterError("amount_min and amount_max must be ordinary dollar amounts.");
  // Not rounded: a rounded limit would let in records outside the one asked for.
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new BadFilterError("amount_min and amount_max must be in whole cents, for example 100 or 99.95.");
  return s;
}
/** The City's fiscal year of a day or month: July 2024 is in fiscal year 2025. */
export const fiscalYearOf = (day: string) => Number(day.slice(0, 4)) + (Number(day.slice(5, 7)) >= 7 ? 1 : 0);

/** Whole days from the copy's date to now. */
export function copyAgeDays(table: LocalTable, now: Date = new Date()): number {
  return Math.floor((now.getTime() - Date.parse(`${table.dataDate}T00:00:00Z`)) / 86_400_000);
}

/** What a filter needs to write its SQL: `p` adds a value and returns its place ($1, $2, …). */
interface Sql {
  p: (value: string) => string;
  table: LocalTable;
  /** The names (and codes) the copy has for a column listed in the table's `lookups`. */
  lookup: (column: string) => readonly { name: string | null; code: string | null }[];
}
export type Filter = (c: Criteria, sql: Sql) => string;

export interface CopyTable {
  spec: LocalTableSpec;
  /** Its id in DATA-SOURCES.json. */
  source: string;
  /** What it holds, as it reads after "BetaNYC's copy of": "Checkbook NYC's city contracts". */
  title: string;
  /** What one record is, and what the file does not say. One or two sentences. "{years}" is the
   * first and last value of `years`, a column in the table's lookups. */
  note: string;
  years?: string;
  /** What BetaNYC did to the data, for the Source line. */
  changes: string;
  /** By API criterion name. */
  filters: Readonly<Record<string, Filter>>;
  /** Rows no answer uses. */
  leaveOut?: string;
  /** What group_by can name: the SQL, and whether groups go by time. */
  groups: Readonly<Record<string, { sql: string; byTime?: boolean }>>;
}

/** The spec's facts for `lookups`: each column's names, with their codes where the file has them. */
export const lookupFacts = (lookups: Readonly<Record<string, string | null>>): LocalQuery[] => [
  { sql: Object.entries(lookups).map(([column, code]) => `select distinct '${column}' k, ${column}::varchar n, ${code ?? "null::varchar"} c from t`).join(" union all ") },
];

export const contains = (column: string): Filter => (c, { p }) => `contains(upper(${column}), upper(${p(c.value ?? "")}))`;
export const exact = (column: string): Filter => (c, { p }) => `${column} = ${p(c.value ?? "")}`;
/** Any case, the whole value. */
export const sameText = (column: string): Filter => (c, { p }) => `upper(${column}) = upper(${p(c.value ?? "")})`;
/** A code the copy knows, or a name written in full. */
export const codeOrName = (column: string, codeColumn: string | null, what: string): Filter => (c, { p, lookup }) => {
  const v = c.value ?? "";
  const known = lookup(column);
  if (codeColumn && known.some((k) => k.code === v)) return `${codeColumn} = ${p(v)}`;
  if (known.some((k) => k.name?.toUpperCase() === v.toUpperCase())) return `upper(${column}) = upper(${p(v)})`;
  throw new NotInCopyError(
    `BetaNYC's copy has no ${what} "${v.slice(0, 60)}"`,
    `Write the ${what} ${codeColumn ? "code, or its name" : "name"} as the records show it, or leave it out and group by it to see them all.`
  );
};
/** A year the file has. One it lacks is the live API's. */
export const yearIn = (column: string, what = "fiscal_year"): Filter => (c, { p, lookup }) => {
  const v = c.value ?? "";
  if (!/^\d{4}$/.test(v)) throw new BadFilterError(`${what} must be a 4-digit year, for example "2025".`);
  const years = lookup(column).map((k) => k.name ?? "").sort();
  if (!years.includes(v)) throw new NotInCopyError(`BetaNYC's copy does not cover year ${v}`, `It has ${years[0]} to ${years.at(-1)}.`);
  return `${column} = ${p(v)}::smallint`;
};
/** A word or phrase in any of these columns, in any case. */
export const containsAny = (...columns: string[]): Filter => (c, { p }) => {
  const v = p(c.value ?? "");
  return `(${columns.map((k) => `contains(upper(coalesce(${k}, '')), upper(${v}))`).join(" or ")})`;
};
/** Both ends included. `past`: such a day cannot be after the download, so newer ones are the live API's. */
export const days = (column: string, what: string, past = false): Filter => (c, { p, table }) => {
  const [from, to] = [realDate(c.start ?? ""), realDate(c.end ?? "")];
  if (from > to) throw new BadFilterError(`${what}_from is after ${what}_to. Swap them.`);
  if (past && from > table.dataDate) throw new NotInCopyError(`BetaNYC's copy was downloaded on ${table.dataDate}, before those dates`, "Ask about earlier dates.");
  return `${column} between ${p(from)}::date and ${p(to)}::date`;
};
export const amounts = (column: string): Filter => (c, { p }) => {
  const [from, to] = [amount(c.start ?? ""), amount(c.end ?? "")];
  if (Number(from) > Number(to)) throw new BadFilterError("amount_min is more than amount_max. When left out, amount_min is 0 and amount_max is 99,999,999,999.");
  return `${column} between ${p(from)}::decimal(18,2) and ${p(to)}::decimal(18,2)`;
};
/** A year the file does not have, worked out by BetaNYC from a date: `sql` is that year. */
export const yearFrom = (sql: string, yearOf: (day: string) => number): Filter => (c, { p, table }) => {
  const v = c.value ?? "";
  if (!/^\d{4}$/.test(v)) throw new BadFilterError('fiscal_year must be a 4-digit year, for example "2025".');
  if (Number(v) > yearOf(table.dataDate)) throw new NotInCopyError(`BetaNYC's copy was downloaded on ${table.dataDate}, before year ${v}`, "Ask about an earlier year.");
  return `${sql} = ${p(v)}::integer`;
};

/** The where clause for a set of criteria. Every value is a parameter. */
export function whereOf(def: CopyTable, table: LocalTable, criteria: readonly Criteria[]): { where: string; values: string[] } {
  const values: string[] = [];
  const parts = def.leaveOut ? [`not (${def.leaveOut})`] : [];
  const sql: Sql = {
    table,
    p: (v) => `$${values.push(v)}`,
    lookup: (column) =>
      (table.facts[0] ?? []).filter((r) => r.k === column).map((r) => ({ name: r.n === null ? null : String(r.n), code: r.c === null ? null : String(r.c) })),
  };
  // A value that is wrong everywhere is refused before one that only this copy lacks.
  let missing: NotInCopyError | undefined;
  for (const c of criteria) {
    const filter = Object.hasOwn(def.filters, c.name) ? def.filters[c.name] : undefined;
    try {
      if (!filter) throw new NotInCopyError(`BetaNYC's copy cannot filter by ${c.name}`, "Leave that filter out.");
      parts.push(filter(c, sql));
    } catch (e) {
      if (!(e instanceof NotInCopyError)) throw e;
      missing ??= e;
    }
  }
  if (missing) throw missing;
  return { where: parts.join(" and ") || "true", values };
}

/** Text of a column as an answer gives it: "" for none, as from the API. */
export const TEXT = (column: string, as = column) => `coalesce(${column}::varchar, '') as ${as}`;
export const YES = (column: string, as: string) => `case when ${column} then 'Yes' when not ${column} then 'No' else '' end as ${as}`;

export interface CopyPage {
  table: LocalTable;
  /** One row per kind of record that matches the filters, the kinds asked for and the others. */
  counts: LocalRow[];
  records: LocalRow[];
  more: LocalRow[][];
}

export interface PageRequest {
  criteria: readonly Criteria[];
  /** Condition for the records to list, beside the criteria (the kind asked for). */
  only: string;
  columns: string;
  /** With `t.` before each column: a record's own columns are text, and text sorts another way. */
  order: string;
  page: number;
  pageSize: number;
  /** Aggregates for `counts`, grouped by `kind`. */
  measures: string;
  kind: string;
  /** More questions about the listed page; `ids` is SQL for the page's contract IDs. */
  more?: (ids: string) => string[];
}

function offsetOf(page: number, pageSize: number): number {
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) throw new BadFilterError("page is too large.");
  return offset;
}

/** One page of records, and how many of each kind match. */
export async function copyPage(store: LocalStore, def: CopyTable, r: PageRequest, signal?: AbortSignal): Promise<CopyPage> {
  const offset = offsetOf(r.page, r.pageSize);
  const { table, results } = await store.ask(def.spec.name, (t) => {
    const { where, values } = whereOf(def, t, r.criteria);
    // Two steps, as in spending: pick the page by its narrow sort columns, then read the wide rows.
    const page = `select row_no${r.more ? ", contract_id" : ""} from t where ${where} and ${r.only} order by ${r.order}, t.row_no limit ${r.pageSize} offset ${offset}`;
    return [
      { sql: `select ${r.kind} as kind, count(*) as n, ${r.measures} from t where ${where} group by 1 order by 1`, values },
      {
        sql: `with page as materialized (${page}) select ${r.columns} from t where ${where} and row_no in (select row_no from page) order by ${r.order}, t.row_no`,
        values,
      },
      ...(r.more?.(`select contract_id from (${page})`) ?? []).map((sql) => ({ sql, values })),
    ];
  }, signal);
  const [counts, records, ...more] = results;
  return { table, counts, records, more };
}

export interface CopyGroups {
  table: LocalTable;
  counts: LocalRow[];
  groups: LocalRow[];
  total: number;
}

/** The records that match, grouped: one page of groups, largest first (or in time order). */
export async function copyGroups(
  store: LocalStore,
  def: CopyTable,
  r: Pick<PageRequest, "criteria" | "only" | "page" | "pageSize" | "measures" | "kind"> & { by: string; groupMeasures: string; largest: string },
  signal?: AbortSignal
): Promise<CopyGroups> {
  const offset = offsetOf(r.page, r.pageSize);
  const g = def.groups[r.by];
  const { table, results } = await store.ask(def.spec.name, (t) => {
    const { where, values } = whereOf(def, t, r.criteria);
    return [
      { sql: `select ${r.kind} as kind, count(*) as n, ${r.measures} from t where ${where} group by 1 order by 1`, values },
      { sql: `select count(*) k from (select ${g.sql} g from t where ${where} and ${r.only} group by 1)`, values },
      {
        sql:
          `select coalesce(g::varchar, '') as "group", * exclude (g) from (select ${g.sql} g, ${r.groupMeasures} from t where ${where} and ${r.only} group by 1) ` +
          `order by ${g.byTime ? "g nulls last" : `${r.largest}, g nulls last`} limit ${r.pageSize} offset ${offset}`,
        values,
      },
    ];
  }, signal);
  const [counts, [count], groups] = results;
  return { table, counts, groups, total: Number(count.k) };
}

/** What the copy is, how old, and how to ask the live API. */
export function aboutTable(def: CopyTable, table: LocalTable, live: string, now: Date = new Date()): string {
  const days = copyAgeDays(table, now);
  const from =
    days > LOCAL_OLD_AFTER_DAYS
      ? `This copy is old: BetaNYC downloaded ${def.title} on ${table.dataDate}, ${days} days ago, so anything newer is missing.`
      : `From BetaNYC's copy of ${def.title}, downloaded ${table.dataDate}. Anything added since then is not in it.`;
  const years = (table.facts[0] ?? []).filter((r) => r.k === def.years).map((r) => String(r.n)).sort();
  return `${from} ${def.note.replace("{years}", `${years[0]} to ${years.at(-1)}`)} ${live}`.trim();
}
