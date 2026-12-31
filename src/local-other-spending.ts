/**
 * Spending by NYCEDC and by NYCHA from BetaNYC's local copies (#81), which the live API has no tool
 * for here. The City's own spending is src/local-spending.ts.
 *
 * NYCEDC's checks are the City's payments on contracts NYCEDC manages: they are in the City's
 * spending too, so the two are never added together (checked per contract, 2026-12-26: 2,630 of
 * 2,671 have the same sum in both).
 *
 * NYCHA's file has one record per line of an invoice, with the whole check's amount on each. The line's own share
 * is amount_spent, the only one added up. The lines of a voided check stay in the file, so a voided
 * check is left out of sums.
 */
import type { SimpleTable } from "./local-budget.js";
import { amounts, codeOrName, contains, containsAny, daysInYears, exact, lookupFacts, namedCode, sameText, TEXT, yearIn } from "./local-tables.js";

const DEC = "DECIMAL(18,2)";
const each = (type: string, ...columns: string[]) => Object.fromEntries(columns.map((c) => [c, type]));

export const NYCEDC_SPENDING: SimpleTable = {
  spec: {
    name: "spending-nycedc",
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("VARCHAR", "payee_name", "department", "contract_id", "entity_contract_number", "commodity_line", "contract_purpose", "budget_name", "capital_project", "other_government_entities", "expense_category", "expense_category_code", "spending_category"),
      ...each(DEC, "check_amount"),
    },
    facts: lookupFacts({ fiscal_year: null, expense_category: "expense_category_code" }),
  },
  source: "nycedc-spending-copy",
  title: "Checkbook NYC's NYCEDC spending",
  years: "fiscal_year",
  note: "It has fiscal years {years}. The file gives no dates.",
  changes: "made a smaller file from a Checkbook NYC download; no amounts changed",
  filters: {
    fiscal_year: yearIn("fiscal_year"),
    payee_name: contains("payee_name"),
    payee_name_exact: sameText("payee_name"),
    contract_id: exact("contract_id"),
    expense_category: codeOrName("expense_category", "expense_category_code", "expense category", false),
    spending_category: namedCode("spending_category", { cc: "Capital Contracts", c: "Contracts" }, "spending category"),
    check_amount: amounts("check_amount"),
    keyword: containsAny("contract_purpose", "budget_name", "expense_category"),
  },
  groups: {
    fiscal_year: { sql: "fiscal_year", byTime: true }, payee_name: { sql: "payee_name" }, contract_id: { sql: "contract_id" }, spending_category: { sql: "spending_category" },
    expense_category: { sql: "expense_category" }, budget_name: { sql: "budget_name" },
  },
  columns: ["payee_name", "contract_id", "contract_purpose", "check_amount", "fiscal_year", "expense_category", "spending_category", "budget_name", "capital_project", "commodity_line", "entity_contract_number"].map((c) => TEXT(c)).join(", "),
  rest: ["department", "other_government_entities", "expense_category_code"],
  order: "t.fiscal_year desc, t.check_amount desc",
  says: "newest year first, then largest first",
  sums: ["check_amount"],
  adding: () => "These payments are in the City's own spending too, so never add the two together.",
};

