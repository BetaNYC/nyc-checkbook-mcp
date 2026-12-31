/**
 * Budget and revenue from BetaNYC's local copies (#80): the City's, and NYCHA's, which the live API
 * has no tool for here. Each is its own table.
 *
 * City revenue has one record per amount recognized, and each record repeats the whole budget of its
 * revenue line, so `recognized` is the only column that is added up there. The budgets repeat nothing, so
 * every column adds up.
 */
import type { Criteria } from "./checkbook.js";
import type { LocalTable } from "./local-store.js";
import { codeOrName, containsAny, lookupFacts, NotInCopyError, TEXT, yearIn, type CopyTable, type Filter } from "./local-tables.js";

const DEC = "DECIMAL(18,2)";
const each = (type: string, ...columns: string[]) => Object.fromEntries(columns.map((c) => [c, type]));
const SUM = (column: string) => `coalesce(sum(${column}), 0)::decimal(38,2)::varchar as ${column}`;
/** The count of records whose amount is blank. Left out of an answer when it is 0. */
export const BLANK = "records_without_an_amount";
const names = (column: string, what: string) => codeOrName(column, null, what);

/** One listing and one way to add it up. */
export interface SimpleTable extends CopyTable {
  columns: string;
  /** The file's other fields: in an answer of one record, or when all_fields asks. */
  rest?: readonly string[];
  order: string;
  /** See PageRequest. */
  day?: string;
  says: string;
  /** The columns that may be added up. */
  sums: readonly string[];
  /** Said beside the totals when Checkbook NYC leaves some amounts blank: how many records, by this test. */
  blank?: string;
  /** Said beside the totals. */
  adding: (table: LocalTable, criteria: readonly Criteria[]) => string;
}

/** A code of a department, or a class of revenue: "FIRE" is taken for a name, because a name sent as a code finds nothing. */
const SHORT_CODE = /^(\w{1,2}|(?=\D*\d)\w{1,4})$/;
export const CITY_BUDGET: SimpleTable = {
  spec: {
    name: "budget",
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("VARCHAR", "agency", "agency_code", "agency_name", "department", "expense_category", "expense_category_code", "budget_code", "budget_name"),
      ...each(DEC, "adopted", "modified", "committed", "pre_encumbered", "encumbered", "accrued_expense", "cash_expense", "post_adjustment"),
    },
    facts: lookupFacts({ fiscal_year: null, agency: "agency_code", agency_name: "agency_code", department: null, budget_code: null }),
  },
  source: "budget-copy",
  years: "fiscal_year",
  title: "Checkbook NYC's City budget",
  note: "It has fiscal years {years}, one or more records per budget line.",
  changes: "joined one Checkbook NYC download per year into one file; added agency codes; no amounts changed",
  codes: { agency_code: /^\d{3}$/, department_code: SHORT_CODE, budget_code: /^[a-z0-9]{4}$/i },
  filters: {
    year: yearIn("fiscal_year"),
    agency_code: codeOrName("agency", "agency_code", "agency"),
    department_code: names("department", "department"),
    budget_code: codeOrName("budget_code", null, "budget code", false),
    keyword: containsAny("department", "budget_name", "expense_category"),
  },
  groups: {
    fiscal_year: { sql: "fiscal_year", byTime: true }, agency: { sql: "agency_name" }, department: { sql: "department" }, expense_category: { sql: "expense_category" }, budget_name: { sql: "budget_name" },
  },
  columns: [
    ...["agency", "department", "expense_category", "budget_code", "budget_name", "adopted", "modified", "committed", "pre_encumbered", "encumbered", "accrued_expense", "cash_expense", "post_adjustment"].map((c) => TEXT(c)),
    TEXT("fiscal_year", "year"),
  ].join(", "),
  order: "t.fiscal_year desc, t.modified desc",
  says: "newest year first, then largest modified budget first",
  sums: ["adopted", "modified", "committed", "encumbered", "cash_expense"],
  adding: () => "A whole year's total includes money that moves between City agencies, so it is higher than the City's own budget total. For the City's published budget books, see BetaNYC's NYC Budget server.",
};

