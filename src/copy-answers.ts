/**
 * Answers from BetaNYC's local copies (src/local-*.ts), and when to ask the live API instead.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_COLUMNS, type Criteria } from "./checkbook.js";
import { aboutCopy, LOCAL_PAGE_MAX, LocalStoreError, REST_FIELDS, NotInCopyError, SUM_GROUPS, checkFilters, coverage, type LocalSpending, type SumGroup } from "./local-spending.js";
import type { LocalRow, LocalStore } from "./local-store.js";
import { aboutNames, aboutTable, copyGroups, copyPage, copySums, checkLiveRanges, checkValues, hasContract, isKnownName, liveLimits, openEnds, TEXT, type CopyTable, type NamesMet } from "./local-tables.js";
import { BLANK, BUDGET_TABLES, largestOf, sumsOf, type SimpleTable } from "./local-budget.js";
import { ANNUAL_PAYROLL } from "./local-payroll.js";
import { NYCEDC_SPENDING, NYCHA_SPENDING, OTHER_SPENDING_TABLES } from "./local-other-spending.js";
import {
  CITY_CONTRACTS, CITY_PENDING, cityGroupMeasures, cityListing, cityMeasures, cityOnly, CONTRACT_TABLES, countsOf, kindsIn, leftOut, NYCEDC_COLUMNS, NYCEDC_CONTRACTS,
  NYCHA_COLUMNS, NYCHA_CONTRACTS, NYCHA_LINE_MEASURES, NYCHA_MEASURES, NYCHA_RECORDS, ONE_CONTRACT_COLUMNS, ordersUnder, SUBS_PER_CONTRACT, subsOf, vendorCriteria, type CityRecords,
  type NychaRecords,
} from "./local-contracts.js";
import { textResult, showing, GuidanceError } from "./answers.js";
import { valueCriteria, rangeCriterion, GET_CONTRACT_MAX, runSearch, type ContractsSearchInput, contractsCriteria, nychaTooBroad } from "./requests.js";
import type { SpendingFilters } from "./schemas.js";

// ─── Spending: BetaNYC's local copy, or the live API (#32) ───────────────────

/** What the spending tools filter by, as criteria for the API or a copy. */
export function spendingCriteria(input: Omit<SpendingFilters, "spending_category"> & { spending_category?: string; payee_match?: "contains" | "exact" }): Criteria[] {
  if (input.payee_match && !input.payee_name) throw new GuidanceError("payee_match needs a payee_name. Add one, or leave out payee_match.");
  const criteria = valueCriteria(input as Record<string, unknown>, {
    fiscal_year: "fiscal_year",
    agency_code: "agency_code",
    // The API has no exact match: only a copy knows payee_name_exact.
    payee_name: input.payee_match === "exact" ? "payee_name_exact" : "payee_name",
    contract_id: "contract_id",
    expense_category: "expense_category",
    spending_category: "spending_category",
    mwbe_category: "mwbe_category",
  });
  for (const range of [
    rangeCriterion("issue_date", input.issue_date_from, input.issue_date_to, "1990-01-01", "2099-12-31"),
    rangeCriterion("check_amount", input.amount_min, input.amount_max, "0", "99999999999"),
  ]) {
    if (range) criteria.push(range);
  }
  return criteria;
}

const ASK_LIVE = "For Checkbook NYC's live API instead, call again with live=true.";
const SUB_VENDOR_NOTE =
  'Records with sub_vendor "Yes" repeat money already in the prime vendor\'s checks: do not add them to the others.';

/**
 * One page of checks. With a local copy, from it, unless the caller asked for live. When the copy
 * cannot answer (no usable file, or a code it does not have), from the live API, and the answer
 * says so. A busy or starting server, or a question that is too big is an error, not a call to the API: sending
 * those on would only move the load to Checkbook NYC.
 */
