/**
 * Spending answers from BetaNYC's local copy (#32): the filters of search_spending as SQL, and
 * sums. The file handling and limits are in src/local-store.ts.
 *
 * The filters come in as the same Criteria the API request is built from, so a question means the
 * same thing on both sides: payee_name is part of the name in any case, ranges include both ends,
 * and everything else is an exact match (checked against the live API, 2026-12-26).
 */
import type { Criteria } from "./checkbook.js";
import { LocalStore, LocalStoreError, type LocalQuery, type LocalRow, type LocalTable, type LocalTableSpec } from "./local-store.js";

export const SPENDING_TABLE: LocalTableSpec = {
  name: "spending",
  columns: {
    agency: "VARCHAR",
    agency_code: "VARCHAR",
    payee_name: "VARCHAR",
    contract_id: "VARCHAR",
    contract_purpose: "VARCHAR",
    check_amount: "DECIMAL(18,2)",
    issue_date: "DATE",
    expense_category: "VARCHAR",
    expense_category_code: "VARCHAR",
    spending_category: "VARCHAR",
    document_id: "VARCHAR",
    mwbe_category: "VARCHAR",
    mwbe_category_code: "VARCHAR",
    fiscal_year: "SMALLINT",
    budget_code: "VARCHAR",
    industry: "VARCHAR",
    is_sub_vendor: "BOOLEAN",
  },
  // In this order for knownIn().
  facts: [
    { sql: "select distinct agency_code c from t where agency_code is not null" },
    { sql: "select distinct mwbe_category_code c from t where mwbe_category_code is not null" },
    { sql: "select distinct expense_category_code c from t where expense_category_code is not null" },
    { sql: "select fiscal_year c, count(*) n from t group by 1 order by 1" },
    { sql: "select strftime(issue_date, '%Y-%m') c, count(*) n, max(issue_date)::varchar d from t group by 1 order by 1" },
  ],
};

/** Most rows on one page from the local copy (the API's own limit is 20,000). */
export const LOCAL_PAGE_MAX = 1_000;
/** Days after which an answer says the copy is old. */
export const LOCAL_OLD_AFTER_DAYS = 14;

/** Checkbook NYC's spending category codes as the names in the file. */
const SPENDING_CATEGORY_NAMES: Readonly<Record<string, string>> = {
  cc: "Capital Contracts",
  c: "Contracts",
  p: "Payroll",
  o: "Others",
  ta: "Trust & Agency",
};

/** What sum_spending can group by: the column, and whether groups go by time, not by amount. */
export const SUM_GROUPS = {
  fiscal_year: { sql: "fiscal_year::varchar", byTime: true },
  issue_month: { sql: "strftime(issue_date, '%Y-%m')", byTime: true },
  agency: { sql: "agency", byTime: false },
  payee_name: { sql: "payee_name", byTime: false },
  contract_id: { sql: "contract_id", byTime: false },
  spending_category: { sql: "spending_category", byTime: false },
  expense_category: { sql: "expense_category", byTime: false },
  mwbe_category: { sql: "mwbe_category", byTime: false },
  industry: { sql: "industry", byTime: false },
} as const;
export type SumGroup = keyof typeof SUM_GROUPS;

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
function realDate(s: string): string {
  if (!DATE.test(s) || new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) !== s) {
    throw new BadFilterError(`"${s.slice(0, 40)}" is not a real date. Write dates as YYYY-MM-DD, for example 2025-07-01.`);
  }
  return s;
}
function amount(s: string): string {
  if (Math.abs(Number(s)) >= 1e13) throw new BadFilterError("amount_min and amount_max must be ordinary dollar amounts.");
  // Not rounded: a rounded limit would let in checks outside the one asked for.
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new BadFilterError("amount_min and amount_max must be in whole cents, for example 100 or 99.95.");
  return s;
}

/** What the copy has. A code or time it lacks goes to the live API, never to "no records". */
export interface Known {
  agency: ReadonlySet<string>;
  mwbe: ReadonlySet<string>;
  expense: ReadonlySet<string>;
  /** The fiscal years the copy covers, in order, and the years of the few stray records. */
  years: number[];
  strayYears: number[];
  /** The months (YYYY-MM) of issue the copy covers, in order. */
  months: string[];
  /** Whether a few records are dated in other months. */
  strayMonths: boolean;
  /** The last day of issue in those months. It can be after dataDate: some checks are dated ahead. */
  lastDay: string;
  dataDate: string;
}
/** A mistyped year is a record or two; a real year or month has far more than a thousandth of the
 * largest one's records, or is `now`, the one the download fell in, which can have just begun. */
