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
export class NotInCopyError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function realDate(s: string): string {
  if (!DATE.test(s) || new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) !== s) {
    throw new BadFilterError(`"${s.slice(0, 40)}" is not a real date. Write dates as YYYY-MM-DD, for example 2025-07-01.`);
  }
  return s;
}
function amount(s: string): string {
  const n = Number(s);
  if (!Number.isFinite(n) || Math.abs(n) >= 1e13) throw new BadFilterError("amount_min and amount_max must be ordinary dollar amounts.");
  return n.toFixed(2);
}

/** The codes the copy has. A code that is missing goes to the live API, never to "no records". */
export interface KnownCodes {
  agency: ReadonlySet<string>;
  mwbe: ReadonlySet<string>;
}

/** The where clause for a set of API criteria. Every value is a parameter. */
export function whereClause(criteria: readonly Criteria[], known: KnownCodes): { where: string; values: string[] } {
  const parts: string[] = [];
  const values: string[] = [];
  const p = (v: string) => `$${values.push(v)}`;
  for (const c of criteria) {
    const v = c.value ?? "";
    switch (c.name) {
      case "fiscal_year":
        if (!/^\d{4}$/.test(v)) throw new BadFilterError('fiscal_year must be a 4-digit year, for example "2025".');
        parts.push(`fiscal_year = ${p(v)}::smallint`);
        break;
      case "agency_code":
        if (!known.agency.has(v)) throw new NotInCopyError(`BetaNYC's copy cannot look up agency code ${v.slice(0, 20)}`);
        parts.push(`agency_code = ${p(v)}`);
        break;
      case "mwbe_category":
        if (!known.mwbe.has(v)) throw new NotInCopyError(`BetaNYC's copy cannot look up M/WBE category code ${v.slice(0, 20)}`);
        parts.push(`mwbe_category_code = ${p(v)}`);
        break;
      case "spending_category": {
        const name = Object.hasOwn(SPENDING_CATEGORY_NAMES, v) ? SPENDING_CATEGORY_NAMES[v] : undefined;
        if (!name) throw new NotInCopyError(`BetaNYC's copy cannot look up spending category ${v.slice(0, 20)}`);
        parts.push(`spending_category = ${p(name)}`);
        break;
      }
      case "payee_name":
        parts.push(`contains(upper(payee_name), upper(${p(v)}))`);
        break;
      case "contract_id":
        parts.push(`contract_id = ${p(v)}`);
        break;
      case "expense_category":
        parts.push(`expense_category_code = ${p(v)}`);
        break;
      case "issue_date":
        parts.push(`issue_date between ${p(realDate(c.start ?? ""))}::date and ${p(realDate(c.end ?? ""))}::date`);
        break;
      case "check_amount":
        parts.push(`check_amount between ${p(amount(c.start ?? ""))}::decimal(18,2) and ${p(amount(c.end ?? ""))}::decimal(18,2)`);
        break;
      default:
        // Never drop a filter without saying so (#19).
        throw new NotInCopyError(`BetaNYC's copy cannot filter by ${c.name}`);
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

export class LocalSpending {
  private codes?: { sha256: string; known: KnownCodes };
  constructor(readonly store: LocalStore) {}

  private async open(signal?: AbortSignal): Promise<{ table: LocalTable; known: KnownCodes }> {
    const table = await this.store.table(SPENDING_TABLE.name);
    if (this.codes?.sha256 !== table.sha256) {
      const [a, m] = await this.store.read(table, [
        { sql: "select distinct agency_code c from t where agency_code is not null" },
        { sql: "select distinct mwbe_category_code c from t where mwbe_category_code is not null" },
      ], signal);
      const set = (rows: LocalRow[]) => new Set(rows.map((r) => String(r.c)));
      this.codes = { sha256: table.sha256, known: { agency: set(a), mwbe: set(m) } };
    }
    return { table, known: this.codes.known };
  }

  /** One page of checks, newest first, with the total. */
  async search(criteria: readonly Criteria[], page: number, pageSize: number, signal?: AbortSignal): Promise<LocalSearch> {
    const { table, known } = await this.open(signal);
    const { where, values } = whereClause(criteria, known);
    const order = "order by issue_date desc, check_amount desc, row_no";
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) throw new BadFilterError("page is too large.");
    // Two steps: pick the page by its narrow sort columns, then read the wide rows. In one step,
    // a page deep in a big year does not fit in the memory limit.
    const [[count], records] = await this.store.read(table, [
      { sql: `select count(*) n from t where ${where}`, values },
      {
        sql:
          `with page as materialized (select row_no from t where ${where} ${order} limit ${pageSize} offset ${offset}) ` +
          `select ${RECORD_COLUMNS} from t where ${where} and row_no in (select row_no from page) ` +
          "order by t.issue_date desc, t.check_amount desc, t.row_no",
        values,
      },
    ], signal);
    return { table, total: Number(count.n), records };
  }

  /** The total of the matching checks, sub-vendor rows left out, and its largest groups. */
  async sum(criteria: readonly Criteria[], groupBy: SumGroup | undefined, limit: number, signal?: AbortSignal): Promise<LocalSum> {
    const { table, known } = await this.open(signal);
    const { where, values } = whereClause(criteria, known);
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
    const [[t], groups] = await this.store.read(table, queries, signal);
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
    ? `This copy is old: BetaNYC downloaded it from Checkbook NYC on ${table.dataDate}, ${days} days ago, so newer checks are missing. ${live}`
    : `From BetaNYC's copy of Checkbook NYC spending, downloaded ${table.dataDate}. Checks added since then are not in it. ${live}`;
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