export async function spendingPage(
  local: LocalSpending | undefined,
  tool: string,
  criteria: Criteria[],
  input: { page: number; page_size: number; live?: boolean; all_fields?: boolean },
  signal: AbortSignal | undefined,
  extra?: Record<string, unknown>
): Promise<CallToolResult> {
  const { page, page_size } = input;
  const live = async (note?: Record<string, unknown>) => {
    if (criteria.some((c) => c.name === "payee_name_exact")) throw new GuidanceError(`${note ? `${String(note.answered_by).replace(/^Checkbook NYC's live API: /, "").replace(/\.$/, "")}, and ` : ""}Checkbook NYC's live API cannot match a whole payee name. Leave out payee_match.`);
    return runSearch(tool, "Spending", DEFAULT_COLUMNS["Spending"], criteria, page, page_size, { ...extra, ...note, ...(input.all_fields ? { fields_note: "all_fields works only with BetaNYC's copy. These are the fields this server asks the live API for." } : {}) }, local && signal);
  };
  if (!local) return live();
  if (input.live && input.all_fields) throw new GuidanceError("all_fields works only with BetaNYC's copy. Leave out live=true.");
  checkFilters(criteria); // before choosing a side: a value that is wrong on both is never sent on
  const names = criteria.filter((c) => Object.hasOwn(SPENDING_CODES, c.name) && !SPENDING_CODES[c.name].test(c.value ?? "")).map((c) => c.name);
  if (names.length) throw new GuidanceError(`${tool} takes ${names.join(" and ")} only as a code, not a name. Use the code${tool === "get_agency_spending" ? "" : ", or leave it out"}: sum_spending can group by it and lists the names.`);
  if (input.live) return live();
  let found;
  try {
    // Refused, not cut down without saying so: a caller counting pages by its own page_size would skip rows.
    if (page_size > LOCAL_PAGE_MAX) {
      await local.store.table("spending", signal); // no usable copy: the live API takes this page size
      throw new GuidanceError(
        `page_size can be at most ${LOCAL_PAGE_MAX.toLocaleString("en-US")} from BetaNYC's copy. Use page_size=${LOCAL_PAGE_MAX} and page through, or use sum_spending for totals${criteria.some((c) => c.name === "payee_name_exact") ? "" : ", or send live=true for Checkbook NYC's live API (up to 20,000)"}.`
      );
    }
    found = await withRest(input.all_fields, (all) => local.search(criteria, page, page_size, signal, all), (r) => (r.records.length === 1 ? r.total : 0));
  } catch (err) {
    // A canceled question sends nothing to Checkbook NYC.
    if (signal?.aborted) throw new LocalStoreError("canceled", "the question was canceled");
    if (err instanceof NotInCopyError) return live({ answered_by: `Checkbook NYC's live API: ${err.message}.` });
    if (err instanceof LocalStoreError && err.problem === "unavailable") {
      return live({ answered_by: "Checkbook NYC's live API: BetaNYC's copy of the spending data is not available on this server right now." });
    }
    throw err;
  }
  const { table, total, records } = found;
  return textResult(
    tool,
    {
      ...extra,
      answered_by: aboutCopy(table, criteria.some((c) => c.name === "payee_name_exact") ? "" : ASK_LIVE).trim(),
      ...payeesMet(found, criteria),
      total_records: total,
      page,
      page_size,
      has_more: total > page * page_size,
      showing: showing(total, page, page_size, records.length, LOCAL_PAGE_MAX),
      order: "newest first, then largest first",
      ...(records.some((r) => r.sub_vendor === "Yes") ? { sub_vendor_note: SUB_VENDOR_NOTE } : {}),
      ...moreFields(REST_FIELDS, records),
      records,
    },
    table
  );
}

/** A list has the main fields. The one record a search finds, and every record when all_fields asks, has them all. */
async function withRest<T>(asked: boolean | undefined, search: (all: boolean) => Promise<T>, totalOf: (r: T) => number): Promise<T> {
  const found = await search(asked === true);
  if (asked !== undefined || totalOf(found) !== 1) return found;
  return search(true).catch((e) => {
    if (e instanceof LocalStoreError && e.problem !== "canceled") return found; // busy, say: the main fields are still an answer
    throw e;
  });
}
/** Says which fields a list leaves out, and how to get them. */
const moreFields = (rest: readonly string[], records: readonly LocalRow[]): Record<string, unknown> =>
  records.length && !(rest[0] in records[0]) ? { more_fields: `Each record also has ${rest.join(", ")}. Add all_fields=true to see them.` } : {};

/** What the spending tools take as a code only, and how such a code looks. A name is never sent to the API as one. */
const SPENDING_CODES: Readonly<Record<string, RegExp>> = { agency_code: /^\d{3}$/, mwbe_category: /^[\d~]+$/, expense_category: /^(\S{1,4}|\d+)$/ };

/** What an answer says of the payee names a filter met. */
function payeesMet(found: { names?: NamesMet }, criteria: readonly Criteria[]): Record<string, unknown> {
  const c = criteria.find((x) => x.name === "payee_name" || x.name === "payee_name_exact");
  return aboutNames(found.names, { value: c?.value ?? "", exact: c?.name === "payee_name_exact", what: "payee", counted: "records" }) ?? {};
}

/** Most groups one sum_spending answer lists. */
export const SUM_LIMIT_MAX = 500;

export async function spendingSum(
  local: LocalSpending,
  criteria: Criteria[],
  groupBy: SumGroup | undefined,
  limit: number,
  signal: AbortSignal | undefined
): Promise<CallToolResult> {
  let sum;
  try {
    sum = await local.sum(criteria, groupBy, limit, signal);
  } catch (err) {
    if (err instanceof NotInCopyError) {
      throw new GuidanceError(`${err.message}, and Checkbook NYC's API cannot add up checks. ${err.advice}`);
    }
    throw err;
  }
  const { table, groups } = sum;
  const n = (x: number) => x.toLocaleString("en-US");
  const hidden = groups ? groups.total - groups.rows.length : 0;
  return textResult(
    "sum_spending",
    {
      answered_by: aboutCopy(table, `Checkbook NYC's live API cannot add up checks${criteria.some((c) => c.name === "payee_name_exact") ? "" : "; to see newer ones, use search_spending with live=true"}.`),
      total_amount: sum.total,
      checks: sum.checks,
      ...payeesMet(sum, criteria),
      sub_vendor_records_left_out: {
        checks: sum.subVendor.checks,
        amount: sum.subVendor.amount,
        why: "Their money is already in the checks to the prime vendor. Those checks can be outside this filter.",
      },
      coverage: coverage(table),
      ...(groups && groupBy
        ? {
            group_by: groupBy,
            showing:
              hidden > 0
                ? `Showing ${n(groups.rows.length)} of ${n(groups.total)} groups, ${SUM_GROUPS[groupBy].byTime ? "earliest" : "largest"} first. The other ${n(hidden)} add up to ${groups.restAmount}. For more, raise limit (up to ${SUM_LIMIT_MAX}) or add a filter.`
                : `Showing all ${n(groups.total)} groups.`,
            groups: groups.rows.map((g) => ({ [groupBy]: g.group, amount: g.amount, checks: g.checks })),
          }
        : {}),
    },
    table
  );
}

// ─── Contracts: BetaNYC's local copies, or the live API (#77) ────────────────

/** What to say when a copy cannot answer now, for a table other than spending. */
export const COPY_PROBLEMS = (what: string): Partial<Record<LocalStoreError["problem"], string>> => ({
  starting: `This server is still checking its copy of ${what}. Nothing is wrong with your question. Try again in a minute.`,
  busy: "This server is busy: too many questions at once. Nothing is wrong with your question. Try again in a minute.",
  "too-big": "That question is too big for this server's memory limit. Make it smaller: add a filter, or ask for fewer records or groups.",
  "too-slow": "That question took too long, so it was stopped. Make it smaller: add a filter, or ask for fewer records or groups.",
});

/**
 * An answer from a copy, or from the live API when there is no copy, the caller asked for live, or
 * the copy cannot answer (then the answer says so). `copyOnly` names the inputs this server cannot
 * ask the API for: with one of those, the caller is told what to do instead, and nothing is sent.
 */
export async function copyOrLive(
  local: LocalSpending | undefined,
  def: CopyTable,
  input: { live?: boolean; page_size?: number },
  copyOnly: string[],
  signal: AbortSignal,
  fromCopy: (store: LocalStore) => Promise<CallToolResult | undefined>,
  askApi: (note?: Record<string, unknown>) => Promise<CallToolResult>
): Promise<CallToolResult> {
  if (!local) return askApi();
  checkValues({ ...input }); // before choosing a side: a value that is wrong on both is never sent on
  // The copy takes names where the API takes codes only: a name is never sent there as a code. The
  // names come from the copy, so wait for its first check.
  if (Object.keys(def.codes ?? {}).some((k) => /\D/.test(String((input as Record<string, unknown>)[k] ?? "")))) {
    await local.store.table(def.spec.name, signal).catch((err) => {
      if (signal.aborted) throw new LocalStoreError("canceled", "the question was canceled");
      if (err instanceof LocalStoreError && err.problem === "starting") throw new GuidanceError(COPY_PROBLEMS(def.title).starting ?? err.message);
    });
  }
  const named = namesGiven(def, input, local.store);
  const live = (note?: Record<string, unknown>) => {
    if (named.length) {
      const why = note ? `${String(note.answered_by).replace(/^Checkbook NYC's live API: /, "").replace(/\.$/, "")}, and ` : "";
      throw new GuidanceError(`${why}${why ? "the" : "The"} live API takes ${named.join(" and ")} only as a code, not a name. Use the code, or leave it out.${named.includes("vendor_code") ? " For a name, use vendor_name." : ""}`);
    }
    checkLiveRanges({ ...input });
    const limits = liveLimits({ ...input });
    return askApi(limits ? { ...note, live_limits: limits } : note);
  };
  const [one, only] = [copyOnly.length === 1, copyOnly.join(" and ")];
  if (input.live) {
    if (copyOnly.length) throw new GuidanceError(`${only} ${one ? "works" : "work"} only with BetaNYC's copy: this server cannot ask Checkbook NYC's API for ${one ? "it" : "them"}. Leave out live=true${copyOnly.some((k) => k.startsWith("entity=")) ? "" : `, or leave out ${only}`}.`);
    return live();
  }
  let why: string;
  try {
    if ((input.page_size ?? 0) > LOCAL_PAGE_MAX) {
      await local.store.table(def.spec.name, signal); // no usable copy: the live API takes this page size
      throw new GuidanceError(
        `page_size can be at most ${LOCAL_PAGE_MAX.toLocaleString("en-US")} from BetaNYC's copy. Use page_size=${LOCAL_PAGE_MAX} and page through${copyOnly.length || named.length ? "" : ", or send live=true for Checkbook NYC's live API (up to 20,000)"}.`
      );
    }
    const answer = await fromCopy(local.store);
    if (answer) return answer;
    why = "BetaNYC's copy has no such contract";
    if (copyOnly.length) throw new GuidanceError(`${why}. It may be newer than the copy: leave out ${only} to look it up in Checkbook NYC's live API.`);
  } catch (err) {
    if (signal.aborted) throw new LocalStoreError("canceled", "the question was canceled"); // nothing is sent
    if (err instanceof NotInCopyError) {
      if (copyOnly.length) throw new GuidanceError(`${err.message}. ${err.advice}`);
      why = err.message;
    } else if (err instanceof LocalStoreError && err.problem === "unavailable") {
      why = `BetaNYC's copy of ${def.title} is not available on this server right now`;
      // Never "leave out entity": that would answer for the City instead.
      const orLeaveOut = copyOnly.some((k) => k.startsWith("entity=")) ? "" : `, or leave out ${only}`;
      if (copyOnly.length) throw new GuidanceError(`${why}, and this server cannot ask Checkbook NYC's API for ${only}. Try again in a few minutes${orLeaveOut}.`);
    } else {
      const say = err instanceof LocalStoreError ? COPY_PROBLEMS(def.title)[err.problem] : undefined;
      throw say ? new GuidanceError(say) : err;
    }
  }
  return live({ answered_by: `Checkbook NYC's live API: ${why}.` });
}

/** How to ask the live API, said only where the same question can be put to it. `refused`: this server never sends it. */
const liveTip = (def: CopyTable, input: object, store: LocalStore, refused = false) =>
  refused || usedCopyOnly({ ...input }, ["vendor_match", "records", "parent_contract_id", "group_by", "keyword"]).length || (def.source.startsWith("contracts") && usedCopyOnly({ ...input }, ["vendor_name"]).length) || namesGiven(def, input, store).length ? "" : ASK_LIVE;

/** The inputs that hold a name where the live API takes only a code. */
function namesGiven(def: CopyTable, input: object, store: LocalStore): string[] {
  return Object.entries(def.codes ?? {}).filter(([k, code]) => {
    const v = (input as Record<string, unknown>)[k];
    return typeof v === "string" && v !== "" && (!code.test(v) || isKnownName(store.peek(def.spec.name), k.replace(/_code$/, ""), v));
  }).map(([k]) => k);
}

/** The fields every listing from a copy has. */
export const pageFields = (total: number, page: number, page_size: number, returned: number) => ({
  total_records: total,
  page,
  page_size,
  has_more: total > page * page_size,
  showing: showing(total, page, page_size, returned, LOCAL_PAGE_MAX),
});
export const groupFields = (by: string, total: number, page: number, page_size: number, groups: LocalRow[]) => ({
  group_by: by,
  total_groups: total,
  page,
  page_size,
  has_more: total > page * page_size,
  showing: total === 0 ? "No records match." : showing(total, page, page_size, groups.length, LOCAL_PAGE_MAX).replace("records", "groups"),
  groups: groups.map(({ group, ...rest }) => ({ [by]: group, ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v])) })),
});

