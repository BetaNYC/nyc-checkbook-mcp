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
      ...each("VARCHAR", "payee_name", "contract_id", "entity_contract_number", "commodity_line", "contract_purpose", "budget_name", "capital_project", "expense_category", "expense_category_code", "spending_category"),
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
  order: "t.fiscal_year desc, t.check_amount desc",
  says: "newest year first, then largest first",
  sums: ["check_amount"],
  adding: () => "These payments are in the City's own spending too, so never add the two together.",
};

/** Shown in place of a name the file does not have. It is not in the file, so no search finds it. */
const NAME_LEFT_OUT = "Name left out by BetaNYC: may be a person";
export const NYCHA_SPENDING: SimpleTable = {
  spec: {
    name: "spending-nycha",
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("DATE", "issue_date"),
      ...each("VARCHAR", "document_id", "payee_name", "spending_category", "check_status", "contract_id", "purchase_order_type", "release_number", "industry", "funding_source", "responsibility_center", "expense_category", "expense_category_code", "program", "project"),
      ...each("BOOLEAN", "is_void", "name_left_out"),
      ...each(DEC, "amount_spent", "check_amount"),
    },
    facts: lookupFacts({ fiscal_year: null, expense_category: "expense_category_code", industry: null, funding_source: null, responsibility_center: null }),
  },
  source: "nycha-spending-copy",
  title: "Checkbook NYC's NYCHA spending",
  years: "fiscal_year",
  note:
    "It has years {years}; NYCHA's fiscal year is the calendar year. One record is one line of an invoice: check_amount is the whole check, repeated on each of its lines, and amount_spent is the line's own share. " +
    "Checks later voided are left out. BetaNYC left out payee names that may be a person's, and what each purchase was for, a note that can name people.",
  changes: "joined one Checkbook NYC download per year into one file; marked voided checks, which no answer lists or adds up; left out invoice numbers, notes on purchases, and payee names that may be a person's; no amounts changed",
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
    keyword: containsAny("expense_category", "funding_source", "responsibility_center", "program", "project"),
  },
  groups: {
    fiscal_year: { sql: "fiscal_year", byTime: true }, issue_month: { sql: "strftime(issue_date, '%Y-%m')", byTime: true, from: "issue_date" }, payee_name: { sql: `case when name_left_out then '${NAME_LEFT_OUT}' else payee_name end` }, contract_id: { sql: "contract_id" },
    spending_category: { sql: "spending_category" }, expense_category: { sql: "expense_category" }, industry: { sql: "industry" }, funding_source: { sql: "funding_source" }, responsibility_center: { sql: "responsibility_center" },
  },
  columns: `case when name_left_out then '${NAME_LEFT_OUT}' else coalesce(payee_name, '') end as payee_name, ` + ["contract_id", "amount_spent", "check_amount", "issue_date", "document_id", "check_status", "spending_category", "expense_category", "industry", "funding_source", "responsibility_center", "program", "project", "purchase_order_type", "release_number", "fiscal_year"].map((c) => TEXT(c)).join(", "),
  order: "t.issue_date desc, t.amount_spent desc nulls last",
  day: "t.issue_date",
  says: "newest first, then largest first",
  sums: ["amount_spent"],
  blank: "amount_spent is null",
  // The file has at most 6 voided checks in each year of 2010 to 2018, and a steady number of them only from July 2019 on. The status RECONCILED UNACCOUNTED
  // is in 2010 to 2012 only, on most checks. Files with years before 2018 are the ones built with the choice to leave out people paid on a contract
  // (LEAVE_OUT_PEOPLE_ON_CONTRACTS in scripts/local-data/tables.mjs); an older file names them, and no answer may say otherwise.
  adding: (table) => `${(table.facts[0] ?? []).some((r) => r.k === "fiscal_year" && Number(r.n) < 2020) ? "Checkbook NYC's file marks almost no check as voided before July 2019, so sums for earlier dates can include checks that were voided. " : ""}${(table.facts[0] ?? []).some((r) => r.k === "fiscal_year" && Number(r.n) < 2013) ? "The check_status RECONCILED UNACCOUNTED is on most checks of 2010 to 2012 and on none later; Checkbook NYC's file does not say what it means, and they are counted. " : ""}${(table.facts[0] ?? []).some((r) => r.k === "fiscal_year" && Number(r.n) < 2018) ? "People paid on a contract under their own name are among the names left out. " : ""}Totals add up amount_spent. The payee "${NAME_LEFT_OUT}" is many different payees, not one; BetaNYC left those names out. "N/A" and "N/A(Privacy/Security)" are different: Checkbook NYC itself does not give those names. amount_min and amount_max look at amount_spent, the line's share, not the whole check. records counts lines, not checks. Some lines are negative and lower the total, such as TENANT RENT lines in Section 8. records_without_an_amount, where shown, counts lines whose share Checkbook NYC left blank: they add nothing to the total.`,
};

export const OTHER_SPENDING_TABLES: readonly SimpleTable[] = [NYCEDC_SPENDING, NYCHA_SPENDING];
