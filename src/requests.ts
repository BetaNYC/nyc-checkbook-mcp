/**
 * What the server sends Checkbook NYC's API: the criteria and columns of each kind of search, and the
 * search itself. src/checkbook.ts does the sending.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { callCheckbookApi, CheckbookApiError, DEFAULT_COLUMNS, MAX_RECORDS_PER_CALL, type Criteria, type DataDomain } from "./checkbook.js";
import { GuidanceError, textResult, showing } from "./answers.js";
import { NAME_LEFT_OUT } from "./local-tables.js";

// ─── Criteria construction ───────────────────────────────────────────────────

/** Map of input field name → API criteria name, applied for truthy values. */
export function valueCriteria(
  input: Record<string, unknown>,
  map: Record<string, string>
): Criteria[] {
  const out: Criteria[] = [];
  for (const [key, name] of Object.entries(map)) {
    const v = input[key];
    if (v !== undefined && v !== "") {
      out.push({ name, type: "value", value: String(v) });
    }
  }
  return out;
}

/** Build a range criterion if either bound is provided; missing bounds get defaults. */
export function rangeCriterion(
  name: string,
  start: string | number | undefined,
  end: string | number | undefined,
  defaultStart: string,
  defaultEnd: string
): Criteria | undefined {
  const s = start === undefined || start === "" ? undefined : String(start);
  const e = end === undefined || end === "" ? undefined : String(end);
  if (s === undefined && e === undefined) return undefined;
  return { name, type: "range", start: s ?? defaultStart, end: e ?? defaultEnd };
}

// ─── Shared search runner ────────────────────────────────────────────────────


/** Rows get_contract asks for (one per contract version or line). */
export const GET_CONTRACT_MAX = 10;

/** Records a search by a NYCHA name reads at once. The most any name that is left out had in 2026 is 66. */
const FIRST_RECORDS = 1000;
/** Records a search by title reads at most to find one that may be listed. An agreement's title is on each of its lines: the most any title
 * with something left out had in 2026 is 27,447, but one name can be in many titles. So the answer after that many is the same as when nothing
 * matches, and NYCHA_PURPOSE_NOTE, which is in every answer, says how far a search looks: an error would say that the words are there. */
const TITLE_RECORDS = 3 * MAX_RECORDS_PER_CALL;
const incomplete = () =>
  new GuidanceError("Checkbook NYC did not send all the records it matched, so this search has no answer. Do not conclude that there are none, or that there are some. Try again in a few minutes, or search by contract_id.");


export async function runSearch(
  tool: string,
  domain: DataDomain,
  columns: string[],
  criteria: Criteria[],
  page: number,
  page_size: number,
  extra?: Record<string, unknown>,
  canceled?: AbortSignal,
  /** A change to each record, and what the answer says of it. `unfindable`: records a search by a name or a title must not find or count. */
  edit?: { row: (record: Record<string, unknown>) => Record<string, unknown>; says: string; unfindable?: (record: Record<string, unknown>) => boolean; byTitle?: boolean }
): Promise<CallToolResult> {
  // The API accepts up to 20,000 records per call (confirmed by the
  // Comptroller's office, 2026-07-28). We previously clamped to 1,000, which
  // silently capped anyone asking for more and wasted the 1 req/sec budget by
  // forcing extra calls. Same bug class as New-York-City-Budget#42.
  const pageSize = Math.min(page_size, MAX_RECORDS_PER_CALL);
  const from = (page - 1) * pageSize;
  const get = (start: number, max: number) => callCheckbookApi({ type_of_data: domain, records_from: start + 1, max_records: max, criteria, response_columns: columns }, canceled);
  let result: Awaited<ReturnType<typeof get>>;
  let shown: string | undefined;
  if (edit?.unfindable) {
    // The count of the matches would say that a name left out is there. So the first records are read at once, whatever the page, and those
    // are taken out before anything is counted. Only words that match more than that keep Checkbook NYC's own count and pages: a search by title
    // reads up to 20,000 records for its count, and goes on for as long as it has met none that it may list.
    // A reply without all its records is an error that says no number: it could be the number of those left out.
    const whole = async (start: number, max: number) => {
      const r = await get(start, max).catch((e: unknown) => { throw e instanceof CheckbookApiError && e.kind === "silent-empty" ? incomplete() : e; });
      if (r.records.length < Math.min(max, r.total_records - start)) throw incomplete();
      return r;
    };
    const most = page === 1 ? Math.max(FIRST_RECORDS, pageSize) : FIRST_RECORDS;
    const first = await whole(0, most);
    const findable = (records: Record<string, unknown>[]) => records.filter((r) => !edit.unfindable!(r));
    let kept = findable(first.records);
    let read = first.records.length;
    const more = () => edit.byTitle && read < TITLE_RECORDS && read < first.total_records && (first.total_records <= MAX_RECORDS_PER_CALL || !kept.length);
    while (more()) {
      const next = await whole(read, MAX_RECORDS_PER_CALL - (read % MAX_RECORDS_PER_CALL));
      if (!next.records.length) throw incomplete();
      kept = kept.concat(findable(next.records));
      read += next.records.length;
    }
    if (read >= first.total_records || (edit.byTitle && !kept.length)) {
      result = { total_records: kept.length, records: kept.slice(from, from + pageSize) };
    } else {
      const total = first.total_records;
      result = { total_records: total, records: findable(from + pageSize <= most || from >= total ? first.records.slice(from, from + pageSize) : (await whole(from, pageSize)).records) };
      if (from < total) shown = `This page is records ${from + 1} to ${Math.min(from + pageSize, total)} of the ${total} that Checkbook NYC counts. A record that BetaNYC leaves out of such a search is not listed but is in that count, so a page can have fewer records. ` +
        (total > from + pageSize ? `For more, call again with page=${page + 1}.` : "It is the last page.");
    }
  } else result = await get(from, pageSize);

  // No `error` field here: callCheckbookApi THROWS on any upstream failure
  // (issue #21), which guard() turns into an isError result. So total_records is
  // only ever reported for a genuine success — a real 0 means "no matching
  // records", never "the request failed".
  return textResult(tool, {
    ...extra,
    total_records: result.total_records,
    page,
    page_size: pageSize,
    has_more: result.total_records > page * pageSize,
    showing: shown ?? showing(result.total_records, page, pageSize, result.records.length),
    records: edit ? result.records.map(edit.row) : result.records,
  }, undefined, edit?.says);
}

