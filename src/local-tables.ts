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
import { downloadedOn, lastDownload, type LocalQuery, type LocalRow, type LocalStore, type LocalTable, type LocalTableSpec } from "./local-store.js";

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

/** Whole days from the copy's last download to now. A weekly refresh asks for the years that still change, and keeps older ones of an earlier day. */
export function copyAgeDays(table: LocalTable, now: Date = new Date()): number {
  return Math.floor((now.getTime() - Date.parse(`${lastDownload(table)}T00:00:00Z`)) / 86_400_000);
}

/** What a filter needs to write its SQL: `p` adds a value and returns its place ($1, $2, …). */
interface Sql {
  p: (value: string) => string;
  table: LocalTable;
  /** The names (and codes) the copy has for a column listed in the table's `lookups`. */
  lookup: (column: string) => readonly { name: string | null; code: string | null }[];
  /** Whether another filter has this name. */
  asked: (name: string) => boolean;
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
  /** Said under an answer instead of the usual words about Checkbook NYC, for a table that is not from there. */
  disclaimer?: string;
  /** By API criterion name. */
  filters: Readonly<Record<string, Filter>>;
  /** Inputs that can be a name here but only a code in the live API, with how such a code looks. */
  codes?: Readonly<Record<string, RegExp>>;
  /** Rows no answer uses. */
  leaveOut?: string;
  /** A column worked out over the matching rows, as "SQL as name", for the counts and sums. */
  over?: string;
  /** What group_by can name: the SQL, and whether groups go by time. `from` is the column the SQL is worked out from, when it has far
   * fewer values than the table has records: copySums then works it out once for each value. */
  groups: Readonly<Record<string, { sql: string; byTime?: boolean; from?: string }>>;
}

/** The spec's facts for `lookups`: each column's names, with their codes where the file has them.
 * `year` is the SQL of a year worked out from a date: its first and last are kept, for yearFrom. */
export const lookupFacts = (lookups: Readonly<Record<string, string | null>>, year?: string): LocalQuery[] => [
  {
    sql: [
      ...Object.entries(lookups).map(([column, code]) => `select distinct '${column}' k, ${column}::varchar n, ${code ?? "null::varchar"} c from t`),
      ...(year ? [`select 'first year' k, min(${year})::varchar n, null::varchar c from t`, `select 'last year' k, max(${year})::varchar n, null::varchar c from t`] : []),
    ].join(" union all "),
  },
];

export const contains = (column: string): Filter => (c, { p }) => `contains(upper(${column}), upper(${p(c.value ?? "")}))`;
export const exact = (column: string): Filter => (c, { p }) => `${column} = ${p(c.value ?? "")}`;
/** Any case, the whole value. */
export const sameText = (column: string): Filter => (c, { p }) => `upper(${column}) = upper(${p(c.value ?? "")})`;
/** A code the copy knows, or a name written in full. A name with a code finds every spelling of it. */
export const codeOrName = (column: string, codeColumn: string | null, what: string, canGroup = true): Filter => (c, { p, lookup }) => {
  const v = c.value ?? "";
  // `agency_name` beside `agency`: the one name groups use, which no record may spell that way.
  const known = [...lookup(column), ...lookup(`${column}_name`)];
  if (codeColumn && known.some((k) => k.code === v)) return `${codeColumn} = ${p(v)}`;
  const codes = new Set(known.filter((k) => k.name?.toUpperCase() === v.toUpperCase()).map((k) => k.code));
  // One code: every spelling of it. Several codes with one name: the name.
  const [code] = codes;
  if (codeColumn && code && codes.size === 1) return `${codeColumn} = ${p(code)}`;
  if (known.some((k) => k.name?.toUpperCase() === v.toUpperCase())) return `upper(${column}) = upper(${p(v)})`;
  throw new NotInCopyError(
    `BetaNYC's copy has no ${what} "${v.slice(0, 60)}"`,
    `Write the ${what}${codeColumn ? " code, or its name," : ""} as the records show it, or leave it out${canGroup ? " and group by it to see them all" : ""}.`
  );
};
/** A year the file has. One it lacks is the live API's, and so is one before the first of `from`:
 * the few records of those are not the whole year. */
