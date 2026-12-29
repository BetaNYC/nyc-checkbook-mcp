/**
 * The pieces the tools' input schemas share.
 */

import { z } from "zod";
import { LOCAL_PAGE_MAX, SUM_GROUPS } from "./local-spending.js";
import { CITY_BUDGET, CITY_REVENUE, NYCHA_BUDGET, NYCHA_REVENUE } from "./local-budget.js";
import { NYCEDC_SPENDING, NYCHA_SPENDING } from "./local-other-spending.js";
import { ANNUAL_PAYROLL, PAY, type PayOf } from "./local-payroll.js";
import { CITY_CONTRACTS, CITY_RECORDS, NYCEDC_CONTRACTS, NYCHA_CONTRACTS, NYCHA_RECORDS, type CityRecords, type NychaRecords } from "./local-contracts.js";
import { MAX_RECORDS_PER_CALL } from "./checkbook.js";
import { VENDOR_NAME_UNSUPPORTED_MESSAGE } from "./requests.js";

// ─── Shared schema fragments ─────────────────────────────────────────────────

// Bounded, not clamped. #19 established that this server rejects bad input rather
// than silently coercing it; an unbounded page/page_size reached the wire as
// max_records=-5 or records_from=-49, spending a request from a 1/sec budget on a
// call that cannot succeed.
export const pageSchema = z
  .number()
  .int()
  .min(1)
  .optional()
  .default(1)
  .describe("Page number, 1-based (default: 1)");
export const pageSizeSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_RECORDS_PER_CALL)
  .optional()
  .default(50)
  .describe("Results per page (default: 50, max: 20000)");
export const fiscalYearSchema = z.string().optional().describe("Fiscal year, e.g. '2024'");
// Agency codes, vendor names, contract field names and the fiscal year are explained in full
// once, in the server instructions (src/betanyc.ts, CHECKBOOK_GUIDE) (#59). Some AI apps ignore
// server instructions, so each tool that needs one also carries a short, must-have version.
// Every agency code example is a checked one (test/agency-codes.test.mjs).
export const AGENCY_CODE = "3-digit agency code, e.g. '056' for NYPD, '040' for Education";
/** Where to look up a contract by vendor name, said on the tools that take a vendor. */
export const VENDOR_NAME_TIP = "To find contracts by vendor name: search_spending payee_name, then its contract_id.";
/** Vendor names on contracts: a product is often sold through a reseller. */
export const RESELLER_TIP = "The vendor may be a reseller, not the product's maker.";
/** Record field names by contract shape. */
export const CONTRACT_FIELDS =
  "Fields: registered expense/all use prime_contract_*; registered revenue and pending use plain names (contract_id, purpose).";
export const agencyCodeSchema = z.string().optional().describe(AGENCY_CODE);
/** Checkbook NYC's spending category codes, from its own list
 * (https://www.checkbooknyc.com/ref_code_list/spending_category, read 2026-12-23). The old
 * description said 'c' = capital and 'e' = expense: 'c' is Contracts and 'e' matched nothing,
 * which read as "no spending" (test bench, 2026-12-23). "ts" (Total) is left out: the API docs
 * say to omit the criterion for total spending. */
export const SPENDING_CATEGORY_CODES = ["cc", "c", "p", "o", "ta"] as const;

export const liveSchema = z.boolean().optional().describe("true: ask Checkbook NYC's live API, not BetaNYC's copy");
/** Said on the contracts tools when the server has a copy of them. */
export const CONTRACTS_COPY_TIP =
  "Answers come from BetaNYC's copy, one record per contract, with counts and totals; group_by gives the largest vendors, agencies and so on. " +
  "vendor_code, or live=true, asks Checkbook NYC's live API. ";
export const ENTITY_COPY_TIP = "Answers come from BetaNYC's copy, with counts; group_by gives the largest vendors and so on. Codes the copy lacks, or live=true, ask Checkbook NYC's live API. ";
/** Said on search_spending when the server has a local copy. */
export const COPY_TIP = `Answers come from BetaNYC's copy (page_size up to ${LOCAL_PAGE_MAX}) unless live=true.`;

// Inputs a contracts tool has only where there is a copy.
const vendorMatchSchema = z.enum(["contains", "exact"]).optional().describe("How vendor_name matches, in any case: contains (default, and the safer choice: one vendor can be under several names, such as with and without INC.) or exact, which misses those");
const groupBySchema = <K extends string>(names: readonly K[]) =>
  z.enum(names as unknown as [K, ...K[]]).optional().describe("Count and add up by this instead of listing records; page_size is then how many groups");