// ─── Contracts criteria (exported for tests) ─────────────────────────────────

// Request-parameter names accepted by the citywide Registered Contracts domain.
// Transcribed from the CheckbookNYC API config requestParameters for
// contracts_active_expense / contracts_active_expense_all_years
// (NYCComptroller/Checkbook, source/.../checkbook_api/src/config/contracts.json)
// and corroborated by the live API's own valid-values error (issue #16,
// 2026-07-16). CRITICAL: there is NO vendor-*name* request parameter — the
// domain filters vendors only by "vendor_code". "prime_vendor" /
// "associated_prime_vendor" are internal column mappings, NOT accepted filters,
// so vendor_name must not be mapped to a request criterion here. Vendor-name
// lookups are handled explicitly in the search_contracts handler.
const CONTRACT_VALUE_FIELDS: Record<string, string> = {
  fiscal_year: "fiscal_year",
  agency_code: "agency_code",
  vendor_code: "vendor_code",
  contract_id: "contract_id",
  award_method: "award_method",
  mwbe_category: "mwbe_category",
  industry: "industry",
  contract_type: "contract_type",
};

/**
 * Guidance returned when a caller filters contracts by vendor *name*.
 *
 * The Checkbook NYC contracts XML API has no vendor-name request parameter and
 * no vendor-directory domain to resolve a name → vendor_code (verified against
 * the API config: only budget/contracts/payroll/revenue/spending domains
 * exist). Rather than silently drop the filter (which would return unrelated
 * contracts) or send an invalid param (which yields an opaque 1101 error), the
 * handler stops and explains the supported paths.
 */
/**
 * Registered revenue + fiscal_year is a known upstream defect (#42): the API
 * reports a match count (399 for FY2025) and returns no rows for ANY response
 * column set, contract_id alone included (live, 2026-10-16). search_contracts
 * refuses that shape before sending a request, rather than spending one from
 * the 1 req/sec budget on a reply that can only be the silent-empty error.
 */
export const REVENUE_FISCAL_YEAR_UNSUPPORTED_MESSAGE =
  "search_contracts cannot search registered revenue contracts by fiscal_year: " +
  "this is a known Checkbook NYC API limitation (#42). The API reports a match " +
  "count for that shape but returns no records, whatever columns are requested. " +
  "Omit fiscal_year and filter by date range instead (start_date_from/_to, " +
  "end_date_from/_to, or registration_date_from/_to). No request was sent.";

/** True for the shape REVENUE_FISCAL_YEAR_UNSUPPORTED_MESSAGE refuses, judged from the criteria to be sent. */
export function isRegisteredRevenueFiscalYear(criteria: Criteria[]): boolean {
  return (
    (criterionValue(criteria, "status") ?? "registered") === "registered" &&
    criterionValue(criteria, "category") === "revenue" &&
    sendsFiscalYear(criteria)
  );
}

export const VENDOR_NAME_UNSUPPORTED_MESSAGE =
  "search_contracts cannot filter by vendor name: the Checkbook NYC contracts " +
  "API filters vendors only by 'vendor_code', and offers no name→code lookup. " +
  "Options: (1) pass vendor_code if you know it; (2) use search_spending with " +
  "payee_name to find checks paid to a vendor by name, then read the contract " +
  "ID from those results and pass it to search_contracts(contract_id) or " +
  "get_contract.";

export interface ContractsSearchInput {
  status: "registered" | "pending";
  category: "expense" | "revenue" | "all";
  fiscal_year?: string;
  agency_code?: string;
  vendor_name?: string;
  vendor_code?: string;
  contract_id?: string;
  amount_min?: number;
  amount_max?: number;
  start_date_from?: string;
  start_date_to?: string;
  end_date_from?: string;
  end_date_to?: string;
  award_method?: string;
  mwbe_category?: string;
  industry?: string;
  contract_type?: string;
  // ── Contract filters, live-verified 2026-07-28 (issues #6/#8/#10) ───────────
  // All five live-verified against the API on 2026-07-28 (see CHANGELOG 1.6.0);
  // the CHECKBOOK_ENABLE_UNVERIFIED_CONTRACT_FILTERS gate they sat behind is gone.
  purpose?: string;
  pin?: string;
  registration_date_from?: string; // registered-only
  registration_date_to?: string; // registered-only
  contract_includes_sub_vendors?: number; // registered-only, integer flag (1 = has sub-vendors)
  received_date_from?: string; // pending-only
  received_date_to?: string; // pending-only
  include_sub_vendors?: boolean;
}