function real(rows: readonly LocalRow[], now: string): LocalRow[] {
  const most = Math.max(...rows.map((r) => Number(r.n)));
  return rows.filter((r) => Number(r.n) >= most / 1000 || String(r.c) === now);
}
export function knownIn(table: LocalTable): Known {
  const [agency, mwbe, expense, years, months] = table.facts;
  const set = (rows: LocalRow[]) => new Set(rows.map((r) => String(r.c)));
  const covered = real(years, String(fiscalYearOf(table.dataDate))).map((r) => Number(r.c));
  const realMonths = real(months, table.dataDate.slice(0, 7));
  return {
    agency: set(agency),
    mwbe: set(mwbe),
    expense: set(expense),
    years: covered,
    strayYears: years.map((r) => Number(r.c)).filter((y) => !covered.includes(y)),
    months: realMonths.map((r) => String(r.c)),
    strayMonths: realMonths.length < months.length,
    lastDay: String(realMonths.at(-1)?.d),
    dataDate: table.dataDate,
  };
}

/** The City's fiscal year of a day or month: July 2024 is in fiscal year 2025. */
const fiscalYearOf = (day: string) => Number(day.slice(0, 4)) + (Number(day.slice(5, 7)) >= 7 ? 1 : 0);
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const OTHER_TIME = "Ask about a time the copy covers, or use search_spending to list the checks.";

/** What the copy covers, in words: "fiscal years 2010 to 2027, with almost all checks dated January 2010 to December 2026". */
function covers({ years, months, strayMonths }: Known): string {
  const runs: [number, number][] = [];
  for (const y of years) {
    const last = runs.at(-1);
    if (last && y === last[1] + 1) last[1] = y;
    else runs.push([y, y]);
  }
  const [first, last] = [monthName(months[0]), monthName(months.at(-1)!)];
  return `fiscal year${years.length > 1 ? "s" : ""} ${runs.map(([x, y]) => (x === y ? `${x}` : `${x} to ${y}`)).join(", ")}, with ${strayMonths ? "almost all " : ""}checks dated ${first === last ? first : `${first} to ${last}`}`;
}

