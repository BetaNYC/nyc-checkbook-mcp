/**
 * search_annual_payroll: answers from BetaNYC's copy of the City's yearly payroll file (src/local-payroll.ts, #99). Nothing
 * is ever asked live: without the copy the answer says so.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Criteria } from "./checkbook.js";
import { GuidanceError, textResult } from "./answers.js";
import { COPY_PROBLEMS, groupFields, pageFields } from "./copy-answers.js";
import { LocalStoreError, type LocalSpending } from "./local-spending.js";
import { ADDED_FIELDS, agenciesFor, ANNUAL_PAYROLL, PAY, PAYROLL_SUMS, type PayOf } from "./local-payroll.js";
import { downloadedOn, type LocalStore, type LocalTable } from "./local-store.js";
import { checkValues, copyAgeDays, copyPage, copySums, NotInCopyError } from "./local-tables.js";
import { valueCriteria } from "./requests.js";

export interface AnnualPayrollInput {
  name?: string;
  name_match?: "words" | "starts_with";
  agency?: string;
  title?: string;
  borough?: string;
  fiscal_year?: string;
  pay_basis?: string;
  leave_status?: string;
  amount_min?: number;
  amount_max?: number;
  amount_of?: PayOf;
  group_by?: string;
  page: number;
  page_size: number;
}

export const NO_PAYROLL_COPY =
  "This question needs BetaNYC's copy of the City's yearly payroll file, and this server does not have it right now. There is no live source to ask instead. " +
  "You can look at the file yourself: Citywide Payroll Data (Fiscal Year), https://data.cityofnewyork.us/d/k397-673e. For single payments without names, use search_payroll.";

/** The City puts out a new year once a year, after June: a copy is old when it must have missed one. */
const OLD_AFTER_DAYS = 400;
function about(table: LocalTable): string {
  const years = (table.facts[0] ?? []).filter((r) => r.k === "fiscal_year").map((r) => String(r.n)).sort();
  const days = copyAgeDays(table);
  return (
    `From BetaNYC's copy of ${ANNUAL_PAYROLL.title}, downloaded ${downloadedOn(table)}. It has fiscal years ${years[0]} to ${years.at(-1)}. The City adds a year once a year.` +
    (days > OLD_AFTER_DAYS ? ` This copy is ${days} days old, so a newer year may be missing.` : "")
  );
}

export async function annualPayroll(local: LocalSpending | undefined, input: AnnualPayrollInput, signal: AbortSignal): Promise<CallToolResult> {
  if (!local) throw new GuidanceError(NO_PAYROLL_COPY);
  checkValues({ ...input });
  if (input.name_match && !input.name) throw new GuidanceError("name_match needs a name. Add one, or leave out name_match.");
  try {
    return await fromCopy(local.store, input, signal);
  } catch (err) {
    if (signal.aborted) throw new LocalStoreError("canceled", "the question was canceled");
    if (err instanceof NotInCopyError) throw new GuidanceError(`${err.message.replace("BetaNYC's copy", "The City's payroll file")}. ${err.advice}`);
    if (err instanceof LocalStoreError) throw new GuidanceError(err.problem === "unavailable" ? NO_PAYROLL_COPY : (COPY_PROBLEMS("the City's yearly payroll")[err.problem] ?? err.message));
    throw err;
  }
}