export const yearIn = (column: string, what = "fiscal_year", from = column): Filter => (c, { p, lookup }) => {
  const v = c.value ?? "";
  if (!/^\d{4}$/.test(v)) throw new BadFilterError(`${what} must be a 4-digit year, for example "2025".`);
  const first = lookup(from).map((k) => k.name ?? "").sort()[0];
  const years = lookup(column).map((k) => k.name ?? "").filter((y) => y >= first).sort();
  if (!years.includes(v)) throw new NotInCopyError(`BetaNYC's copy does not cover year ${v}`, `It has ${years[0]} to ${years.at(-1)}.`);
  return `${column} = ${p(v)}::smallint`;
};
/** Days of a table made of whole years: a range that reaches outside them is refused, not cut short. */
export const daysInYears = (column: string, what: string, years: string): Filter => (c, sql) => {
  if (c.start !== undefined && c.end !== undefined && realDate(c.start) > realDate(c.end)) throw new BadFilterError(`${what}_from is after ${what}_to. Swap them.`);
  const known = sql.lookup(years).map((k) => k.name ?? "").sort();
  const [first, last] = [`${known[0]}-01-01`, `${known.at(-1)}-12-31`];
  // Open at the start, the range has years the file lacks.
  // A fiscal_year beside it is such a year, so then nothing is open.
  if (c.start === undefined && c.end !== undefined && !sql.asked(years) && realDate(c.end) >= first) throw new NotInCopyError(`BetaNYC's copy starts on ${first}, and ${what}_to alone asks for everything before it too`, `Add ${what}_from="${first}", or a later day.`);
  if ((c.start !== undefined && (realDate(c.start) < first || realDate(c.start) > last)) || (c.end !== undefined && (realDate(c.end) < first || realDate(c.end) > last))) {
    throw new NotInCopyError(`BetaNYC's copy has ${first} to ${last < lastDownload(sql.table) ? last : lastDownload(sql.table)}, and those dates go beyond it`, "Ask about dates inside it.");
  }
  return days(column, what, true)(c, sql);
};
/** A word or phrase in any of these columns, in any case. */
export const containsAny = (...columns: string[]): Filter => (c, { p }) => {
  const v = p(c.value ?? "");
  // No coalesce: without it the engine tests each different value once, 7 times faster on NYCHA's spending.
  // An empty column gives null, and "null or true" is true.
  return `(${columns.map((k) => `contains(upper(${k}), upper(${v}))`).join(" or ")})`;
};
/** A code spelled one way for every table, as the names in the file. */
export const namedCode = (column: string, names: Readonly<Record<string, string>>, what: string): Filter => (c, { p }) => {
  const v = c.value ?? "";
  if (!Object.hasOwn(names, v)) throw new NotInCopyError(`BetaNYC's copy has no ${what} "${v.slice(0, 20)}" here`, `Use ${Object.entries(names).map(([k, name]) => `${k} (${name})`).join(", ")}, or leave it out.`);
  return `${column} = ${p(names[v])}`;
};
/** A category column that can hold several, as "Black American + Women (Non-Minority)" and "2 + 9":
 * a record matches each of its own. */
export const oneOfSeveral = (column: string, codeColumn: string, what: string): Filter => (c, { p, lookup }) => {
  const v = c.value ?? "";
  const has = (text: string | null) => (text ?? "").toUpperCase().split(" + ").includes(v.toUpperCase());
  const known = lookup(column);
  // The whole text of a record that has several, as a group shows it.
  if (known.some((k) => k.name?.toUpperCase() === v.toUpperCase())) return v.includes(" + ") ? `upper(${column}) = upper(${p(v)})` : `list_contains(string_split(upper(${column}), ' + '), upper(${p(v)}))`;
  const by = known.some((k) => has(k.code)) ? codeColumn : known.some((k) => has(k.name)) ? column : undefined;
  if (!by) throw new NotInCopyError(`BetaNYC's copy has no ${what} "${v.slice(0, 60)}"`, `Write the ${what} code, or its name, as the records show it, or leave it out and group by it to see them all.`);
  return `list_contains(string_split(upper(${by}), ' + '), upper(${p(v)}))`;
};
/** Both ends included; an end left out is open. `past`: such a day cannot be after the download, so
 * newer ones are the live API's. */