/** The same with what is partial or odd, for a sum. */
export function coverage(table: LocalTable): string {
  const k = knownIn(table);
  const now = fiscalYearOf(table.dataDate);
  const first = k.months[0];
  return [
    `This copy has ${covers(k)}.`,
    // A fiscal year starts in July.
    first.endsWith("-07") ? "" : `Fiscal year ${fiscalYearOf(first)} is not complete: it starts in ${monthName(first)}.`,
    k.years.includes(now) ? `Fiscal year ${now} was not over when it was downloaded.` : "",
    k.lastDay > k.dataDate ? `It also covers checks dated after the download, to ${k.lastDay}; sums include the ones that match.` : "",
    k.strayMonths ? "A few records are dated outside those months; sums include the ones that match." : "",
    k.strayYears.length ? `A few records carry other years, probably mistyped: ${k.strayYears.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
}

/** Refuses a value that is wrong on both sides. Needs no copy, so it runs before one is chosen. */
export function checkFilters(criteria: readonly Criteria[]): void {
  for (const c of criteria) {
    if (c.name === "fiscal_year" && !/^\d{4}$/.test(c.value ?? "")) {
      throw new BadFilterError('fiscal_year must be a 4-digit year, for example "2025".');
    }
    if (c.name === "issue_date" && realDate(c.start ?? "") > realDate(c.end ?? "")) {
      throw new BadFilterError("issue_date_from is after issue_date_to. Swap them.");
    }
    if (c.name === "check_amount" && Number(amount(c.start ?? "")) > Number(amount(c.end ?? ""))) {
      throw new BadFilterError("amount_min is more than amount_max. When left out, amount_min is 0 and amount_max is 99,999,999,999.");
    }
  }
}

/** The where clause for a set of API criteria. Every value is a parameter. A value that is wrong
 * everywhere is refused before one that only this copy lacks, so it is never sent on. */
export function whereClause(criteria: readonly Criteria[], known: Known, forSum = false): { where: string; values: string[] } {
  checkFilters(criteria);
  const parts: string[] = [];
  const values: string[] = [];
  const notInCopy = (message: string, advice?: string): never => {
    throw new NotInCopyError(message, advice);
  };
  const p = (v: string) => `$${values.push(v)}`;
  for (const c of criteria) {
    const v = c.value ?? "";
    switch (c.name) {
      case "fiscal_year":
        if (!known.years.includes(Number(v))) notInCopy(`BetaNYC's copy does not cover fiscal year ${v}`, OTHER_TIME);
        parts.push(`fiscal_year = ${p(v)}::smallint`);
        break;
      case "agency_code":
        if (!known.agency.has(v)) notInCopy(`BetaNYC's copy cannot look up agency code ${v.slice(0, 20)}`, 'Leave agency_code out and use group_by="agency": the agency is listed there by name.');
        parts.push(`agency_code = ${p(v)}`);
        break;
      case "mwbe_category":
        if (!known.mwbe.has(v)) notInCopy(`BetaNYC's copy cannot look up M/WBE category code ${v.slice(0, 20)}`, 'Leave mwbe_category out and use group_by="mwbe_category": the categories are listed there by name.');
        parts.push(`mwbe_category_code = ${p(v)}`);
        break;
      case "spending_category": {
        const name = Object.hasOwn(SPENDING_CATEGORY_NAMES, v) ? SPENDING_CATEGORY_NAMES[v] : undefined;
        parts.push(`spending_category = ${p(name ?? notInCopy(`BetaNYC's copy cannot look up spending category ${v.slice(0, 20)}`))}`);
        break;
      }
      case "payee_name":
        parts.push(`contains(upper(payee_name), upper(${p(v)}))`);
        break;
      case "contract_id":
        parts.push(`contract_id = ${p(v)}`);
        break;
      case "expense_category":
        if (!known.expense.has(v)) notInCopy(`BetaNYC's copy has no expense category code ${v.slice(0, 20)}`);
        parts.push(`expense_category_code = ${p(v)}`);
        break;
      case "issue_date": {
        const [from, to] = [c.start ?? "", c.end ?? ""];
        if (from > known.lastDay) notInCopy(`BetaNYC's copy does not cover dates after ${known.lastDay}`, OTHER_TIME);
        // Some checks are dated ahead. The copy can add those up, but the live API's list is fuller.
        else if (from > known.dataDate && !forSum) notInCopy(`BetaNYC's copy was downloaded on ${known.dataDate}, before those dates`);
        else if (!known.months.some((m) => m >= from.slice(0, 7) && m <= to.slice(0, 7))) {
          notInCopy(`BetaNYC's copy does not cover ${from} to ${to}`, OTHER_TIME);
        }
        parts.push(`issue_date between ${p(from)}::date and ${p(to)}::date`);
        break;
      }
      case "check_amount":
        parts.push(`check_amount between ${p(c.start ?? "")}::decimal(18,2) and ${p(c.end ?? "")}::decimal(18,2)`);
        break;
      default:
        // Never drop a filter without saying so (#19).
        notInCopy(`BetaNYC's copy cannot filter by ${c.name}`);
    }
  }
  return { where: parts.length ? parts.join(" and ") : "true", values };
}

/** The API's field names in the API's order, then sub_vendor. An empty value is "", as from the API. */
const TEXT = (c: string) => `coalesce(${c}, '') as ${c}`;
const RECORD_COLUMNS = [
  TEXT("agency"), TEXT("payee_name"), TEXT("contract_id"), TEXT("contract_purpose"),
  "check_amount::varchar as check_amount", "issue_date::varchar as issue_date",
  TEXT("expense_category"), TEXT("spending_category"), TEXT("document_id"), TEXT("mwbe_category"),
  "fiscal_year::varchar as fiscal_year", TEXT("budget_code"),
  "case when is_sub_vendor then 'Yes' else 'No' end as sub_vendor",
].join(", ");

export interface LocalSearch {
  table: LocalTable;
  total: number;
  records: LocalRow[];
}
export interface LocalSum {
  table: LocalTable;
  /** Dollars as text, to the cent, sub-vendor rows left out. */
  total: string;
  checks: number;
  subVendor: { amount: string; checks: number };
  groups?: { rows: { group: string; amount: string; checks: number }[]; total: number; restAmount: string };
}