export const NYCHA_BUDGET: SimpleTable = {
  spec: {
    name: "budget-nycha",
    edition: 2, // 1 left out names and notes
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("VARCHAR", "budget_type", "budget_name", "expense_category", "expense_category_code", "funding_source", "responsibility_center", "program", "project"),
      ...each(DEC, "adopted", "modified", "encumbered", "actual_amount", "committed", "remaining"),
    },
    // Then the years whose budget the file gives as 0, for `adding`.
    facts: [...lookupFacts({ fiscal_year: null }), { sql: "select fiscal_year y from t group by 1 having sum(abs(adopted)) = 0 and sum(abs(modified)) = 0 order by 1" }],
  },
  source: "nycha-budget-copy",
  years: "fiscal_year",
  title: "Checkbook NYC's NYCHA budget",
  note: "It has fiscal years {years}; NYCHA's fiscal year is the calendar year.",
  changes: "joined one Checkbook NYC download per year into one file; no amounts changed",
  filters: { year: yearIn("fiscal_year"), keyword: containsAny("budget_name", "expense_category", "funding_source", "responsibility_center", "program", "project") },
  groups: {
    fiscal_year: { sql: "fiscal_year", byTime: true }, budget_type: { sql: "budget_type" }, budget_name: { sql: "budget_name" }, expense_category: { sql: "expense_category" },
    funding_source: { sql: "funding_source" }, responsibility_center: { sql: "responsibility_center" },
  },
  columns: [
    TEXT("fiscal_year", "year"),
    ...["budget_type", "budget_name", "expense_category", "expense_category_code", "funding_source", "responsibility_center", "program", "project", "adopted", "modified", "encumbered", "actual_amount", "committed", "remaining"].map((c) => TEXT(c)),
  ].join(", "),
  order: "t.fiscal_year desc, t.actual_amount desc",
  says: "newest year first, then largest actual amount first",
  sums: ["adopted", "modified", "actual_amount", "encumbered", "committed"],
  adding: (table) => {
    const none = (table.facts[1] ?? []).map((r) => String(r.y));
    return none.length ? `Checkbook NYC's file gives 0 for every adopted and modified amount of ${none.join(", ")}: for those years it shows what was spent, not what was budgeted.` : "";
  },
};

export const CITY_REVENUE: SimpleTable = {
  spec: {
    name: "revenue",
    columns: {
      ...each("SMALLINT", "budget_fiscal_year", "fiscal_year"),
      ...each("VARCHAR", "agency", "agency_code", "agency_name", "revenue_category", "revenue_class", "revenue_source", "fund_class", "funding_class", "closing_classification"),
      ...each(DEC, "adopted", "modified", "recognized"),
    },
    facts: lookupFacts({ budget_fiscal_year: null, fiscal_year: null, agency: "agency_code", agency_name: "agency_code", revenue_category: null, revenue_class: null, revenue_source: null, fund_class: null, funding_class: null }),
  },
  source: "revenue-copy",
  years: "budget_fiscal_year",
  title: "Checkbook NYC's City revenue",
  note: "It has budget fiscal years {years}, one record per amount recognized. Adopted and modified are the whole revenue line's budget, repeated on each record or left blank, so only recognized can be added up.",
  changes: "joined one Checkbook NYC download per year into one file; added agency codes; no amounts changed",
  codes: { agency_code: /^\d{3}$/, revenue_category: /^\S{2}$/, revenue_class: SHORT_CODE, revenue_source: /^(\w{1,2}|(?=\D*\d)\w{1,5})$/, fund_class: SHORT_CODE, funding_class: SHORT_CODE },
  filters: {
    fiscal_year: yearIn("fiscal_year", "fiscal_year", "budget_fiscal_year"),
    budget_fiscal_year: yearIn("budget_fiscal_year", "budget_fiscal_year"),
    agency_code: codeOrName("agency", "agency_code", "agency"),
    revenue_category: names("revenue_category", "revenue category"),
    revenue_class: names("revenue_class", "revenue class"),
    revenue_source: names("revenue_source", "revenue source"),
    fund_class: names("fund_class", "fund class"),
    funding_class: names("funding_class", "funding class"),
    keyword: containsAny("revenue_category", "revenue_class", "revenue_source"),
  },
  groups: {
    budget_fiscal_year: { sql: "budget_fiscal_year", byTime: true }, fiscal_year: { sql: "fiscal_year", byTime: true }, agency: { sql: "agency_name" }, revenue_category: { sql: "revenue_category" },
    revenue_class: { sql: "revenue_class" }, revenue_source: { sql: "revenue_source" }, funding_class: { sql: "funding_class" }, fund_class: { sql: "fund_class" },
  },
  columns: ["agency", "revenue_category", "revenue_source", "revenue_class", "fund_class", "funding_class", "budget_fiscal_year", "fiscal_year", "closing_classification", "adopted", "modified", "recognized"].map((c) => TEXT(c)).join(", "),
  order: "t.budget_fiscal_year desc, t.recognized desc",
  says: "newest budget year first, then largest recognized amount first",
  sums: ["recognized"],
  adding: (table) => {
    const first = (table.facts[0] ?? []).filter((r) => r.k === "budget_fiscal_year").map((r) => String(r.n)).sort()[0];
    return (
      "budget_fiscal_year is the year the money was budgeted for; fiscal_year is the year it was recorded. The two give different totals. " +
      `The copy starts with budget year ${first}, so totals by fiscal_year leave out amounts recorded for older budget years. That changes ${first} the most, by billions, and years before ${first} are not usable. Use budget_fiscal_year for whole years.`
    );
  },
};