export const days = (column: string, what: string, past = false): Filter => (c, { p, table }) => {
  const from = c.start === undefined ? undefined : realDate(c.start);
  const to = c.end === undefined ? undefined : realDate(c.end);
  if (from !== undefined && to !== undefined && from > to) throw new BadFilterError(`${what}_from is after ${what}_to. Swap them.`);
  if (past && from !== undefined && from > lastDownload(table)) throw new NotInCopyError(`BetaNYC's copy was downloaded on ${downloadedOn(table)}, before those dates`, "Ask about earlier dates.");
  return [from !== undefined && `${column} >= ${p(from)}::date`, to !== undefined && `${column} <= ${p(to)}::date`].filter(Boolean).join(" and ") || "true";
};
export const amounts = (column: string): Filter => (c, { p }) => {
  const from = c.start === undefined ? undefined : amount(c.start);
  const to = c.end === undefined ? undefined : amount(c.end);
  if (from !== undefined && to !== undefined && Number(from) > Number(to)) throw new BadFilterError("amount_min is more than amount_max. For the City's checks, amount_min is 0 when it is left out.");
  return [from !== undefined && `${column} >= ${p(from)}::decimal(18,2)`, to !== undefined && `${column} <= ${p(to)}::decimal(18,2)`].filter(Boolean).join(" and ") || "true";
};
/** The API's ranges always have both ends, so rangeCriterion fills in one left out, with a date or
 * amount the API takes for "no limit". The copy has records beyond some of those: open that end again. */
export function openEnds(criteria: readonly Criteria[], input: Readonly<Record<string, unknown>>): Criteria[] {
  return criteria.map((c) => {
    // The City's checks do not come here: with no amount_min their range starts at 0, as in the API.
    if (c.type !== "range") return c;
    const [from, to] = c.name === "current_amount" || c.name === "check_amount" ? ["amount_min", "amount_max"] : [`${c.name}_from`, `${c.name}_to`];
    const given = (k: string) => input[k] !== undefined && input[k] !== "";
    return { ...c, start: given(from) ? c.start : undefined, end: given(to) ? c.end : undefined };
  });
}
/** Refuses values that are wrong for any side, whether or not a copy can be opened: they are never sent on. */
export function checkValues(input: Readonly<Record<string, unknown>>): void {
  const given = (k: string) => (input[k] === undefined || input[k] === "" ? undefined : String(input[k]));
  for (const k of ["fiscal_year", "budget_fiscal_year", "calendar_year"]) if (given(k) !== undefined && !/^\d{4}$/.test(given(k)!)) throw new BadFilterError(`${k} must be a 4-digit year, for example "2025".`);
  for (const from of Object.keys(input).filter((k) => /_(from|to)$/.test(k) && given(k) !== undefined)) realDate(given(from)!);
  for (const from of Object.keys(input).filter((k) => k.endsWith("_from"))) {
    const [a, b, to] = [given(from), given(from.replace(/from$/, "to")), from.replace(/from$/, "to")];
    if (a !== undefined && b !== undefined && a > b) throw new BadFilterError(`${from} is after ${to}. Swap them.`);
  }
  const [min, max] = [given("amount_min"), given("amount_max")];
  for (const v of [min, max]) if (v !== undefined) amount(v);
  if (min !== undefined && max !== undefined && Number(min) > Number(max)) throw new BadFilterError("amount_min is more than amount_max. Swap them.");
}
/** Refuses a range the live API cannot be asked for: with one end left out, this server sends the API a first or last
 * value for it, and the end that was given is beyond that. The copy has no such limits. */