const CITY_YEAR_NOTE =
  "Checkbook NYC's all-years file has no year column. Here fiscal_year is BetaNYC's own reading: contracts registered between July 1 and June 30 of that year. Checkbook NYC's own list for a year also has other versions of contracts, so its count differs.";
const MASTER_NOTE =
  "Never add master agreements to the rest: a master agreement's amount is a ceiling, and what was spent on it is mostly the same money as on the orders under it. For money paid, use sum_spending.";
const NAME_NOTE = "A name match does not prove that two records are the same company or group.";
const SUB_NOTE =
  "Sub-vendor amounts are part of the prime contract, so never add them to it. Sub-vendor records include ones the agency rejected or canceled: see sub_contract_status, or group_by it.";
const DELIVERY_NOTE = "Delivery orders are orders under a master agreement. In this file they have no amount and no dates, only what was spent.";

/** One contract's sub-vendor records, without what its own record already says. */
function subVendors(rows: readonly LocalRow[]): Record<string, unknown> {
  if (!rows.length) return {};
  const own = ["of_contract", "of_total", "prime_contract_id", "prime_vendor", "prime_contracting_agency", "prime_contract_purpose"];
  return { sub_vendor_records: Number(rows[0].of_total), sub_vendors: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !own.includes(k)))) };
}