// Sub-vendor / subcontractor response columns (issue #8), LIVE-VERIFIED against
// the API on 2026-07-31. Opt-in only: appended when include_sub_vendors is set on
// a registered-contracts search. These use the registered/expense column-token
// naming, so they are not applied to the pending column set (which uses a
// different token scheme).
//
// The oracle here is the live API's own "Valid values are ..." list, NOT
// https://www.checkbooknyc.com/contract-api. The published docs list
// `sub_contract_registration_date`, which the live API rejects with error 1106 on
// BOTH registered/expense domain variants (fiscal-year-scoped and "All Years").
// Because one invalid column fails the whole request, that single token made
// every include_sub_vendors=true search error out in v1.2.0–v1.6.0. Same class of
// docs-vs-live defect as `year` in #16 — see the exclusion test in tools.test.mjs.
//
// This is now the complete set: all 13 sub_* tokens the live domain accepts.
export const SUB_VENDOR_COLUMNS: string[] = [
  "sub_vendor",
  "sub_vendor_mwbe_category",
  "sub_contract_purpose",
  "sub_contract_status",
  "sub_contract_current_amount",
  "sub_contract_original_amount",
  "sub_vendor_paid_to_date",
  "sub_contract_industry",
  "sub_contract_start_date",
  "sub_contract_end_date",
  "sub_contract_reference_id",
  "sub_woman_owned_business",
  "sub_emerging_business",
];

function criterionValue(criteria: Criteria[], name: string): string | undefined {
  return criteria.find((x) => x.name === name)?.value;
}

/**
 * Select the response columns for a citywide Contracts call (search_contracts,
 * get_contract), given the criteria it sends (issue #42).
 *
 * The live API resolves a different domain per (status, category), and the
 * column vocabularies differ (probe 2026-10-16):
 *
 *   registered + expense | all  -> DEFAULT_COLUMNS.Contracts (prime_contract_*)
 *   registered + revenue        -> DEFAULT_COLUMNS.Contracts_revenue
 *   pending + any category      -> DEFAULT_COLUMNS.Contracts_pending
 *
 * fiscal_year does not change the selection: for every shape, each chosen
 * column is in the live list both with and without fiscal_year.
 *
 * Sub-vendor columns are appended only for registered expense/all when
 * include_sub_vendors is requested. The pending and registered/revenue domains
 * list no sub_* columns, so the flag is ignored there.
 *
 * Decided from the built criteria, not the tool input, so what is decided
 * matches what is sent. A missing status/category means the tools' defaults
 * (registered, expense).
 */
export function contractsColumns(criteria: Criteria[], includeSubVendors = false): string[] {
  const status = criterionValue(criteria, "status") ?? "registered";
  const category = criterionValue(criteria, "category") ?? "expense";
  if (status === "pending") return DEFAULT_COLUMNS["Contracts_pending"];
  if (category === "revenue") return DEFAULT_COLUMNS["Contracts_revenue"];
  const base = DEFAULT_COLUMNS["Contracts"];
  return includeSubVendors ? [...base, ...SUB_VENDOR_COLUMNS] : base;
}

// ─── Call-shape-dependent columns (issue #40) ────────────────────────────────
// The live API resolves a different column vocabulary for the same type_of_data
// depending on whether fiscal_year is among the criteria sent. These columns are
// valid in one shape only, so they are added for that shape and never otherwise.
// Source: the live API's own valid-values lists, never the published config
// (which lists NYCHA `year` only in its fiscal-year block, matching the API, but
// lists OGE `apt_pin` in both blocks, which the API does not). Checked by scripts/check-default-columns.mjs
// against the probe variant for each shape.

/**
 * Contracts_NYCHA columns valid only WITH fiscal_year. Listed by the live
 * 'Contracts_nycha' domain when fiscal_year is sent (probe 2026-10-16); rejected
 * with 1106 on a vendor_name-only search (2026-10-15).
 */
export const NYCHA_FISCAL_YEAR_COLUMNS: string[] = ["year"];

/**
 * Contracts_OGE columns valid only WITHOUT fiscal_year. Listed by
 * 'Registered Contracts_oge(expense) All Years' (probe 2026-10-16); rejected with
 * 1106 by 'Registered Contracts_oge(expense)' on a fiscal_year search (2026-10-15).
 */
export const OGE_ALL_YEARS_COLUMNS: string[] = ["apt_pin"];

export function sendsFiscalYear(criteria: Criteria[]): boolean {
  return criteria.some((c) => c.name === "fiscal_year");
}

/** A NYCHA contracts search with no filter, or fiscal_year alone, matches over a million rows
 * (1,754,779 for FY2025; 6,799,087 with no filter) and Checkbook NYC returns none of them, a
 * silent empty (test bench, 2026-12-23; seen again live the same day with one response column,
 * so no column is the cause). Refused before any request. */
export function nychaTooBroad(criteria: Criteria[]): boolean {
  return criteria.every((c) => c.name === "fiscal_year");
}
export const NYCHA_TOO_BROAD_RULE =
  "fiscal_year alone (or no filter) is refused: Checkbook NYC sends no rows for it.";
export const NYCHA_TOO_BROAD_MESSAGE =
  "search_nycha_contracts needs at least one filter besides fiscal_year. With no filter, or fiscal_year alone, " +
  "Checkbook NYC matches over a million NYCHA records and returns none of them, so nothing was sent. " +
  "Add contract_id, pin, vendor_code, vendor_name, or another filter (and fiscal_year if the year matters). " +
  "A broad filter can still hit Checkbook NYC's database time limit.";

/** With fiscal_year, a registered contract's amount and version are the ones in that fiscal year,
 * which can be an older version, while spent-to-date is not limited to that year (test bench,
 * 2026-12-23: version 1 at $1.2M beside $2.9M spent; get_contract showed version 3 at $2.9M). */