export const NYCHA_SPENDING: SimpleTable = {
  spec: {
    name: "spending-nycha",
    edition: 2, // 1 left out names and notes
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("DATE", "issue_date"),
      ...each("VARCHAR", "document_id", "payee_name", "purpose", "spending_category", "check_status", "contract_id", "purchase_order_type", "release_number", "industry", "funding_source", "responsibility_center", "expense_category", "expense_category_code", "program", "project", "invoice_number", "line_number", "distribution_line_number", "section_8"),
      ...each("BOOLEAN", "is_void"),
      ...each(DEC, "amount_spent", "check_amount"),
    },
    facts: lookupFacts({ fiscal_year: null, expense_category: "expense_category_code", industry: null, funding_source: null, responsibility_center: null }),
  },
  source: "nycha-spending-copy",
  title: "Checkbook NYC's NYCHA spending",
  years: "fiscal_year",
  note:
    "It has years {years}; NYCHA's fiscal year is the calendar year. One record is one line of an invoice: check_amount is the whole check, repeated on each of its lines, and amount_spent is the line's own share. " +
    "Checks later voided are left out. purpose is NYCHA's own note on what the purchase was for.",
  changes: "joined one Checkbook NYC download per year into one file; marked voided checks, which no answer lists or adds up; no amounts changed",
  leaveOut: "is_void",
  filters: {
    fiscal_year: yearIn("fiscal_year"),
    payee_name: contains("payee_name"),
    payee_name_exact: sameText("payee_name"),
    contract_id: exact("contract_id"),
    expense_category: codeOrName("expense_category", "expense_category_code", "expense category", false),
    spending_category: namedCode("spending_category", { c: "Contracts", p: "Payroll", o: "Other", s8: "Section 8" }, "spending category"),
    issue_date: daysInYears("issue_date", "issue_date", "fiscal_year"),
    check_amount: amounts("amount_spent"),
    keyword: containsAny("purpose", "expense_category", "funding_source", "responsibility_center", "program", "project"),
  },
  groups: {
    fiscal_year: { sql: "fiscal_year", byTime: true }, issue_month: { sql: "strftime(issue_date, '%Y-%m')", byTime: true, from: "issue_date" }, payee_name: { sql: "payee_name" }, contract_id: { sql: "contract_id" },
    spending_category: { sql: "spending_category" }, expense_category: { sql: "expense_category" }, industry: { sql: "industry" }, funding_source: { sql: "funding_source" }, responsibility_center: { sql: "responsibility_center" },
  },
  columns: ["payee_name", "purpose", "contract_id", "amount_spent", "check_amount", "issue_date", "document_id", "check_status", "spending_category", "expense_category", "industry", "funding_source", "responsibility_center", "program", "project", "purchase_order_type", "release_number", "fiscal_year"].map((c) => TEXT(c)).join(", "),
  rest: ["invoice_number", "line_number", "distribution_line_number", "section_8", "expense_category_code"],
  order: "t.issue_date desc, t.amount_spent desc nulls last",
  day: "t.issue_date",
  says: "newest first, then largest first",
  sums: ["amount_spent"],
  blank: "amount_spent is null",
  // The file has at most 6 voided checks in each year of 2010 to 2018, and a steady number of them only from July 2019 on. The status RECONCILED UNACCOUNTED
  // is in 2010 to 2012 only, on most checks.
  adding: (table, criteria) => {
    const has = (before: number) => (table.facts[0] ?? []).some((r) => r.k === "fiscal_year" && Number(r.n) < before);
    // The first day asked about: a question about later days only does not need a note on earlier ones.
    const from = criteria.reduce((day, c) => [day, c.name === "fiscal_year" ? `${c.value}-01-01` : c.name === "issue_date" ? c.start ?? "" : ""].sort().at(-1)!, "");
    return `${has(2020) && from < "2019-07-01" ? "Checkbook NYC's file marks almost no check as voided before July 2019, so sums for earlier dates can include checks that were voided. " : ""}${has(2013) && from < "2013-01-01" ? "The check_status RECONCILED UNACCOUNTED is on most checks of 2010 to 2012 and on none later; Checkbook NYC's file does not say what it means, and they are counted. " : ""}Totals add up amount_spent. The payees "N/A" and "N/A(Privacy/Security)" are Checkbook NYC's own words, for payees its file does not name. amount_min and amount_max look at amount_spent, the line's share, not the whole check. records counts lines, not checks. Some lines are negative and lower the total, such as TENANT RENT lines in Section 8. records_without_an_amount, where shown, counts lines whose share Checkbook NYC left blank: they add nothing to the total.`;
  },
};

export const OTHER_SPENDING_TABLES: readonly SimpleTable[] = [NYCEDC_SPENDING, NYCHA_SPENDING];