interface CityInput extends ContractsSearchInput {
  vendor_match?: "contains" | "exact";
  records?: CityRecords;
  parent_contract_id?: string;
  group_by?: string;
  live?: boolean;
  page: number;
  page_size: number;
}

/** Filters that rest on a date or an amount, which delivery orders do not have in the file. */
const NOT_ON_DELIVERY_ORDERS = [
  "fiscal_year", "amount_min", "amount_max", "start_date_from", "start_date_to", "end_date_from", "end_date_to", "registration_date_from", "registration_date_to",
  "award_method", "contract_type", "industry", "contract_includes_sub_vendors",
];

/** Refuses filters the other status has: the request to the API would leave them out without a word. */
export function checkStatusFilters(input: ContractsSearchInput): void {
  const pending = input.status === "pending";
  const other = usedCopyOnly({ ...input }, pending ? ["registration_date_from", "registration_date_to", "contract_includes_sub_vendors"] : ["received_date_from", "received_date_to"]);
  if (other.length) throw new GuidanceError(`${other.join(" and ")} ${other.length === 1 ? "is" : "are"} only for ${pending ? "registered" : "pending"} contracts. Leave ${other.length === 1 ? "it" : "them"} out, or change status.${pending ? " Pending contracts have received_date_from and received_date_to." : ""}`);
}

/** search_contracts from the copy. Undefined when a contract asked for by its number is not there. */
export async function cityFromCopy(store: LocalStore, input: CityInput, signal: AbortSignal): Promise<CallToolResult | undefined> {
  const pending = input.status === "pending";
  const def = pending ? CITY_PENDING : CITY_CONTRACTS;
  const what = (input.records ?? "").replace("sub_vendors", "sub-vendor records").replace("_", " ");
  if (pending && input.records && input.records !== "contracts") throw new GuidanceError(`Pending contracts have no ${what} here. Leave out records.`);
  if (input.category === "revenue" && input.records && input.records !== "contracts") throw new GuidanceError(`Revenue contracts have no ${what}. Leave out category, or records.`);
  // A contract number says what kind it is, so it is found without saying `records` or `category`.
  const id = input.contract_id || undefined;
  const records: CityRecords = input.records ?? (id?.startsWith("DO") ? "delivery_orders" : "contracts");
  const { category } = input;
  const only = cityOnly(records, category);
  const noUse: string[] = records === "delivery_orders" ? usedCopyOnly({ ...input }, NOT_ON_DELIVERY_ORDERS) : [];
  if (records === "delivery_orders" && input.group_by && NOT_ON_DELIVERY_ORDERS.includes(input.group_by)) noUse.push(`group_by="${input.group_by}"`);
  if (input.group_by && !Object.hasOwn(def.groups, input.group_by)) throw new GuidanceError(`Pending contracts can be grouped by ${Object.keys(def.groups).join(", ")}.`);
  if (input.group_by === "sub_contract_status" && records !== "sub_vendors") throw new GuidanceError('Only sub-vendor records have a sub_contract_status. Call again with records="sub_vendors".');
  if (noUse.length) throw new GuidanceError(`Delivery orders have no dates, amounts, types or industries in this file, so ${noUse.join(" and ")} cannot be used with them. Use agency_code, vendor_name or parent_contract_id.`);
  const criteria = [
    ...openEnds(contractsCriteria(input), { ...input }).filter((c) => c.name !== "status" && c.name !== "category"),
    ...vendorCriteria(input),
    ...valueCriteria({ parent_contract_id: input.parent_contract_id }, { parent_contract_id: "parent_contract_id" }),
  ];
  const { page, page_size: pageSize } = input;
  const kinds = nameKinds(records, category, pending);
  const base = { criteria, only, page, pageSize, measures: cityMeasures(pending), kind: "kind", ...vendorAsked(input, kinds[0].count, kinds.slice(1)) };
  const by = input.group_by;
  const listing = cityListing(records, category, pending);
  const withSubs = !by && !pending && input.include_sub_vendors === true && records === "contracts" && category !== "revenue";
  const found = by
    ? { ...(await copyGroups(store, def, { ...base, by, ...cityGroupMeasures(records, category, pending) }, signal)), records: [] as LocalRow[], more: [] as LocalRow[][] }
    : { ...(await copyPage(store, def, { ...base, columns: listing.columns, order: listing.order, ...(withSubs ? { more: (ids) => [subsOf(ids, SUBS_PER_CONTRACT)] } : {}) }, signal)), groups: [], total: 0 };
  const { total, matching, others } = countsOf(found.counts, kindsIn(only));
  // A sub-vendor's record alone is not the contract: the copy lacks it, so the live API is asked.
  if (id && total === 0 && !(await hasContract(store, def, id, signal, "contract_id", records === "sub_vendors" ? "true" : "kind <> 'sub_vendor'"))) return undefined;
  const asked = new Set(found.counts.filter((r) => kindsIn(only).includes(String(r.kind))).map((r) => r.kind));
  const subsFor = (id: unknown) => found.more[0].filter((r) => r.of_contract === id);
  return textResult(
    "search_contracts",
    {
      answered_by: aboutTable(def, found.table, liveTip(def, input, store, !pending && category === "revenue" && !!input.fiscal_year)),
      counts: matching,
      ...vendorNames(found, input, kinds[0].name, kinds.slice(1).map((k) => k.name)),
      ...(others.length ? { also_match_but_not_counted: others } : {}),
      notes: [
        ...(input.fiscal_year || by === "fiscal_year" ? [CITY_YEAR_NOTE] : []),
        ...(asked.has("master") ? [MASTER_NOTE] : []),
        ...(by && records === "contracts" && category !== "revenue" ? [def.groups[by].byTime ? "Oldest first." : "Largest first by contracts and orders together."] : []),
        ...(records === "sub_vendors" || withSubs ? [SUB_NOTE] : []),
        ...(records === "delivery_orders" ? [DELIVERY_NOTE] : []),
        ...(withSubs ? [`At most the ${SUBS_PER_CONTRACT} largest sub-vendor records are listed with each contract; sub_vendor_records says how many there are. For all of them: contract_id and records="sub_vendors".`] : []),
        ...(others.length ? [pending ? "To see the others, call again with another category." : `To see the others, call again with records="contracts", "delivery_orders" or "sub_vendors", or another category.`] : []),
        ...(input.vendor_name || by === "vendor" || by === "prime_vendor" ? [NAME_NOTE] : []),
      ],
      ...(by
        ? groupFields(by, found.total, page, pageSize, found.groups)
        : {
            ...pageFields(total, page, pageSize, found.records.length),
            order: listing.says,
            records: withSubs ? found.records.map((r) => ({ ...r, ...subVendors(subsFor(r.prime_contract_id)) })) : found.records,
          }),
    },
    { ...found.table, def }
  );
}