export const FISCAL_YEAR_AMOUNTS_NOTE =
  "With fiscal_year, each contract's amount and version are the ones in that fiscal year, which can be an older version. " +
  "Spent to date is not limited to that year, so it can be more than the amount shown. For the latest amount, use get_contract.";

/** The names of staff in NYCHA's titles, taken out in this order: the same list as TITLE_NAMES in scripts/local-data/tables.mjs. */
const NAME_WORD = "[A-Za-z][A-Za-z'’.-]*";
/** After a request number, words that are work and not a name ("#TECHNI002373-Boiler Welding"): kept when every word is one of these. */
const WORK = [
  "SP", "Dem", "GSD", "Man", "Boro", "Planning", "Capital", "Fund", "Funded-Lead", "DCAS", "DOITT", "DOIIT", "MSA", "ATT", "Manhattan", "Brooklyn", "Bronx", "Queens", "Backdrop", "Agreement", "Contract", "Single", "Source",
  "Boiler", "Welding", "General", "Service", "Services", "Unarmed", "Uniform", "Security", "Cablevision", "Internet", "Circuits", "Elevator", "Roof", "Roofing", "Plumbing", "Heating", "Electrical", "Asbestos", "Painting", "Cleaning",
  "Repair", "Repairs", "Replacement", "Installation", "Maintenance", "Inspection", "Testing", "Training", "Consulting", "Equipment", "Supplies", "Software", "Hardware", "Emergency", "Citywide",
].flatMap((w) => [w, w.toUpperCase()]).join("|");
/** A dash or an apostrophe, also the way some titles have it: three wrong letters. */
const DASH = "(-|–|—|\u00e2\u0080[\u0093\u0094])";
const NAME_LETTERS = "[A-Za-z'’.\u00e2\u0080\u0099-]*";
const SOMEONE = `[A-Z]${NAME_LETTERS}( [A-Z]${NAME_LETTERS}){1,2}`;
/** Words of the work: with one of them, two words are not taken for a name. */
export const TITLE_WORK =
  "CONSULTANTS?|FEES?|PROGRAMS?|PROG|MGMT|MGT|MANAGE?MENT|SERVICES?|SERV|SVCS|SVCES|WORK|WORKERS?|REFINISHING|RENTAL|CAPITAL|HOUSES|HSES|INSPECTIONS?|" +
  "INSP|INSPECT|INSTRUCTOR|LABOR|JANITORIAL|TRAINING|VARIOUS|ASBESTOS|ABATEMENT|PACKAGE|PCKG|PKG|TILES?|ASSISTANT|ADMINISTRATIVE|ADMINISTRATOR|ADMINISTRATION|" +
  "ADMIN|SANDY|BROOKLYN|BRONX|MANHATTAN|QUEENS|QNS|BKLYN|BX|BORO|FUNDED|FUNDS?|FURNISH|FURNISHING|AVE|AVENUE|STREET|APARTMENTS|APTS|ISLAND|DEVELOPMENTS?|DEV|" +
  "TOWERS?|DOORS?|TORT|FIVE|PH|SOURCE|TECH|TECHNICAL|EMERGENCY|AGREEMENT|ELEVATOR|CONTRACT|OFFICE|DELIVERY|DOUBLE|FINANCE|BATHROOM|BATHTUB|QUARTER|" +
  "WORKSHOPS?|II|III|SEWER|HINGE|ADVISER|PACKING|REPLACEMENT|REPLACE|MAINTENANCE|PARTS|PART|MOLD|DIRECTOR|COMMUNITY|STRATEGIC|BASKETBALL|STOVES?|OPS|" +
  "OPERATIONS|RENOVATION|THE|SUPPORT|ARTS|SUNDRY|SITES?|GROUP|COMPLIANCE|PAYROLL|DESIGN|PLANNING|ELECTRICAL|HEATING|HEATERS?|PLUMBING|LIGHTING|ROOFING|" +
  "BOILER|CC|CCC|SC|REHABS?|ROOF|WASTE|CONCRETE|BRUSH|KNOBS|CARBON|SWITCH|SWITCHES|PIPES?|FIXTURE|CHILLER|CONDENSER|EXTINGUISHERS?|ITEMS|REFUSE|BAGS?|" +
  "COUNTERTOPS|CABINETS|SUPPLIES|EQUIPMENT|EQUIP|MATERIALS?|COMPUTER|YOUTH|LEAGUE|FOOTBALL|COACH|WRITER|WRITING|LEADERSHIP|RETREAT|CAREER|MONITORING|" +
  "PARTNERS|CLASSES|OUTREACH|THEATER|VOCAL|CASH|INVESTIGATIONS|PUMPING|PUMPS?|CONTROL|IMPROVEMENTS?|COUNSEL|DEPARTMENT|LAW|SITE|INSURANCE|PAYMENT|PENDING|" +
  "PROCUREMENT|PROCR|DATA|SYSTEMS?|TELECOMMUNICATION|CABLING|CABLE|PHONES|CALL|SCOPE|BOND|GEN|GENERAL|CONSTR|CONST|FREE|ARCHITECTURAL|LOCATIONS|CHILDREN|" +
  "MOU|INTER|USE|MODEL|ORDER|INCREASES?|PLAN|UNIT|PURCHASE|PLACEMENT|WINDOW|LUMBER|LAUNDRY|SOAP|BRACKETS?|PAPER|DIARY|DIARIES|RACKS|TRACKS|SEALER|SHIP|" +
  "VACUUM|TESTER|BEEPERS|INSERTER|COMPACTOR|BROOM|RANGE|INSTALL|INSULATION|INTERCOM|INTERCOMS|REPAIR|WIRE|FLANGE|VALVES|FITTING|FUSE|TIMESWITCH|SURROUNDS|" +
  "GASKETS|STRIKE|GUARDS|GARDENS|GARD|PLACE|ST|INC|HOLDINGS|LLC|SOFTWARE|ENHANCEMENTS|MAXIMO|HYGIENIST|RETARDANT|COMPONENTS|CERTIFIED|GRAFFITI|" +
  "STAKEHOLDERS|NEXTGEN|TSD|CPD|PMD|LOCKBOX|DEVELOPER|LAB|RESIDENTIAL|MIXED|ATTACHED|BPA|COMBO|EAST|SIDE|ACTIVITIES|TAI|REDD|ELECTRIC|WHITNEY|ENERGY|RISK|AUDIT|RESIDENT|BUDGET";