export function checkLiveRanges(input: Readonly<Record<string, unknown>>, most = 99999999999): void {
  const given = (k: string) => (input[k] === undefined || input[k] === "" ? undefined : String(input[k]));
  const say = (k: string, limit: string, other: string) => new BadFilterError(`Checkbook NYC's live API is asked for ${limit}, so ${k}="${given(k)!.slice(0, 20)}" alone finds nothing there. Add ${other}.`);
  if (given("amount_min") === undefined && Number(given("amount_max") ?? 0) < 0) throw say("amount_max", "amounts from $0 when amount_min is left out", "amount_min");
  if (given("amount_max") === undefined && Number(given("amount_min") ?? 0) > most) throw say("amount_min", `amounts up to $${most.toLocaleString("en-US")} when amount_max is left out`, "amount_max");
  for (const k of Object.keys(input)) {
    if (given(k) === undefined) continue;
    const [from, to] = [k.replace(/_to$/, "_from"), k.replace(/_from$/, "_to")];
    if (k.endsWith("_to") && given(from) === undefined && given(k)! < "1990-01-01") throw say(k, `dates from 1990-01-01 when ${from} is left out`, from);
    if (k.endsWith("_from") && given(to) === undefined && given(k)! > "2099-12-31") throw say(k, `dates up to 2099-12-31 when ${to} is left out`, to);
  }
}
/** What a live answer says when a range had one end left out: the first or last value this server sent for it. "" for none. */
export function liveLimits(input: Readonly<Record<string, unknown>>, most = 99999999999): string {
  const given = (k: string) => input[k] !== undefined && input[k] !== "";
  const said = Object.keys(input).filter(given).flatMap((k) => {
    if (k === "amount_max") return given("amount_min") ? [] : ["amounts from $0"];
    if (k === "amount_min") return given("amount_max") ? [] : [`amounts up to $${most.toLocaleString("en-US")}`];
    const name = k.replace(/_(from|to)$/, "");
    if (k.endsWith("_from")) return given(`${name}_to`) ? [] : [`${name} up to 2099-12-31`];
    return k.endsWith("_to") && !given(`${name}_from`) ? [`${name} from 1990-01-01`] : [];
  });
  return said.length ? `The live API needs both ends of a range, so this server asked for ${said.join(" and ")}. Records beyond that are not in this answer. To get them, give both ends.` : "";
}
/** A year the file does not have, worked out by BetaNYC from a date: `sql` is that year. The table's
 * lookups have its first and last ones. */
export const yearFrom = (sql: string): Filter => (c, { p, table, lookup }) => {
  const v = c.value ?? "";
  if (!/^\d{4}$/.test(v)) throw new BadFilterError('fiscal_year must be a 4-digit year, for example "2025".');
  if (Number(v) > Number(lookup("last year")[0]?.name)) throw new NotInCopyError(`BetaNYC's copy, downloaded on ${downloadedOn(table)}, has nothing for year ${v}: its last is ${lookup("last year")[0]?.name}`, "Ask about an earlier year.");
  if (Number(v) < Number(lookup("first year")[0]?.name)) throw new NotInCopyError(`BetaNYC's copy has nothing for year ${v}: its first is ${lookup("first year")[0]?.name}`, "Ask about a later year.");
  return `${sql} = ${p(v)}::integer`;
};