const cents = (s: string): bigint => BigInt(s.replace(".", ""));
function dollars(c: bigint): string {
  const digits = (c < 0n ? -c : c).toString().padStart(3, "0");
  return `${c < 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** The questions behind one sum: the totals, then the groups. */
function sumQueries({ where, values }: { where: string; values: string[] }, groupBy: SumGroup | undefined, limit: number): LocalQuery[] {
  const queries: LocalQuery[] = [
    {
      sql:
        "select coalesce(sum(check_amount) filter (not is_sub_vendor), 0)::decimal(38,2)::varchar a, count(*) filter (not is_sub_vendor) n, " +
        "coalesce(sum(check_amount) filter (is_sub_vendor), 0)::decimal(38,2)::varchar sa, count(*) filter (is_sub_vendor) sn " +
        `from t where ${where}`,
      values,
    },
  ];
  if (groupBy) {
    const g = SUM_GROUPS[groupBy];
    queries.push({
      sql:
        "select g, a::decimal(38,2)::varchar a, n, count(*) over () k from " +
        `(select ${g.sql} g, sum(check_amount) a, count(*) n from t where ${where} and not is_sub_vendor group by 1) s ` +
        `order by ${g.byTime ? "s.g" : "s.a desc, s.g"} limit ${limit}`,
      values,
    });
  }
  return queries;
}

export class LocalSpending {
  constructor(readonly store: LocalStore) {}

  /** One page of checks, newest first, with the total. */
  async search(criteria: readonly Criteria[], page: number, pageSize: number, signal?: AbortSignal): Promise<LocalSearch> {
    const order = "order by issue_date desc, check_amount desc, row_no";
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) throw new BadFilterError("page is too large.");
    // Two steps: pick the page by its narrow sort columns, then read the wide rows. In one step,
    // a page deep in a big year does not fit in the memory limit.
    const { table, results } = await this.store.ask(SPENDING_TABLE.name, (t) => {
      const { where, values } = whereClause(criteria, knownIn(t));
      return [
        { sql: `select count(*) n from t where ${where}`, values },
        {
          sql:
            `with page as materialized (select row_no from t where ${where} ${order} limit ${pageSize} offset ${offset}) ` +
            `select ${RECORD_COLUMNS} from t where ${where} and row_no in (select row_no from page) ` +
            "order by t.issue_date desc, t.check_amount desc, t.row_no",
          values,
        },
      ];
    }, signal);
    const [[count], records] = results;
    return { table, total: Number(count.n), records };
  }

  /** The total of the matching checks, sub-vendor rows left out, and its largest groups. */
  async sum(criteria: readonly Criteria[], groupBy: SumGroup | undefined, limit: number, signal?: AbortSignal): Promise<LocalSum> {
    const { table, results } = await this.store.ask(SPENDING_TABLE.name, (t) => sumQueries(whereClause(criteria, knownIn(t), true), groupBy, limit), signal);
    const [[t], groups] = results;
    const total = String(t.a);
    const out: LocalSum = { table, total, checks: Number(t.n), subVendor: { amount: String(t.sa), checks: Number(t.sn) } };
    if (groups) {
      const rows = groups.map((r) => ({ group: r.g === null ? "" : String(r.g), amount: String(r.a), checks: Number(r.n) }));
      const rest = rows.reduce((left, r) => left - cents(r.amount), cents(total));
      out.groups = { rows, total: Number(groups[0]?.k ?? 0), restAmount: dollars(rest) };
    }
    return out;
  }
}

/** Whole days from the copy's date to now. */
export function copyAgeDays(table: LocalTable, now: Date = new Date()): number {
  return Math.floor((now.getTime() - Date.parse(`${table.dataDate}T00:00:00Z`)) / 86_400_000);
}

/** One or two plain sentences on what the copy is, how old, and how to ask the live API. */
export function aboutCopy(table: LocalTable, live: string, now: Date = new Date()): string {
  const days = copyAgeDays(table, now);
  return days > LOCAL_OLD_AFTER_DAYS
    ? `This copy is old: BetaNYC downloaded it from Checkbook NYC on ${table.dataDate}, ${days} days ago, so newer checks are missing. It has ${covers(knownIn(table))}. ${live}`
    : `From BetaNYC's copy of Checkbook NYC spending, downloaded ${table.dataDate}. It has ${covers(knownIn(table))}. Checks added since then are not in it. ${live}`;
}

/** The local spending copy named by CHECKBOOK_LOCAL_DATA_DIR, or undefined when that is not set. */
export function localSpendingFromEnv(env: NodeJS.ProcessEnv = process.env): LocalSpending | undefined {
  const dir = env.CHECKBOOK_LOCAL_DATA_DIR?.trim();
  if (!dir) return undefined;
  const threads = Number(env.CHECKBOOK_LOCAL_THREADS);
  const memory = env.CHECKBOOK_LOCAL_MEMORY?.trim();
  return new LocalSpending(
    new LocalStore(dir, [SPENDING_TABLE], {
      limits: {
        ...(memory && /^\d+(MB|GB|MiB|GiB)$/i.test(memory) ? { memory } : {}),
        ...(Number.isInteger(threads) && threads >= 1 && threads <= 64 ? { threads } : {}),
      },
    })
  );
}

export { LocalStoreError };