/** One word that can be a surname, with or without an initial before it, and the words and short forms that are none. */
const SURNAME = "([A-Z][., ] ?)?[A-Z][a-z]+[A-Za-z'’-]*[a-z]";
const NO_SURNAME = TITLE_WORK.split("|").map((w) => w[0] + w.slice(1).toLowerCase()).join("|") + "|Tort|Torts|Man|Bdgt|GenSvc|Varp?|Sunshine|RiskFin|Citywid[A-Za-z]*|ComOps[A-Za-z]*|ADGMOp[A-Za-z]*";
export const TITLE_NAMES: readonly (readonly [string, string])[] = [
  [`([A-Z]{3,}_?[0-9]{5,}[A-Z0-9]*[^A-Za-z0-9]{1,6})((${WORK})( (${WORK})){0,2}[.]? *([)/&,;]|$))`, "$10\u0001$2"],
  [`([A-Z]{3,}_?[0-9]{5,}[A-Z0-9]*)([^A-Za-z0-9]{1,6})${NAME_WORD}( ${NAME_WORD}){0,2} *([)/&,;]|$)`, "$1$2[name left out]$4"],
  // "(Roe_RFQ12345)", "(P Roe_ABCDEF012345)", "(P Roe ABC012345)", "(HR-Roe)", "_P Roe (ABCD)" and "(Tech) P Roe".
  [`([(] *)((${NO_SURNAME})[ _-])`, "$10\u0001$2"],
  [`([(] *)${SURNAME}( *[_-] *RFQ| *[_-] *[A-Z]{4,}_?[0-9]{5,}| +[A-Z]{3,}[0-9]{5,})`, "$1[name left out]$3"],
  [`([(][A-Z/&]+ ?- ?)((${NO_SURNAME})[)])`, "$10\u0001$2"],
  [`([(][A-Z/&]+ ?- ?)${SURNAME}([)])`, "$1[name left out]$3"],
  ["(_ ?)[A-Z] [A-Z][a-z]{2,}( *[(])", "$1[name left out]$2"],
  ["([)] )[A-Z] [A-Z][A-Za-z]{2,}$", "$1[name left out]"],
  // "(ABC_N/A_DE.Roe)" and "Strategic Operations - Roe PACT".
  ["(_)[A-Z]{1,2}[.] ?[A-Z][a-z]{2,}([)])", "$1[name left out]$2"],
  [`(Operations *- *)${SURNAME}( PACT )`, "$1[name left out]$3"],
  // "(ABCDEF012345 P ROE for ABC)" and "(ROE-BACKDROP)".
  ["([A-Z]{4,}[0-9]{5,} )[A-Z] [A-Z][A-Za-z]{2,}( for )", "$1[name left out]$2"],
  [`([(/])((${TITLE_WORK}|BOROUGH|CITYWIDE|DCAS|NYCHA)-BACKDROP)`, "$10\u0001$2"],
  ["([(/])[A-Z]{4,}(-BACKDROP)", "$1[name left out]$2"],
  ["0\u0001", ""],
  // "Asbestos: Pat Roe - ABCDEF012345", "Special Repair Projects - Pat Roe - MSA 1234567" and "Law Dept: Pat Roe".
  [`(: *)${SOMEONE}( *${DASH} *| *: *)((MSA |[A-Z]{3,}_?)[0-9]{4,})`, "$1[name left out]$3$5"],
  [`((Special Repair Projects|Remediation|Healthy Homes) *${DASH} *)${SOMEONE}( *${DASH}| MSA|$)`, "$1[name left out]$5"],
  ["( [-–] *)[A-Z][a-z]+ [A-Z][.] [A-Z][a-z]+$", "$1[name left out]"],
  ["\\b([A-Z])[.]( ?)(Brighton|BRIGHTON|Jamaica|JAMAICA|Garvey|GARVEY|River|RIVER|Tremont|TREMONT|Robinson|ROBINSON|Hook|HOOK|Hood|Floor|Duty|Exhaust|THOMPSON|Ops|Office|COP|BK)\\b", "$1\u0001$2$3"],
  ["(^|[^A-Za-z.&'’])[A-Z][.] ?[.]?([A-Z]['’])?[A-Z][A-Za-z'’]+(-[A-Z][a-z]+)?", "$1[name left out]"],
  // What is left of a name after a comma: "[name left out],.Roe)".
  [`(\\[name left out\\]),[. ]*${NAME_WORD}([)])`, "$1$2"],
  ["\u0001", "."],
];
/** The same in the description of an item: after a request number, and "AS PER P.ROE". */
export const ITEM_NAMES: readonly (readonly [string, string])[] = [
  [`([A-Z]{4,}_?[0-9]{5,}[A-Z0-9]*[^A-Za-z0-9]{1,6})[A-Z][.] ?${NAME_WORD}`, "$1[name left out]"],
  ["\\b((?:PER|Per|per|BY|By|by) )[A-Z][.] ?[A-Z][A-Za-z'’-]{2,}", "$1[name left out]"],
];
/** Places in a title where some have a person's name: two words, with none of TITLE_WORK in them. The whole title is left out then, also of some
 * where it is not a name: nobody can tell for sure. */