/** What to count beside each vendor name: every kind of record by itself, as in the counts of the answer. */
function nameKinds(records: CityRecords, category: string, pending: boolean): { name: string; count: string }[] {
  if (records !== "contracts") return [{ name: "records", count: "count(*)" }];
  const of = (kind: string) => `count(${pending ? "distinct contract_id" : "*"}) filter (kind = '${kind}')`;
  const [expense, revenue] = [[["contracts", "contract"], ["orders", "order"], ["master_agreements", "master"]], [["revenue_contracts", "revenue"]]];
  return [...(category === "revenue" ? [] : expense), ...(category === "expense" ? [] : revenue)].map(([name, kind]) => ({ name, count: of(kind) }));
}

/** Refuses a category the caller gave when the contract's number says it is another. */
export function checkCategory(contract_id: string, category: string | undefined): void {
  if (category === "expense" && contract_id.startsWith("RCT")) throw new GuidanceError(`${contract_id.slice(0, 40)} is not an expense contract: revenue contracts' numbers start with RCT. Leave out category.`);
  if (category === "revenue" && !contract_id.startsWith("RCT")) throw new GuidanceError(`${contract_id.slice(0, 40)} is not a revenue contract: their numbers start with RCT. Leave out category.`);
}

/** The category when the caller gives none: expense, or what a contract number shows. A registered revenue
 * contract's starts with RCT, in the copy and the API. A few pending ones do not, so a pending
 * contract is looked for in all of them. */
export const categoryOf = (contract_id: string | undefined, pending: boolean): "expense" | "revenue" | "all" =>
  contract_id?.startsWith("RCT") ? "revenue" : contract_id && pending ? "all" : "expense";

/** For a filter by vendor name: the question which names it met, and what the answer says of them. */
const vendorAsked = (input: { vendor_name?: string; vendor_match?: string }, count?: string, apart?: { name: string; count: string }[]) =>
  input.vendor_name ? { names: { column: "vendor", value: input.vendor_name, count: count ?? "count(*)", ...(apart ? { apart } : {}) } } : {};
/** `counted` names what the numbers beside the names are. */
const vendorNames = (found: { names?: NamesMet }, input: { vendor_name?: string; vendor_match?: string }, counted: string, apart?: string[]) =>
  aboutNames(found.names, { value: input.vendor_name ?? "", exact: input.vendor_match === "exact", what: "vendor", counted, ...(apart ? { apart } : {}) }) ?? {};

/** Most sub-vendor records get_contract lists. */
const SUBS_IN_ONE_CONTRACT = 50;