/** The where clause for a set of criteria. Every value is a parameter. */
export function whereOf(def: CopyTable, table: LocalTable, criteria: readonly Criteria[]): { where: string; values: string[] } {
  const values: string[] = [];
  const parts = def.leaveOut ? [`not (${def.leaveOut})`] : [];
  const sql: Sql = {
    table,
    p: (v) => `$${values.push(v)}`,
    asked: (name) => criteria.some((c) => c.name === name),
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

/** The matching rows, as something to select from. */
const matching = (def: CopyTable, where: string) => (def.over ? `(select *, ${def.over} from t where ${where}) t where true` : `t where ${where}`);

/** Whether the copy in use has this as a name in that column. */
export const isKnownName = (table: LocalTable | undefined, column: string, value: string): boolean =>
  (table?.facts[0] ?? []).some((r) => (r.k === column || r.k === `${column}_name`) && r.n !== null && String(r.n).toUpperCase() === value.toUpperCase());

/** Text of a column as an answer gives it: "" for none, as from the API. */
export const TEXT = (column: string, as = column) => `coalesce(${column}::varchar, '') as ${as}`;
export const YES = (column: string, as: string) => `case when ${column} then 'Yes' when not ${column} then 'No' else '' end as ${as}`;

/** The names a name filter met: every one that contains the text asked for, most records first. */
export interface NamesMet {
  /** How many such names there are, spellings that differ only in case counted once. */
  total: number;
  /** Whether the text asked for is itself one of them, whole. */
  whole: boolean;
  top: { name: string; count: number; apart?: number[] }[];
}
/** A filter by name, for the question which names it met. */
export interface NameAsked {
  column: string;
  value: string;
  /** What to count for each name. */
  count: string;
  /** Other kinds to count, never added to the first: their names in the answer, and the SQL. */
  apart?: { name: string; count: string }[];
}
/** Most names listed. */
const NAMES_LISTED = 10;
const NAME_FILTERS = ["vendor_name", "vendor_name_exact", "prime_vendor", "payee_name", "payee_name_exact"];
/** One company can be in the records under several names ("X" and "X, INC."), so a sum over a name says which it met. */
function namesQuery(def: CopyTable, table: LocalTable, criteria: readonly Criteria[], only: string, asked: NameAsked): LocalQuery {
  return namesSql(whereOf(def, table, withoutNames(criteria)), only, asked);
}
/** The filters but the ones by name. */
export const withoutNames = (criteria: readonly Criteria[]) => criteria.filter((c) => !NAME_FILTERS.includes(c.name));
export function namesSql({ where, values: others }: { where: string; values: string[] }, only: string, asked: NameAsked): LocalQuery {
  const values = [...others];
  const v = `$${values.push(asked.value)}`;
  return {
    sql:
      `select max(${asked.column}) as name, ${asked.count} as n, ${asked.apart ? `[${asked.apart.map((a) => a.count).join(", ")}]` : "null"} as apart, count(*) over () as total, bool_or(upper(max(${asked.column})) = upper(${v})) over () as whole from t where ${where} and ${only} and contains(upper(${asked.column}), upper(${v})) ` +
      `group by upper(${asked.column}) order by ${asked.apart ? "n + list_sum(apart)" : "n"} desc, n desc, name limit ${NAMES_LISTED + 1}`,
    values,
  };
}
export const namesMet = (rows: readonly LocalRow[]): NamesMet => ({ total: Number(rows[0]?.total ?? 0), whole: rows[0]?.whole === true, top: rows.map((x) => ({ name: String(x.name), count: Number(x.n), ...(x.apart === null || x.apart === undefined ? {} : { apart: (Array.isArray(x.apart) ? x.apart : (x.apart as unknown as { items: unknown[] }).items).map(Number) }) })) });
/** What an answer says of the names it met. Undefined when there is only the one asked for. */
export function aboutNames(met: NamesMet | undefined, asked: { value: string; exact: boolean; what: string; counted: string; apart?: string[] }): Record<string, unknown> | undefined {
  if (!met) return undefined;
  const list = (names: NamesMet["top"]) => names.map((x) => ({ name: x.name, [asked.counted]: x.count, ...Object.fromEntries((asked.apart ?? []).map((k, i) => [k, x.apart?.[i] ?? 0])) }));
  const most = [asked.counted, ...(asked.apart ?? [])].join(" and ").replaceAll("_", " ");
  const same = (name: string) => name.toUpperCase() === asked.value.toUpperCase();
  if (asked.exact) {
    const others = met.top.filter((x) => !same(x.name)).slice(0, NAMES_LISTED);
    if (!others.length) return undefined;
    const n = met.total - (met.whole ? 1 : 0);
    return {
      [`other_${asked.what}_names_not_counted`]: {
        note: `Only the exact name "${asked.value}" is counted. ${n.toLocaleString("en-US")} other ${asked.what} name${n === 1 ? " contains" : "s contain"} it and may be the same organization; ${n === 1 ? "it is" : "they are"} NOT in the counts and sums here. To include ${n === 1 ? "it" : "them"}, leave out ${asked.what}_match.${n > others.length ? ` The ${others.length} with the most ${most} are listed.` : ""}`,
        names: list(others),
      },
    };
  }
  if (met.total < 2) return undefined;
  return {
    [`${asked.what}_names_counted`]: {
      note: `The counts and sums join ${met.total.toLocaleString("en-US")} ${asked.what} names that contain "${asked.value}"${met.total > NAMES_LISTED ? `; the ${NAMES_LISTED} with the most ${most} are listed` : ""}. They may not all be the same organization.`,
      names: list(met.top.slice(0, NAMES_LISTED)),
    },
  };
}

export interface CopyPage {
  names?: NamesMet;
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
  /** The column `order` starts with, newest first, when it is a date that is never blank: a deep page then sorts only its own days. */
  day?: string;
  page: number;
  pageSize: number;
  /** Aggregates for `counts`, grouped by `kind`. */
  measures: string;
  kind: string;
  /** The counts only, with no record read. */
  countsOnly?: boolean;
  /** Asks which names a filter by name met. */
  names?: NameAsked;
  /** More questions about the listed page; `ids` is SQL for the page's contract IDs. */
  more?: (ids: string) => string[];
}

function offsetOf(page: number, pageSize: number): number {
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) throw new BadFilterError("page is too large.");
  return offset;
}

/** From this record on, a page is far down. */
const DEEP = 20_000;
/** One page of records, and how many of each kind match. */
export async function copyPage(store: LocalStore, def: CopyTable, r: PageRequest, signal?: AbortSignal): Promise<CopyPage> {
  const offset = offsetOf(r.page, r.pageSize);
  const { table, results } = await store.ask(def.spec.name, (t) => {
    const { where, values } = whereOf(def, t, r.criteria);
    // Two steps, as in spending: pick the page by its narrow sort columns, then read the wide rows.
    const some = `where ${where} and ${r.only}`;
    const pick = (more: string, skip: string) => `select row_no${r.more ? ", contract_id" : ""} from t ${some}${more} order by ${r.order}, t.row_no limit ${r.pageSize} offset ${skip}`;
    // Sorting every record of a big table for a page far down needs more disk space than a question may use.
    // So count the records of each day first, and sort only the days the page is in.
    const deep = r.day !== undefined && offset >= DEEP;
    const page = deep
      ? `with days as (select ${r.day} as d, count(*) as n from t ${some} group by 1), ends as (select d, n, sum(n) over (order by d desc) as upto from days), ` +
        `own as materialized (select min(d) as first, max(d) as last, min(upto - n)::bigint as before from ends where upto > ${offset} and upto - n < ${offset + r.pageSize}) ` +
        pick(` and ${r.day} between (select first from own) and (select last from own)`, `(select ${offset} - coalesce(before, 0) from own)`)
      : pick("", String(offset));
    return [
      { sql: `select ${r.kind} as kind, count(*) as n, ${r.measures} from ${matching(def, where)} group by 1 order by 1`, values },
      ...(r.countsOnly ? [] : [{
        sql: `with page as materialized (${page}) select ${r.columns} from t where ${where} and row_no in (select row_no from page) order by ${r.order}, t.row_no`,
        values,
      }]),
      ...(r.names ? [namesQuery(def, t, r.criteria, r.only, r.names)] : []),
      ...(r.more?.(`select contract_id from (${page})`) ?? []).map((sql) => ({ sql, values })),
    ];
  }, signal);
  const more = [...results];
  const counts = more.shift() ?? [];
  const records = r.countsOnly ? [] : more.shift() ?? [];
  const names = r.names && namesMet(more.shift() ?? []);
  return { table, counts, records, more, ...(names ? { names } : {}) };
}

export interface CopyGroups {
  names?: NamesMet;
  table: LocalTable;
  counts: LocalRow[];
  groups: LocalRow[];
  total: number;
}

/** The records that match, grouped: one page of groups, largest first (or in time order). */
export async function copyGroups(
  store: LocalStore,
  def: CopyTable,
  r: Pick<PageRequest, "criteria" | "only" | "page" | "pageSize" | "measures" | "kind" | "names"> & { by: string; groupMeasures: string; largest: string },
  signal?: AbortSignal
): Promise<CopyGroups> {
  const offset = offsetOf(r.page, r.pageSize);
  const g = def.groups[r.by];
  // Names that differ only in case are one group, as they are one name to the filters.
  const [key, label] = g.byTime ? [g.sql, "g"] : [`upper(${g.sql})`, "label"];
  const { table, results } = await store.ask(def.spec.name, (t) => {
    const { where, values } = whereOf(def, t, r.criteria);
    // A pending contract is in the group of its latest version that matches, and in no other.
    const grouped = `${matching(def, where)} and ${r.only}${def.over ? " and is_latest" : ""}`;
    return [
      { sql: `select ${r.kind} as kind, count(*) as n, ${r.measures} from ${matching(def, where)} group by 1 order by 1`, values },
      { sql: `select count(*) k from (select ${key} g from ${grouped} group by 1)`, values },
      {
        sql:
          `select coalesce(${label}::varchar, '') as "group", * exclude (g, label) from (select ${key} g, max(${g.sql}) as label, ${r.groupMeasures} from ${grouped} group by 1) ` +
          `order by ${g.byTime ? "g nulls last" : `${r.largest}, g nulls last`} limit ${r.pageSize} offset ${offset}`,
        values,
      },
      ...(r.names ? [namesQuery(def, t, r.criteria, r.only, r.names)] : []),
    ];
  }, signal);
  const [counts, [count], groups, names] = results;
  return { table, counts, groups, total: Number(count.k), ...(names ? { names: namesMet(names) } : {}) };
}

/** What copyGroups does, for a table whose every record is one kind and whose columns are only added up: it reads the records once,
 * not three times. `blank` is as in SimpleTable, and `blankName` its name in the answer. */
export async function copySums(
  store: LocalStore,
  def: CopyTable,
  r: Pick<PageRequest, "criteria" | "page" | "pageSize" | "names"> & { by: string; sums: readonly string[]; blank?: string; blankName: string; largest: string },
  signal?: AbortSignal
): Promise<CopyGroups> {
  const offset = offsetOf(r.page, r.pageSize);
  const g = def.groups[r.by];
  const added = [...r.sums, ...(r.blank ? [r.blankName] : [])];
  // No amount at all in a group is 0.00, as in the other tables' groups.
  const again = [...r.sums.map((c) => `coalesce(sum(${c}), 0)::decimal(38,2) as ${c}`), ...(r.blank ? [`sum(${r.blankName})::bigint as ${r.blankName}`] : [])].join(", ");
  const value = g.from ? g.sql : "c";
  const { table, results } = await store.ask(def.spec.name, (t) => {
    const { where, values } = whereOf(def, t, r.criteria);
    return [
      {
        // First by the value as it is in the file, then by what the group is called: names that differ only in case are one group.
        sql:
          `with few as (select ${g.from ?? `${g.sql} as c`}, count(*) as records, ${r.sums.map((c) => `sum(${c}) as ${c}`).join(", ")}${r.blank ? `, count(*) filter (where ${r.blank}) as ${r.blankName}` : ""} from t where ${where} group by 1), ` +
          `g as materialized (select ${g.byTime ? value : `upper(${value})`} as g, max(${value}) as label, sum(records)::bigint as records, ${again} from few group by 1), ` +
          `page as (select * from g order by ${g.byTime ? "g nulls last" : `${r.largest}, g nulls last`} limit ${r.pageSize} offset ${offset}) ` +
          `select 0 as part, 0 as place, null as "group", count(*) as k, coalesce(sum(records), 0)::bigint as records, ${added.map((c) => `sum(${c})::varchar as ${c}`).join(", ")} from g ` +
          `union all select 1, row_number() over (order by ${g.byTime ? "g nulls last" : `${r.largest}, g nulls last`}), coalesce(label::varchar, ''), 0, records, ${added.map((c) => `${c}::varchar`).join(", ")} from page order by 1, 2`,
        values,
      },
      ...(r.names ? [namesQuery(def, t, r.criteria, "true", r.names)] : []),
    ];
  }, signal);
  const [[all, ...rows], names] = results;
  const { part: _part, place: _place, group: _group, k, records, ...totals } = all;
  return {
    table,
    counts: Number(records) ? [{ kind: "record", n: records, ...totals }] : [],
    groups: rows.map(({ part: _p, place: _q, k: _k, ...row }) => row),
    total: Number(k),
    ...(names ? { names: namesMet(names) } : {}),
  };
}

/** Whether the copy has a contract with this number, whatever the other filters are. `rows` narrows what counts as having it. */
export async function hasContract(store: LocalStore, def: CopyTable, number: string, signal?: AbortSignal, column: "contract_id" | "entity_contract_number" = "contract_id", rows = "true"): Promise<boolean> {
  const { results } = await store.ask(def.spec.name, () => [{ sql: `select count(*) n from t where ${column} = $1 and ${rows}`, values: [number] }], signal);
  return Number(results[0][0].n) > 0;
}

/** What the copy is, how old, and how to ask the live API. */
export function aboutTable(def: CopyTable, table: LocalTable, live: string, now: Date = new Date()): string {
  const days = copyAgeDays(table, now);
  const from =
    days > LOCAL_OLD_AFTER_DAYS
      ? `This copy is old: BetaNYC downloaded ${def.title} on ${downloadedOn(table)}, ${days} days ago, so anything newer is missing.`
      : `From BetaNYC's copy of ${def.title}, downloaded ${downloadedOn(table)}. Anything added since then is not in it.`;
  const years = (table.facts[0] ?? []).filter((r) => r.k === def.years).map((r) => String(r.n)).sort();
  return `${from} ${def.note.replace("{years}", `${years[0]} to ${years.at(-1)}`)} ${live}`.trim();
}