const TWO_WORDS = "([A-Za-z][A-Za-z'’\u00e2\u0080\u0099-]*[.]?,? [A-Za-z][A-Za-z'’\u00e2\u0080\u0099-]*[.]?)";
const ANY_DASH = "(?:-|–|—|\u00e2\u0080[\u0093\u0094])";
export const TITLE_PERSON: readonly string[] = [
  `[(](?:[A-Za-z&/_. ]*[-_/] ?)? *${TWO_WORDS}(?:,? Jr[., ]*)? *(?:[-,/][^()]*)?[)]`,
  `[0-9]{5,}[A-Z]? *[-_]? *${TWO_WORDS} *(?:[)]|$)`,
  `(?:${ANY_DASH}|[/:]) *${TWO_WORDS} *${ANY_DASH}? *$`,
  `(?:${ANY_DASH}|/) *${TWO_WORDS}(?:, |-[A-Z]+_| *- *MSA)`,
  `(?:Consultant|${ANY_DASH}) *${TWO_WORDS} *(?:[(]|[A-Z]{5,}[0-9]{5,})`,
  `[(] *${TWO_WORDS} *(?:[-,/]|[)])`,
];
const replaceAll = (text: string, rules: typeof TITLE_NAMES) => rules.reduce((t, [from, to]) => t.replace(new RegExp(from, "g"), to), text);
const PERSON_RES = TITLE_PERSON.map((rx) => new RegExp(rx, "g"));
const WORK_RE = new RegExp(`(^|[^A-Z])(${TITLE_WORK})([^A-Z]|$)`);
const namesSomebody = (title: string) => PERSON_RES.some((rx) => [...title.matchAll(rx)].some((m) => !WORK_RE.test(m[1]!.toUpperCase())));
/** A NYCHA vendor that is a guardian, a child, an estate or a joint payee: as personOnContract in scripts/local-data/tables.mjs, and the same text. */
export const LEGAL_PERSON =
  "\\bAD[ .-]+LITEM\\b|\\b[A-Z] ?/ ?N ?/ ?G\\b|\\bN ?/ ?G\\b|\\b[A-Z][.]N[.]G\\b|J ?/ ?W ?/ ?O|\\bJ[.]W[.]O|\\bINFANTS?\\b|\\bA MINOR\\b|, ?MINORS?\\b|\\bMINORS?[. ]*$|[(]MINOR|\\bMINOR CHILD|\\bGUARDIANS? (OF|FOR)\\b|\\b(LEGAL|AS|NATURAL) GUARDIAN|[,(] ?GUARDIAN|\\bGUARDIANS?[. ]*$|\\bC ?/ ?O\\b|\\bESTATE OF\\b|\\bDECEASED\\b|\\bEXECUT(OR|RIX)\\b|\\bADMINISTRAT(OR|RIX) OF\\b|\\bAS ADMINISTRAT(OR|RIX)\\b|, ?ADMINISTRAT(OR|RIX)\\b|BENEFIT OF|\\bEST[.]? OF\\b|\\bC[.]O[.]|\\bF ?/ ?B ?/ ?O\\b|\\bF[.]B[.]O|\\bFBO\\b|\\bINF[.]|, ?INF\\b|\\bDEC'D";
export const TWO_BY_OR = "^[^0-9]*[^0-9 ].*\\bOR\\b[^0-9]*[^0-9 ][^0-9]*$";
export const ORGANIZATION_ENDING = "\\b(INC|INCORPORATED|LLC|L[.]L[.]C|L L C|CORP|CORPORATION|LTD|LIMITED|LLP|L[.]?P|COMPANY|HDFC|ASSOCIATION|AUTHORITY|FOUNDATION)[., ]*$";
/** The organizations on the build's lists that have such a shape. */
export const ORGANIZATIONS_LIKE_IT = ["F.N.G. REALTY CORP.", "BISK EDUCATION, INC. F.B.O VILLANOVA UNIVERSITY", "H.V.W INC DBA FLOOR GUARDIAN", "SGK CORP. D/B/A AAA BEST CHAIR OR ATLAS PARTY RENTALS"];
const [LEGAL_RE, OR_RE, ENDING_RE] = [LEGAL_PERSON, TWO_BY_OR, ORGANIZATION_ENDING].map((r) => new RegExp(r));
export function privateNychaVendor(vendor: unknown): boolean {
  if (vendor && typeof vendor === "object") return true; // not a plain text: no rule here can read it
  const v = String(vendor ?? "").toUpperCase().replace(/[ _]+/g, " ").trim();
  return !ORGANIZATIONS_LIKE_IT.includes(v) && (LEGAL_RE.test(v) || (OR_RE.test(v) && !ENDING_RE.test(v)));
}
/** The name of a borough office's manager, in brackets after the office: the same as in scripts/local-data/tables.mjs. */
export const CENTER_MANAGER = "^((?:BRONX|BROOKLYN|MANHATTAN|QUEENS|STATEN ISLAND)(?: (?:NORTH|SOUTH|EAST|WEST))?) *[(][^0-9()]*[)]?";
const CENTER_RE = new RegExp(CENTER_MANAGER, "i");
/** NYCHA's notes on purchase orders can name a tenant. The copy's file leaves them out, and the email addresses, phone
 * numbers and people in the titles of agreements (nychaPurpose in scripts/local-data/tables.mjs): the same rule here. */
