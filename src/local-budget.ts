/**
 * Budget and revenue from BetaNYC's local copies (#80): the City's, and NYCHA's, which the live API
 * has no tool for here. Each is its own table.
 *
 * City revenue has one record per amount recognized, and each record repeats the whole budget of its
 * revenue line, so `recognized` is the only column that is added up there. The budgets are clean: one record per
 * budget line, so every column adds up.
 */
import { codeOrName, containsAny, lookupFacts, TEXT, yearIn, exact, type CopyTable } from "./local-tables.js";

const DEC = "DECIMAL(18,2)";
const each = (type: string, ...columns: string[]) => Object.fromEntries(columns.map((c) => [c, type]));
const SUM = (column: string) => `coalesce(sum(${column}), 0)::decimal(38,2)::varchar as ${column}`;
const names = (column: string, what: string) => codeOrName(column, null, what);

/** One listing and one way to add it up. */
export interface SimpleTable extends CopyTable {
  columns: string;
  order: string;
  says: string;
  /** The columns that may be added up. */
  sums: readonly string[];
  /** Said on every answer that adds up. */
  adding: string;
}

export const CITY_BUDGET: SimpleTable = {
  spec: {
    name: "budget",
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("VARCHAR", "agency", "agency_code", "department", "expense_category", "expense_category_code", "budget_code", "budget_name"),
      ...each(DEC, "adopted", "modified", "committed", "pre_encumbered", "encumbered", "accrued_expense", "cash_expense", "post_adjustment"),
    },
    facts: lookupFacts({ fiscal_year: null, agency: "agency_code", department: null }),
  },
  source: "budget-copy",
  years: "fiscal_year",
  title: "Checkbook NYC's City budget",
  note: "It has fiscal years {years}, one record per budget line.",
  changes: "joined one Checkbook NYC download per year into one file; added agency codes; no amounts changed",
  filters: {
    year: yearIn("fiscal_year"),
    agency_code: codeOrName("agency", "agency_code", "agency"),
    department_code: names("department", "department"),
    budget_code: exact("budget_code"),
    keyword: containsAny("department", "budget_name", "expense_category"),
  },
  groups: {
    fiscal_year: { sql: "fiscal_year", byTime: true }, agency: { sql: "agency" }, department: { sql: "department" }, expense_category: { sql: "expense_category" }, budget_name: { sql: "budget_name" },
  },
  columns: [
    ...["agency", "department", "expense_category", "budget_code", "budget_name", "adopted", "modified", "committed", "pre_encumbered", "encumbered", "accrued_expense", "cash_expense", "post_adjustment"].map((c) => TEXT(c)),
    TEXT("fiscal_year", "year"),
  ].join(", "),
  order: "t.fiscal_year desc, t.modified desc",
  says: "newest year first, then largest modified budget first",
  sums: ["adopted", "modified", "committed", "encumbered", "cash_expense"],
  adding: "Totals include money that moves between City agencies, so they are higher than the City's own budget total. For the City's published budget books, see BetaNYC's NYC Budget server.",
};

export const NYCHA_BUDGET: SimpleTable = {
  spec: {
    name: "budget-nycha",
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("VARCHAR", "budget_type", "budget_name", "expense_category", "expense_category_code", "funding_source", "responsibility_center", "program", "project"),
      ...each(DEC, "adopted", "modified", "encumbered", "actual_amount", "committed", "remaining"),
    },
    facts: lookupFacts({ fiscal_year: null }),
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
  adding: "Checkbook NYC's file gives 0 for every adopted and modified amount from 2024 on, so those years show what was spent, not what was budgeted.",
};

export const CITY_REVENUE: SimpleTable = {
  spec: {
    name: "revenue",
    columns: {
      ...each("SMALLINT", "budget_fiscal_year", "fiscal_year"),
      ...each("VARCHAR", "agency", "agency_code", "revenue_category", "revenue_class", "revenue_source", "fund_class", "funding_class", "closing_classification"),
      ...each(DEC, "adopted", "modified", "recognized"),
    },
    facts: lookupFacts({ budget_fiscal_year: null, fiscal_year: null, agency: "agency_code", revenue_category: null, revenue_class: null, revenue_source: null, fund_class: null, funding_class: null }),
  },
  source: "revenue-copy",
  years: "budget_fiscal_year",
  title: "Checkbook NYC's City revenue",
  note: "It has budget fiscal years {years}, one record per amount recognized. Each record repeats the adopted and modified budget of its whole revenue line, so only recognized can be added up.",
  changes: "joined one Checkbook NYC download per year into one file; added agency codes; no amounts changed",
  filters: {
    fiscal_year: yearIn("fiscal_year"),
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
    budget_fiscal_year: { sql: "budget_fiscal_year", byTime: true }, fiscal_year: { sql: "fiscal_year", byTime: true }, agency: { sql: "agency" }, revenue_category: { sql: "revenue_category" },
    revenue_class: { sql: "revenue_class" }, revenue_source: { sql: "revenue_source" }, funding_class: { sql: "funding_class" },
  },
  columns: ["agency", "revenue_category", "revenue_source", "revenue_class", "fund_class", "funding_class", "budget_fiscal_year", "fiscal_year", "closing_classification", "adopted", "modified", "recognized"].map((c) => TEXT(c)).join(", "),
  order: "t.budget_fiscal_year desc, t.recognized desc",
  says: "newest budget year first, then largest recognized amount first",
  sums: ["recognized"],
  adding: "budget_fiscal_year is the year the money was budgeted for; fiscal_year is the year it was recorded. The two give different totals.",
};

export const NYCHA_REVENUE: SimpleTable = {
  spec: {
    name: "revenue-nycha",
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
    fiscal_year: yearIn("budget_fiscal_year"),
    budget_fiscal_year: yearIn("budget_fiscal_year", "budget_fiscal_year"),
    revenue_category: names("revenue_category", "revenue category"),
    revenue_class: names("revenue_class", "revenue class"),
    keyword: containsAny("revenue_category", "revenue_class", "revenue_expense_category", "budget_name", "funding_source", "responsibility_center"),
  },
  groups: {
    budget_fiscal_year: { sql: "budget_fiscal_year", byTime: true }, fiscal_year: { sql: "budget_fiscal_year", byTime: true }, revenue_category: { sql: "revenue_category" }, revenue_class: { sql: "revenue_class" },
    funding_source: { sql: "funding_source" }, responsibility_center: { sql: "responsibility_center" }, budget_name: { sql: "budget_name" },
  },
  columns: ["budget_fiscal_year", "revenue_category", "revenue_class", "revenue_expense_category", "budget_type", "budget_name", "funding_source", "responsibility_center", "program", "project", "closing_classification", "adopted", "modified", "recognized", "remaining"].map((c) => TEXT(c)).join(", "),
  order: "t.budget_fiscal_year desc, t.recognized desc",
  says: "newest budget year first, then largest recognized amount first",
  sums: ["adopted", "modified", "recognized"],
  adding: "",
};

export const BUDGET_TABLES: readonly SimpleTable[] = [CITY_BUDGET, NYCHA_BUDGET, CITY_REVENUE, NYCHA_REVENUE];

/** The SQL that adds up a table's columns. */
export const sumsOf = (def: SimpleTable): string => def.sums.map(SUM).join(", ");
/** Largest first by the column that says most about it. */
export const largestOf = (def: SimpleTable): string => {
  const main = def.sums.includes("recognized") ? "recognized" : def.sums.includes("actual_amount") ? "actual_amount" : "modified";
  return `${main}::decimal(38,2) desc, records desc`;
};