export const cityCopyShape = {
  vendor_match: vendorMatchSchema,
  records: z.enum(Object.keys(CITY_RECORDS) as [CityRecords, ...CityRecords[]]).optional()
    .describe("What to list and count: contracts (default), delivery_orders (small orders under master agreements, 5.6 million), or sub_vendors (one per subcontract; vendor, M/WBE, amount and date filters are then the sub-vendor's)"),
  parent_contract_id: z.string().optional().describe("Master agreement ID: the orders under it"),
  group_by: groupBySchema(Object.keys(CITY_CONTRACTS.groups)),
  live: liveSchema,
};
export const nychaCopyShape = {
  vendor_match: vendorMatchSchema,
  records: z.enum(Object.keys(NYCHA_RECORDS) as [NychaRecords, ...NychaRecords[]]).optional().describe("What to list and count: contracts (default), releases (orders under a contract) or lines (items)"),
  group_by: groupBySchema(Object.keys(NYCHA_CONTRACTS.groups)),
  live: liveSchema,
};
export const nycedcCopyShape = { vendor_match: vendorMatchSchema, group_by: groupBySchema(Object.keys(NYCEDC_CONTRACTS.groups)), live: liveSchema };
const entitySchema = z.enum(["city", "nycha"]).optional().describe("Whose: city (default) or nycha (the Housing Authority)");
export const budgetCopyShape = {
  entity: entitySchema,
  keyword: z.string().optional().describe("Words in the department, budget name or expense category (NYCHA: also the funding source, responsibility center, program or project)"),
  group_by: groupBySchema(["budget_line", ...new Set([CITY_BUDGET, NYCHA_BUDGET].flatMap((t) => Object.keys(t.groups)))]),
  live: liveSchema,
};
export const revenueCopyShape = {
  entity: entitySchema,
  keyword: z.string().optional().describe("Words in the revenue category, class or source (NYCHA: also the budget name, funding source or responsibility center)"),
  group_by: groupBySchema([...new Set([CITY_REVENUE, NYCHA_REVENUE].flatMap((t) => Object.keys(t.groups)))]),
  live: liveSchema,
};
export const BUDGET_COPY_TIP = " Answers come from BetaNYC's copy, with totals; group_by gives totals by year, agency and so on. Filters take the names the records show. NYCHA too, with entity=\"nycha\". live=true asks Checkbook NYC's live API.";
const spendingEntitySchema = z
  .enum(["city", "nycedc", "nycha"])
  .optional()
  .describe("Whose: city (default), nycedc (Economic Development Corporation; its payments are in the City's too) or nycha (Housing Authority; calendar years)");
export const SPENDING_GROUPS = [...new Set([SUM_GROUPS, NYCEDC_SPENDING.groups, NYCHA_SPENDING.groups].flatMap((g) => Object.keys(g)))];
export const otherSpendingShape = {
  entity: spendingEntitySchema,
  payee_match: z.enum(["contains", "exact"]).optional().describe("How payee_name matches, in any case: contains (default, and the safer choice: one payee can be under several names, such as with and without INC.) or exact, which misses those"),
  spending_category: z.enum([...SPENDING_CATEGORY_CODES, "s8"]).optional().describe("cc Capital Contracts, c Contracts, p Payroll, o Others, ta Trust & Agency, s8 Section 8 (nycha only); omit for all"),
  keyword: z.string().optional().describe("nycedc and nycha only: words in the expense category (nycedc: also the contract's purpose and budget name; nycha: also the note on what the purchase was for, the funding source, responsibility center, program or project)"),
};
export const allFieldsShape = {
  all_fields: z.boolean().optional().describe("true adds the rest of the file's fields to each record, such as department, capital project and, for NYCHA in search_spending, the invoice number. When exactly one record matches, it has them without this. Not with live=true"),
};
/** A long text is one more thing to look for in 7 million records, and no name or title is this long. */
const shortText = () => z.string().max(200, "Write at most 200 letters.").optional();
/** search_annual_payroll's inputs. */
export const annualPayrollShape = {
  name: shortText().describe("Employee's name, in any case and order: 'last first' or 'first last'"),
  name_match: z.enum(["words", "starts_with"]).optional().describe("words (default): whole words of the name. starts_with: the start of each word is enough"),
  agency: shortText().describe("Agency name, or its payroll number, e.g. '056' for NYPD"),
  title: shortText().describe("Job title, or part of it"),
  borough: shortText().describe("Borough of the workplace"),
  fiscal_year: shortText().describe("Fiscal year, e.g. '2024'"),
  pay_basis: shortText().describe("per Annum, per Day, per Hour or Prorated Annual"),
  leave_status: shortText().describe("Status on June 30: ACTIVE, CEASED, ON LEAVE, ON SEPARATION LEAVE or SEASONAL"),
  amount_min: z.number().optional().describe("Least pay, in dollars"),
  amount_max: z.number().optional().describe("Most pay, in dollars"),
  amount_of: z.enum(Object.keys(PAY) as [PayOf, ...PayOf[]]).optional().describe("The pay amount_min and amount_max look at, and the list is sorted by, largest first (groups never by base_salary). total (default) is regular, overtime and other pay together"),
  group_by: groupBySchema(Object.keys(ANNUAL_PAYROLL.groups)),
  page: pageSchema,
  page_size: z.number().int().min(1).max(LOCAL_PAGE_MAX).optional().default(50).describe(`Results per page (default: 50, max: ${LOCAL_PAGE_MAX})`),
};
/** Page size where a copy answers: the copy's own limit, and the API's. */
export const copyPageSizeSchema = pageSizeSchema.describe(`Results per page (default: 50, max: ${LOCAL_PAGE_MAX}, or ${MAX_RECORDS_PER_CALL} with live=true)`);
/** A filter the API takes as a code, and the copy as a code or a name. */
export const codeFilter = (what: string, copy: unknown) => z.string().optional().describe(copy ? `${what}: a code, or the name the records show` : `${what} code`);
/** With a copy there is no default to fill in: an answer must know whether the caller asked for a category. */
export const categorySchema = <K extends string>(names: readonly [K, ...K[]], text: string, copy: unknown) =>
  (copy ? z.enum(names).optional().describe(`${text.replace(/\.$/, "")}. A contract asked for by its number is found without it`) : z.enum(names).optional().default("expense" as never).describe(text)) as z.ZodOptional<z.ZodEnum<[K, ...K[]]>>;