export function withoutPrivateNotes(record: Record<string, unknown>): Record<string, unknown> {
  // A field that came as more than a plain text (XML with attributes) cannot be read by these rules, so it is left out.
  if (record.vendor && typeof record.vendor === "object") record = { ...record, vendor: NAME_LEFT_OUT, purpose: "", item_description: "" };
  record = Object.fromEntries(Object.entries(record).map(([k, v]) => [k, v && typeof v === "object" ? "" : v]));
  if (record.contract_type) record = { ...record, contract_type: String(record.contract_type).replace(/[ ?]*created at the request of .*$/i, "") };
  if (record.responsibility_center) record = { ...record, responsibility_center: String(record.responsibility_center).replace(CENTER_RE, "$1") };
  // The title and the item can have the name too.
  if (privateNychaVendor(record.vendor)) return { ...record, vendor: NAME_LEFT_OUT, purpose: "", ...(record.item_description ? { item_description: "" } : {}) };
  if (record.item_description) record = { ...record, item_description: replaceAll(String(record.item_description), ITEM_NAMES) };
  if (!record.purpose) return record;
  // On the title as it came, as in the build: the names rule can take out the very word that says to blank it.
  const title = /^(BLANKET|PLANNED) AGREEMENT$/i.test(String(record.purchase_order_type ?? "")) && !/RELOCATION SERVICES DEP|\bATTN\b|\bM(R|S|RS)[.] /i.test(String(record.purpose));
  const purpose = replaceAll(String(record.purpose), TITLE_NAMES);
  return {
    ...record,
    purpose: title && !namesSomebody(purpose)
      ? purpose.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+[.][A-Za-z0-9.-]+/g, "[email left out]").replace(/[(][0-9]{3}[)][-. ]*[0-9]{3}[-. ]?[0-9]{4}|\b[0-9]{3}[-. ][0-9]{3}[-. ][0-9]{4}\b/g, "[phone left out]")
      : "",
  };
}
/** Whether a search for `words` in titles met them only in what is left out of this record: to list it would say that they are there. */
export function onlyInWhatIsLeftOut(record: Record<string, unknown>, words: string): boolean {
  const plain = (text: unknown) => String(text ?? "").toLowerCase();
  // The words as one piece, as Checkbook NYC looks for them: apart, the pieces of a name can be in the rest of the title. Nothing is met across a mark, or in it.
  const shown = plain(withoutPrivateNotes(record).purpose);
  return (!shown || shown !== plain(record.purpose)) && !shown.split(/\[(?:name|email|phone) left out\]/).some((part) => part.includes(plain(words)));
}
export const NYCHA_PURPOSE_NOTE = "Purchase orders have no purpose here: BetaNYC left those notes out because some name people. Most staff names, email addresses and phone numbers in other titles are left out too, and the names of borough managers in responsibility centers. A vendor that is a child, a guardian, an estate or a joint payee is left out, and no search by name or title finds one, so no match does not mean that there is none; a search by title does not find purchase orders, or words that were left out, and looks no further when the first 60,000 matches have none to list, so add a contract_id or a vendor_name to very common words; every other vendor is named here as Checkbook NYC publishes it, also people whose name BetaNYC's own copy leaves out.";

/** Response columns for a NYCHA contracts search, given the criteria it sends. */
export function nychaContractsColumns(criteria: Criteria[]): string[] {
  const base = DEFAULT_COLUMNS["Contracts_NYCHA"];
  return sendsFiscalYear(criteria) ? [...base, ...NYCHA_FISCAL_YEAR_COLUMNS] : base;
}

/** Response columns for an NYCEDC/OGE contracts search, given the criteria it sends. */
export function nycedcContractsColumns(criteria: Criteria[]): string[] {
  const base = DEFAULT_COLUMNS["Contracts_OGE"];
  return sendsFiscalYear(criteria) ? base : [...base, ...OGE_ALL_YEARS_COLUMNS];
}

export function contractsCriteria(input: ContractsSearchInput): Criteria[] {
  const criteria: Criteria[] = [
    { name: "status", type: "value", value: input.status },
    { name: "category", type: "value", value: input.category },
    ...valueCriteria(input as unknown as Record<string, unknown>, CONTRACT_VALUE_FIELDS),
  ];
  for (const range of [
    rangeCriterion("current_amount", input.amount_min, input.amount_max, "0", "99999999999"),
    rangeCriterion("start_date", input.start_date_from, input.start_date_to, "1990-01-01", "2099-12-31"),
    rangeCriterion("end_date", input.end_date_from, input.end_date_to, "1990-01-01", "2099-12-31"),
  ]) {
    if (range) criteria.push(range);
  }

  // ── Contract filters, live-verified 2026-07-28 (issues #6/#8/#10) ───────────
  // Originally transcribed from the CheckbookNYC open-source API config and shipped
  // disabled, because #17 (v1.3.1) proved that same config does NOT match the live
  // contracts domain. All five have now been checked against the live API and the
  // gate is gone. Method: send a deliberately invalid criteria name and read the
  // API's own "Valid values are ..." list, then confirm each filter actually
  // narrows a known baseline (an accepted-but-ignored filter returns the baseline
  // count unchanged — the silent-drop failure this guards against).
  //
  // The API's valid-parameter lists also confirm the status gating below:
  //   registered: ... registration_date, purpose, pin, contract_includes_sub_vendors
  //   pending:    ... received_date,     purpose, pin
  // `received_date` had the weakest prior evidence (#17 never exercised the pending
  // domain) and is valid there.
  //
  // contractsCriteria stays a pure builder (used by unit tests and by the handler
  // only after the gate passes); the gate lives in the search_contracts handler.
  if (input.purpose !== undefined && input.purpose !== "") {
    criteria.push({ name: "purpose", type: "value", value: String(input.purpose) });
  }
  if (input.pin !== undefined && input.pin !== "") {
    criteria.push({ name: "pin", type: "value", value: String(input.pin) });
  }
  // Status-conditional: registered and pending configs expose different date/status
  // params. Sending a param to the config that does not declare it is rejected, so
  // each is gated to the status whose config declares it (matches the OGE/NYCHA
  // pattern already in this file).
  if (input.status === "registered") {
    const regDate = rangeCriterion(
      "registration_date",
      input.registration_date_from,
      input.registration_date_to,
      "1990-01-01",
      "2099-12-31"
    );
    if (regDate) criteria.push(regDate);

    // issue #8 — sub-vendor flag. Live-verified 2026-07-28: this is an INTEGER,
    // not the 2-character status code the Comptroller's open-source config implied.
    // 1 returned 3,246 of 19,139 registered/expense FY2025; 0 returned 0. A
    // non-numeric value is rejected with "is not of data type integer", delivered
    // as HTTP 200 with a plain-text body that parses as an empty response.
    if (input.contract_includes_sub_vendors !== undefined) {
      criteria.push({
        name: "contract_includes_sub_vendors",
        type: "value",
        value: String(input.contract_includes_sub_vendors),
      });
    }
  } else if (input.status === "pending") {
    // issue #10 — received_date is a pending-contract concept only; registered
    // contracts use registration_date instead. WEAKEST footing: not in #17's set.
    const recDate = rangeCriterion(
      "received_date",
      input.received_date_from,
      input.received_date_to,
      "1990-01-01",
      "2099-12-31"
    );
    if (recDate) criteria.push(recDate);
  }

  return criteria;
}