async function fromCopy(store: LocalStore, input: AnnualPayrollInput, signal: AbortSignal): Promise<CallToolResult> {
  const def = ANNUAL_PAYROLL;
  const { page, page_size: pageSize, group_by: by } = input;
  const pay = PAY[input.amount_of ?? "total"];
  const groupsBy = (PAYROLL_SUMS as readonly string[]).includes(pay) ? pay : "total_paid";
  const criteria: Criteria[] = valueCriteria({ ...input }, {
    name: input.name_match === "starts_with" ? "name_starts" : "name",
    agency: "agency", title: "title", borough: "borough", fiscal_year: "fiscal_year", pay_basis: "pay_basis", leave_status: "leave_status",
  });
  if (input.amount_min !== undefined || input.amount_max !== undefined) criteria.push({ name: pay, type: "range", start: input.amount_min?.toString(), end: input.amount_max?.toString() });
  const found = by
    ? await copySums(store, def, { criteria, page, pageSize, by, sums: PAYROLL_SUMS, blankName: "", largest: `${groupsBy}::decimal(38,2) desc, records desc` }, signal)
    : await copyPage(store, def, {
        criteria, only: "true", page, pageSize, kind: "'record'", columns: def.columns,
        measures: PAYROLL_SUMS.map((c) => `coalesce(sum(${c}), 0)::decimal(38,2)::varchar as ${c}`).join(", "),
        ...(input.amount_of ? { order: `t.${pay} desc, t.fiscal_year desc` } : { order: "t.fiscal_year desc, t.total_paid desc", day: "t.fiscal_year" }),
      }, signal);
  const { kind: _kind, n, ...totals } = found.counts[0] ?? {};
  const records = Number(n ?? 0);
  const agencies = input.agency ? agenciesFor(found.table, input.agency) : [];
  return textResult(
    "search_annual_payroll",
    {
      answered_by: about(found.table),
      totals: { records, ...(found.counts.length ? totals : Object.fromEntries(PAYROLL_SUMS.map((k) => [k, "0.00"]))) },
      ...(agencies.length > 1 || (agencies.length && !/^\s*\d+\s*$/.test(input.agency ?? "") && agencies[0].name !== input.agency?.trim().toUpperCase()) ? { agencies_counted: agencies.map((a) => ({ agency: a.name, agency_number: a.number ?? "" })) } : {}),
      notes: [
        "One record is one employee at one agency in one fiscal year. A person with two jobs or several years has several records, so records are not a count of people.",
        "total_paid is regular_gross_paid, total_ot_paid and total_other_pay added together by BetaNYC.",
        "agency and agency_number are BetaNYC's: one name and payroll number for each agency in every year, because the City's file has no agency names in 2026 and no payroll numbers in 2015 to 2017 and part of 2014.",
        ...(!by && records ? [
          "base_salary is a rate: for a year, a day or an hour, as pay_basis says.",
          "The City counts overtime hours another way since fiscal year 2023, so do not compare ot_hours before and after. Overtime dollars can be compared.",
        ] : []),
        ...(input.name ? [
          "One name can be several people, and one person can be written in more than one way. The City's file cuts long first names short. Some names are blank or XXX in it, mostly of police and district attorney staff: those cannot be found by name.",
          ...(!records && input.name_match !== "starts_with" ? ['Only whole words of a name were matched. For part of a name, call again with name_match="starts_with".'] : []),
        ] : []),
        ...(input.borough || by === "borough" ? ["Borough is where the person works. Nearly all records of fiscal year 2014 have none. RICHMOND is Staten Island."] : []),
        ...(input.agency && agencies.length > 1 ? ["The agency you wrote matches more than one payroll, all counted here. For one of them, use its agency_number as agency."] : []),
      ],
      fields_added_by_betanyc: by ? ["total_paid", ...(by === "agency" ? ["agency"] : [])] : ADDED_FIELDS,
      ...("groups" in found && by
        ? { ...groupFields(by, found.total, page, pageSize, found.groups), order: def.groups[by].byTime ? "earliest year first" : `largest ${groupsBy} first${input.amount_of === "base_salary" ? ". Not by base_salary: it is a rate, and is never added up" : ""}` }
        : "records" in found
          ? { ...pageFields(records, page, pageSize, found.records.length), order: input.amount_of ? `largest ${pay} first` : "newest year first, then largest total_paid first", records: found.records }
          : {}),
    },
    { ...found.table, def }
  );
}