/** get_contract from the copy. Undefined when it is not there. */
export async function oneFromCopy(store: LocalStore, contract_id: string, pending: boolean, asked: "expense" | "revenue" | undefined, signal: AbortSignal): Promise<CallToolResult | undefined> {
  const def = pending ? CITY_PENDING : CITY_CONTRACTS;
  const kind: CityRecords = contract_id.startsWith("DO") ? "delivery_orders" : "contracts";
  const category = asked ?? categoryOf(contract_id, pending);
  const only = cityOnly(kind, category);
  const listing = cityListing(kind, category, pending);
  const { table, counts, records, more } = await copyPage(
    store,
    def,
    {
      criteria: [{ name: "contract_id", type: "value", value: contract_id }],
      only, page: 1, pageSize: GET_CONTRACT_MAX, measures: cityMeasures(pending), kind: "kind", columns: pending ? listing.columns : `${listing.columns}, ${ONE_CONTRACT_COLUMNS}`, order: listing.order,
      ...(pending ? {} : { more: (ids) => [subsOf(ids, SUBS_IN_ONE_CONTRACT), ordersUnder(ids)] }),
    },
    signal
  );
  if (records.length === 0) {
    if (!(await hasContract(store, def, contract_id, signal, "contract_id", "kind <> 'sub_vendor'"))) return undefined;
    throw new GuidanceError(`${contract_id.slice(0, 40)} is not ${asked === "expense" ? "an expense" : "a revenue"} contract. Leave out category.`);
  }
  const [subs = [], orders = []] = more;
  const { total } = countsOf(counts, kindsIn(only));
  return textResult(
    "get_contract",
    {
      contract_id,
      answered_by: aboutTable(def, table, "For newer versions, call again with live=true."),
      total_records: total,
      showing:
        total > records.length
          ? `Showing the first ${records.length} of ${total} records for this contract. For all of them, use search_contracts with contract_id="${contract_id}"${pending ? ' and status="pending"' : ""}.`
          : showing(total, 1, GET_CONTRACT_MAX, records.length),
      records,
      ...(subs.length
        ? {
            ...subVendors(subs),
            sub_vendors_note: `${SUB_NOTE}${Number(subs[0].of_total) > subs.length ? ` The ${subs.length} largest are listed; for all, use search_contracts with this contract_id and records="sub_vendors".` : ""}`,
          }
        : {}),
      ...(orders.length
        ? {
            orders_under_it: countsOf(orders, ["order", "delivery_order"]).matching,
            orders_note: `This is a master agreement. To list the orders under it: search_contracts with parent_contract_id="${contract_id}", and records="delivery_orders" for delivery orders.`,
          }
        : {}),
    },
    { ...table, def }
  );
}

const NYCHA_YEAR_NOTE =
  "Checkbook NYC's all-years file has no year column. Here fiscal_year is BetaNYC's own reading: the calendar year (NYCHA's fiscal year) in which the record was approved or, with no approval date, started. Checkbook NYC's own list for a year can differ: it has the agreements in effect at any time in that year, with all their releases and lines, and the purchase orders approved in it.";
const NYCEDC_YEAR_NOTE =
  "Checkbook NYC's all-years file has no year column. Here fiscal_year is BetaNYC's own reading: contracts that start between July 1 and June 30 of that year. Checkbook NYC's own list for a year can differ.";

type EntityInput = { contract_id?: string; entity_contract_number?: string; vendor_name?: string; vendor_match?: "contains" | "exact"; fiscal_year?: string; group_by?: string; page: number; page_size: number };

/** What only NYCHA's lines say. */
const NYCHA_LINES_ONLY = ["responsibility_center", "funding_source"];

const LINES_NOTE =
  "Some orders' lines do not add up to the order in Checkbook NYC's file, for some because one line is there two times. Each sum here leaves out every line of the orders that do not add up to that amount: lines_left_out_of_current_amount and lines_left_out_of_invoiced_amount say how many, and a listed line says current_amount_adds_up and invoiced_amount_adds_up. For the money of those orders, use records=\"releases\", or records=\"contracts\" for purchase orders.";

/** What some NYCHA records never have. A search by it finds none of them, which is not the same as there being none:
 * refused when only those were asked for, and otherwise said in a note. */
function notInRecords(records: NychaRecords, input: object): string[] {
  const given = (...names: string[]) => usedCopyOnly({ ...input }, names);
  const type = String((input as { purchase_order_type?: string }).purchase_order_type ?? "").toUpperCase();
  const notes: string[] = [];
  const purchase = given("start_date_from", "start_date_to", "end_date_from", "end_date_to");
  if (purchase.length) {
    const why = "no start or end date in Checkbook NYC's file";
    if (type === "PURCHASE ORDER") throw new GuidanceError(`Purchase orders have ${why}, so ${purchase.join(" and ")} cannot find them. Leave ${purchase.length === 1 ? "it" : "them"} out; purchase orders have approved_date_from and approved_date_to.`);
    if (!type) notes.push(`Purchase orders are not in this answer: they have ${why}, so ${purchase.join(" and ")} cannot find them.`);
  }
  const approved = given("approved_date_from", "approved_date_to");
  if (approved.length && records === "contracts") {
    const why = "Blanket and planned agreements have no approval date of their own in Checkbook NYC's file; their releases do";
    if (type === "BLANKET AGREEMENT" || type === "PLANNED AGREEMENT") throw new GuidanceError(`${why}. Call again with records="releases", or use start_date_from and start_date_to.`);
    if (!type) notes.push(`${why}, so they are not in this answer. For them, call again with records="releases".`);
  }
  return notes;
}