const budgetYearOnly: Filter = () => {
  throw new NotInCopyError("Checkbook NYC's NYCHA revenue has only the year the money was budgeted for, not the year it was recorded", "Use budget_fiscal_year.");
};
export const NYCHA_REVENUE: SimpleTable = {
  spec: {
    name: "revenue-nycha",
    edition: 2, // 1 left out names and notes
    columns: {
      ...each("SMALLINT", "budget_fiscal_year"),
      ...each("VARCHAR", "revenue_category", "revenue_class", "revenue_expense_category", "budget_type", "budget_name", "funding_source", "responsibility_center", "program", "project", "closing_classification"),
      ...each(DEC, "adopted", "modified", "recognized", "remaining"),
    },
    facts: lookupFacts({ budget_fiscal_year: null, revenue_category: null, revenue_class: null }),
  },
  source: "nycha-revenue-copy",
  years: "budget_fiscal_year",
  title: "Checkbook NYC's NYCHA revenue",
  note: "It has budget fiscal years {years}; NYCHA's fiscal year is the calendar year.",
  changes: "joined one Checkbook NYC download per year into one file; no amounts changed",
  filters: {
    fiscal_year: budgetYearOnly,
    budget_fiscal_year: yearIn("budget_fiscal_year", "budget_fiscal_year"),
    revenue_category: names("revenue_category", "revenue category"),
    revenue_class: names("revenue_class", "revenue class"),
    keyword: containsAny("revenue_category", "revenue_class", "revenue_expense_category", "budget_name", "funding_source", "responsibility_center"),
  },
  groups: {
    budget_fiscal_year: { sql: "budget_fiscal_year", byTime: true }, revenue_category: { sql: "revenue_category" }, revenue_class: { sql: "revenue_class" },
    funding_source: { sql: "funding_source" }, responsibility_center: { sql: "responsibility_center" }, budget_name: { sql: "budget_name" },
  },
  columns: ["budget_fiscal_year", "revenue_category", "revenue_class", "revenue_expense_category", "budget_type", "budget_name", "funding_source", "responsibility_center", "program", "project", "closing_classification", "adopted", "modified", "recognized", "remaining"].map((c) => TEXT(c)).join(", "),
  order: "t.budget_fiscal_year desc, t.recognized desc",
  says: "newest budget year first, then largest recognized amount first",
  sums: ["adopted", "modified", "recognized"],
  adding: () => "",
};

export const BUDGET_TABLES: readonly SimpleTable[] = [CITY_BUDGET, NYCHA_BUDGET, CITY_REVENUE, NYCHA_REVENUE];

/** The SQL that adds up a table's columns. */
export const sumsOf = (def: SimpleTable): string => [...def.sums.map(SUM), ...(def.blank ? [`count(*) filter (where ${def.blank})::varchar as ${BLANK}`] : [])].join(", ");
/** Largest first by the column that says most about it. */
export const largestOf = (def: SimpleTable): string => {
  const main = ["recognized", "actual_amount", "modified"].find((c) => def.sums.includes(c)) ?? def.sums[0];
  return `${main}::decimal(38,2) desc, records desc`;
};