// ─── NYCEDC (OGE) + NYCHA contracts (issue #7) ───────────────────────────────
// Criteria names and defaults transcribed verbatim from the CheckbookNYC API
// config (checkbook_api/src/config/contracts_oge.json and contracts_nycha.json,
// searchCriteriaMap / requestParameters) — 2026-07-09. These entities use
// distinct request-criteria names and response columns from citywide Contracts,
// so they get purpose-built tools rather than an overloaded search_contracts.

export interface NycedcContractsInput {
  fiscal_year?: string;
  vendor_name?: string;
  contract_id?: string;
  entity_contract_number?: string;
  other_government_entities_code?: string;
  award_method?: string;
  expense_category?: string;
  budget_name?: string;
  commodity_line?: string;
  pin?: string;
  amount_min?: number;
  amount_max?: number;
  start_date_from?: string;
  start_date_to?: string;
  end_date_from?: string;
  end_date_to?: string;
}

// The OGE contracts config's requiredCriteria: status=registered, category=expense.
export function nycedcContractsCriteria(input: NycedcContractsInput): Criteria[] {
  const criteria: Criteria[] = [
    { name: "status", type: "value", value: "registered" },
    { name: "category", type: "value", value: "expense" },
    ...valueCriteria(input as unknown as Record<string, unknown>, {
      fiscal_year: "fiscal_year",
      vendor_name: "prime_vendor",
      contract_id: "contract_id",
      entity_contract_number: "entity_contract_number",
      other_government_entities_code: "other_government_entities_code",
      award_method: "award_method",
      expense_category: "expense_category",
      budget_name: "budget_name",
      commodity_line: "commodity_line",
      pin: "pin",
    }),
  ];
  for (const range of [
    rangeCriterion("current_amount", input.amount_min, input.amount_max, "0", "99999999999"),
    rangeCriterion("start_date", input.start_date_from, input.start_date_to, "1990-01-01", "2099-12-31"),
    rangeCriterion("end_date", input.end_date_from, input.end_date_to, "1990-01-01", "2099-12-31"),
  ]) {
    if (range) criteria.push(range);
  }
  return criteria;
}

export interface NychaContractsInput {
  fiscal_year?: string;
  vendor_name?: string;
  vendor_code?: string;
  contract_id?: string;
  purchase_order_type?: string;
  responsibility_center?: string;
  contract_type?: string;
  award_method?: string;
  industry?: string;
  other_government_entities_code?: string;
  purpose?: string;
  pin?: string;
  amount_min?: number;
  amount_max?: number;
  start_date_from?: string;
  start_date_to?: string;
  end_date_from?: string;
  end_date_to?: string;
  approved_date_from?: string;
  approved_date_to?: string;
}

export function nychaContractsCriteria(input: NychaContractsInput): Criteria[] {
  const criteria: Criteria[] = [
    ...valueCriteria(input as unknown as Record<string, unknown>, {
      fiscal_year: "fiscal_year",
      vendor_name: "vendor_name",
      vendor_code: "vendor_code",
      contract_id: "contract_id",
      purchase_order_type: "purchase_order_type",
      responsibility_center: "responsibility_center",
      contract_type: "contract_type",
      award_method: "award_method",
      industry: "industry",
      other_government_entities_code: "other_government_entities_code",
      purpose: "purpose",
      pin: "pin",
    }),
  ];
  for (const range of [
    rangeCriterion("current_amount", input.amount_min, input.amount_max, "0", "99999999999"),
    rangeCriterion("start_date", input.start_date_from, input.start_date_to, "1990-01-01", "2099-12-31"),
    rangeCriterion("end_date", input.end_date_from, input.end_date_to, "1990-01-01", "2099-12-31"),
    rangeCriterion("approved_date", input.approved_date_from, input.approved_date_to, "1990-01-01", "2099-12-31"),
  ]) {
    if (range) criteria.push(range);
  }
  return criteria;
}