export async function nychaFromCopy(store: LocalStore, input: EntityInput & { records?: NychaRecords; responsibility_center?: string }, criteria: Criteria[], signal: AbortSignal): Promise<CallToolResult | undefined> {
  const def = NYCHA_CONTRACTS;
  const records = input.records ?? "contracts";
  const lineOnly = records === "lines" ? undefined : input.responsibility_center && isKnownName(store.peek(def.spec.name), "responsibility_center", input.responsibility_center) ? "responsibility_center" : NYCHA_LINES_ONLY.find((k) => k === input.group_by);
  if (lineOnly) throw new GuidanceError(`Only lines have a ${lineOnly.replace("_", " ")}. Call again with records="lines".`);
  const missing = notInRecords(records, input);
  const { page, page_size: pageSize, group_by: by } = input;
  const measures = records === "lines" ? NYCHA_LINE_MEASURES : NYCHA_MEASURES;
  const base = { criteria: [...openEnds(criteria, { ...input }).filter((c) => c.name !== "vendor_name"), ...vendorCriteria(input)], only: NYCHA_RECORDS[records], page, pageSize, measures, kind: "kind", ...vendorAsked(input) };
  const found = by
    ? await copyGroups(store, def, { ...base, by, groupMeasures: `count(*) as ${records}, ${measures}`, largest: `nullif(current_amount, '')::decimal(38,2) desc nulls last, ${records} desc` }, signal)
    : await copyPage(store, def, { ...base, columns: NYCHA_COLUMNS[records], order: "coalesce(t.approved_date, t.start_date) desc nulls last, t.current_amount desc" }, signal);
  const { total, matching, others } = countsOf(found.counts, kindsIn(base.only));
  if ("groups" in found) found.groups = found.groups.map((g) => ({ ...Object.fromEntries(Object.entries(g).filter(([k]) => !k.startsWith("lines_left_out"))), ...leftOut(g) }));
  const some = matching.some((m) => Object.keys(leftOut(m as LocalRow)).length);
  if (input.contract_id && found.counts.length === 0 && !(await hasContract(store, def, input.contract_id, signal))) return undefined;
  return textResult(
    "search_nycha_contracts",
    {
      answered_by: aboutTable(def, found.table, liveTip(def, input, store, nychaTooBroad(criteria))),
      counts: matching,
      ...vendorNames(found, input, records),
      ...(others.length ? { also_match_but_not_counted: others } : {}),
      notes: [
        ...(input.fiscal_year || by === "fiscal_year" ? [NYCHA_YEAR_NOTE] : []),
        ...missing,
        ...(some ? [LINES_NOTE] : []),
        ...(others.length ? [`Each kind repeats the same money. To see another, call again with records="contracts", "releases" or "lines".`] : []),
        ...(input.vendor_name || by === "vendor" ? [NAME_NOTE] : []),
      ],
      ...("groups" in found && by
        ? groupFields(by, found.total, page, pageSize, found.groups)
        : "records" in found
          ? { ...pageFields(total, page, pageSize, found.records.length), order: "newest first", records: found.records }
          : {}),
    },
    { ...found.table, def }
  );
}

export async function nycedcFromCopy(store: LocalStore, input: EntityInput, criteria: Criteria[], signal: AbortSignal): Promise<CallToolResult | undefined> {
  const def = NYCEDC_CONTRACTS;
  const { page, page_size: pageSize, group_by: by } = input;
  // CTA1 is an order under a master agreement, MMA1 a master agreement: never one count.
  const count = "count(distinct contract_id) filter (document_code <> 'MMA1') as contracts, count(distinct contract_id) filter (document_code = 'MMA1') as master_agreements, count(commodity_line) as lines";
  const base = {
    criteria: [...openEnds(criteria, { ...input }).filter((c) => !["status", "category", "prime_vendor"].includes(c.name)), ...vendorCriteria(input, "prime_vendor")],
    only: "true", page, pageSize, measures: count, kind: "'line'",
    ...vendorAsked(input, "count(distinct contract_id) filter (document_code <> 'MMA1')", [{ name: "master_agreements", count: "count(distinct contract_id) filter (document_code = 'MMA1')" }]),
  };
  const found = by
    ? await copyGroups(store, def, { ...base, by, groupMeasures: count, largest: "contracts desc, lines desc" }, signal)
    : await copyPage(store, def, { ...base, columns: NYCEDC_COLUMNS, order: "t.start_date desc, t.contract_id" }, signal);
  const [all] = found.counts;
  if (input.contract_id && !all && !(await hasContract(store, def, input.contract_id, signal))) return undefined;
  if (input.entity_contract_number && !all && !(await hasContract(store, def, input.entity_contract_number, signal, "entity_contract_number"))) return undefined;
  return textResult(
    "search_nycedc_contracts",
    {
      answered_by: aboutTable(def, found.table, liveTip(def, input, store)),
      counts: { contracts: Number(all?.contracts ?? 0), master_agreements: Number(all?.master_agreements ?? 0), commodity_lines: Number(all?.lines ?? 0) },
      ...vendorNames(found, input, "contracts", ["master_agreements"]),
      notes: [
        "Nearly all of these are orders under a master agreement; the master agreements in the file are counted apart.",
        ...(input.fiscal_year || by === "fiscal_year" ? [NYCEDC_YEAR_NOTE] : []), ...(input.vendor_name || by === "vendor" ? [NAME_NOTE] : [])],
      ...("groups" in found && by
        ? groupFields(by, found.total, page, pageSize, found.groups)
        : "records" in found
          ? { ...pageFields(Number(all?.n ?? 0), page, pageSize, found.records.length), order: "newest start date first", records: found.records }
          : {}),
    },
    { ...found.table, def }
  );
}

// ─── Budget and revenue: BetaNYC's local copies, or the live API (#80) ───────

/** The copy of every table other than spending. */
export const OTHER_COPIES: readonly CopyTable[] = [...CONTRACT_TABLES, ...BUDGET_TABLES, ...OTHER_SPENDING_TABLES, ANNUAL_PAYROLL];

const payeeAsked = (criteria: readonly Criteria[]) => {
  const value = criteria.find((c) => c.name === "payee_name" || c.name === "payee_name_exact")?.value;
  return value ? { names: { column: "payee_name", value, count: "count(*)" } } : {};
};

interface SimpleInput {
  all_fields?: boolean;
  entity?: "city" | "nycha" | "nycedc";
  keyword?: string;
  group_by?: string;
  live?: boolean;
  page: number;
  page_size: number;
}

/** A record of totals, without a count of blank amounts that is 0. */
const noBlanks = ({ [BLANK]: blank, ...row }: LocalRow): LocalRow => (Number(blank ?? 0) ? { ...row, [BLANK]: Number(blank) } : row);

/** One page of records, or of groups, from a table whose every record is the same kind. `totalsOnly`
 * is for a tool without pages: no records, and `page_size` is its limit on groups. */