/** For a tool that takes `shape` only where there is a copy: typed as always there, and optional. */
export const ifCopy = <S extends z.ZodRawShape>(local: unknown, shape: S): S => (local ? shape : {}) as S;

/** The filters search_spending and sum_spending share. */
export const spendingFilters = {
  fiscal_year: fiscalYearSchema,
  agency_code: agencyCodeSchema,
  payee_name: z
    .string()
    .optional()
    .describe("Payee (vendor) name, or part of it. The way to find a vendor's contracts: read contract_id from the checks."),
  contract_id: z.string().optional().describe("Filter spending by contract ID"),
  issue_date_from: z
    .string()
    .optional()
    .describe("Check issue date range start (YYYY-MM-DD)"),
  issue_date_to: z
    .string()
    .optional()
    .describe("Check issue date range end (YYYY-MM-DD)"),
  amount_min: z.number().optional().describe("Minimum check amount"),
  amount_max: z.number().optional().describe("Maximum check amount"),
  expense_category: z.string().optional().describe("Expense category code"),
  spending_category: z
    .enum(SPENDING_CATEGORY_CODES)
    .optional()
    .describe(
      "cc Capital Contracts, c Contracts, p Payroll, o Others, ta Trust & Agency; omit for all"
    ),
  mwbe_category: z.string().optional().describe("M/WBE category code"),
};
/** The same where there is a copy, whose totals make this matter more. */
export const copyFilters = {
  ...spendingFilters,
  payee_name: z.string().optional().describe("Payee (vendor) name, or part of it"),
  expense_category: z.string().optional().describe("Expense category code (nycedc and nycha: or its name)"),
  amount_min: z.number().optional().describe("Minimum check amount (nycha: the invoice line's share, amount_spent)"),
  amount_max: z.number().optional().describe("Maximum check amount (nycha: the invoice line's share, amount_spent). For the City, without amount_min the range starts at 0, so negative checks (corrections) are left out"),
};
export type SpendingFilters = { [K in keyof typeof spendingFilters]?: z.infer<(typeof spendingFilters)[K]> };

// ─── Strict input schemas (issue #19) ────────────────────────────────────────

/**
 * Guidance for the undeclared parameter name a caller is most likely to guess.
 *
 * `vendor` is not a parameter, so zod used to strip it and the vendor_name guard
 * below never fired — search_contracts(vendor="…") returned 5,755,099 unrelated
 * rows (issue #19). A one-word typo defeated a deliberate guard.
 */
export const VENDOR_ALIAS_HINT =
  "'vendor' is not a parameter of search_contracts — the declared parameter is " +
  `'vendor_name'. ${VENDOR_NAME_UNSUPPORTED_MESSAGE}`;

/**
 * Build a tool inputSchema that REJECTS unknown keys instead of stripping them.
 *
 * zod strips unknown keys by default, so an invented parameter vanished silently
 * and the tool answered a different question with real, correctly formatted data
 * — undetectable by the calling model. `.strict()` makes it a parse error, which
 * parseArgs raises before the tool's own code runs.
 *
 * `aliases` maps a guess we have actually observed to guidance naming the real
 * parameter, so the caller lands on the fix rather than a bare unrecognized-key error.
 */
export function strictSchema<T extends z.ZodRawShape>(
  shape: T,
  aliases: Record<string, string> = {}
) {
  return z
    .object(shape, {
      errorMap: (issue, ctx) => {
        if (issue.code !== z.ZodIssueCode.unrecognized_keys) return { message: ctx.defaultError };
        const hints = issue.keys.map((k) => aliases[k]).filter(Boolean);
        return { message: hints.length ? `${ctx.defaultError}. ${hints.join(" ")}` : ctx.defaultError };
      },
    })
    .strict();
}