async function simpleFromCopy(store: LocalStore, def: SimpleTable, tool: string, input: SimpleInput, criteria: Criteria[], signal: AbortSignal, totalsOnly = false): Promise<CallToolResult> {
  const { page, page_size: pageSize, group_by: by } = input;
  if (by && !Object.hasOwn(def.groups, by)) throw new GuidanceError(`${def.title.replace("Checkbook NYC's ", "")} can be grouped by ${Object.keys(def.groups).join(", ")}.`);
  const base = { criteria: [...openEnds(criteria, { ...input }), ...valueCriteria({ keyword: input.keyword }, { keyword: "keyword" })], only: "true", page, pageSize, measures: sumsOf(def), kind: "'record'", ...payeeAsked(criteria) };
  const found = by
    ? await copySums(store, def, { ...base, by, sums: def.sums, blank: def.blank, blankName: BLANK, largest: largestOf(def) }, signal)
    : await withRest(
        totalsOnly || !def.rest ? false : input.all_fields,
        (all) => copyPage(store, def, { ...base, columns: [def.columns, ...(all ? (def.rest ?? []).map((c) => TEXT(c)) : [])].join(", "), order: def.order, day: def.day, countsOnly: totalsOnly }, signal),
        (r) => (r.records.length === 1 ? Number(r.counts[0]?.n) : 0)
      );
  const { kind: _kind, n, ...totals } = noBlanks(found.counts[0] ?? {});
  if ("groups" in found) found.groups = found.groups.map(noBlanks);
  const note = def.adding(found.table, base.criteria);
  return textResult(
    tool,
    {
      answered_by: aboutTable(def, found.table, input.entity && input.entity !== "city" ? "" : liveTip(def, input, store)),
      totals: { records: Number(n ?? 0), ...(found.counts.length ? totals : Object.fromEntries(def.sums.map((k) => [k, "0.00"]))) },
      ...payeesMet(found, criteria),
      ...(note ? { note } : {}),
      ...("groups" in found && by
        ? totalsOnly
          ? {
              group_by: by,
              showing:
                found.total > found.groups.length
                  ? `Showing ${found.groups.length} of ${found.total.toLocaleString("en-US")} groups, ${def.groups[by].byTime ? "earliest" : "largest"} first. For more, raise limit (up to ${SUM_LIMIT_MAX}) or add a filter.`
                  : `Showing all ${found.total} groups.`,
              groups: groupFields(by, found.total, page, pageSize, found.groups).groups,
            }
          : groupFields(by, found.total, page, pageSize, found.groups)
        : "records" in found && !totalsOnly
          ? { ...pageFields(Number(n ?? 0), page, pageSize, found.records.length), order: def.says, ...(def.rest ? moreFields(def.rest, found.records) : {}), records: found.records }
          : {}),
    },
    { ...found.table, def }
  );
}

/** search_budget and search_revenue: the City's table or NYCHA's, or the live API, which has only the City's here. */
export function budgetOrRevenue(
  local: LocalSpending | undefined,
  tool: string,
  [city, nycha]: readonly [SimpleTable, SimpleTable],
  input: SimpleInput,
  criteria: Criteria[],
  signal: AbortSignal,
  live: (note?: Record<string, unknown>) => Promise<CallToolResult>
): Promise<CallToolResult> {
  const def = input.entity === "nycha" ? nycha : city;
  const copyOnly = [...(input.entity === "nycha" ? ['entity="nycha"'] : []), ...usedCopyOnly({ ...input }, ["keyword", "group_by"])];
  return copyOrLive(local, def, input, copyOnly, signal, (store) => simpleFromCopy(store, def, tool, input, criteria, signal), live);
}

/** Refuses, for the City's spending, what only NYCEDC's or NYCHA's has. */
export function checkCityOnly(input: { keyword?: string; spending_category?: string; group_by?: string }): void {
  const by = input.group_by ?? "";
  const having = input.keyword ? ["nycedc", "nycha"] : [NYCEDC_SPENDING, NYCHA_SPENDING].filter((t) => Object.hasOwn(t.groups, by)).map((t) => (t === NYCHA_SPENDING ? "nycha" : "nycedc"));
  const other = `only with ${having.map((e) => `entity="${e}"`).join(" or ")}`;
  if (input.keyword) throw new GuidanceError(`keyword works ${other}. For the City, use payee_name, or group_by in sum_spending.`);
  if (input.spending_category === "s8") throw new GuidanceError('Section 8 (s8) is NYCHA\'s spending. Add entity="nycha".');
  if (input.group_by && !Object.hasOwn(SUM_GROUPS, input.group_by)) throw new GuidanceError(`group_by="${input.group_by}" works ${other}. The City's spending can be grouped by ${Object.keys(SUM_GROUPS).join(", ")}.`);
}

/** search_spending and sum_spending for NYCEDC or NYCHA: from the copy, or not at all. `sums` leaves the records out. */
export async function entitySpending(local: LocalSpending, tool: string, input: SimpleInput, criteria: Criteria[], signal: AbortSignal, sums = false): Promise<CallToolResult> {
  const def = input.entity === "nycha" ? NYCHA_SPENDING : NYCEDC_SPENDING;
  const only = `entity="${input.entity}"`;
  if (usedCopyOnly({ ...input }, ["issue_date_from", "issue_date_to"]).length && def === NYCEDC_SPENDING) throw new GuidanceError("NYCEDC's spending has no dates in this file. Use fiscal_year.");
  return copyOrLive(
    local,
    def,
    input,
    [only],
    signal,
    (store) => simpleFromCopy(store, def, tool, input, criteria, signal, sums),
    async () => {
      throw new GuidanceError(`This server cannot ask Checkbook NYC's live API for ${only}.`);
    }
  );
}

/** The inputs a caller used that only a copy can answer. */
export const usedCopyOnly = (input: Record<string, unknown>, names: string[]) => names.filter((n) => input[n] !== undefined && input[n] !== "");
