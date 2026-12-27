/**
 * Contracts from BetaNYC's local copies (#77): the City's registered and pending contracts,
 * NYCEDC's and NYCHA's. Each is its own table and works without the others.
 *
 * Kinds of record are never mixed in a count or a sum:
 *  - City: contracts, orders under a master agreement, master agreements, delivery orders (5.6 million,
 *    nearly all the Department of Education's), revenue contracts, and sub-vendors' subcontracts.
 *  - NYCHA: contracts, their releases, and their lines.
 *  - NYCEDC: one record per commodity line. Each line carries amounts for about the whole contract, so
 *    amounts there are never added up.
 */
import type { Criteria } from "./checkbook.js";
import type { LocalRow, LocalTableSpec } from "./local-store.js";
import {
  BadFilterError, amounts, codeOrName, contains, days, exact, lookupFacts, NAME_LEFT_OUT, NotInCopyError, oneOfSeveral, sameText, TEXT, yearFrom, YES,
  type CopyTable, type Filter,
} from "./local-tables.js";

const DEC = "DECIMAL(18,2)";
const text = (...columns: string[]) => Object.fromEntries(columns.map((c) => [c, "VARCHAR"]));
const each = (type: string, ...columns: string[]) => Object.fromEntries(columns.map((c) => [c, type]));

const fiscalYearSql = (day: string) => `(year(${day}) + (month(${day}) >= 7)::integer)`;
/** NYCHA's fiscal year is the calendar year. */
const NYCHA_YEAR = "year(coalesce(approved_date, start_date))";

/** 1 is "Yes". What the API's other numbers mean is not published, so those go to it. */
const subVendorFlag: Filter = (c) => {
  if (c.value !== "1") throw new NotInCopyError(`BetaNYC's copy knows only contract_includes_sub_vendors=1`, "Use 1, or leave it out.");
  return "includes_sub_vendors = 'Yes'";
};
const vendorFilters = { vendor_name: contains("vendor"), vendor_name_exact: sameText("vendor") };

// ─── City: registered ────────────────────────────────────────────────────────

const CITY_LOOKUPS = {
  agency: "agency_code", agency_name: "agency_code", mwbe_category: "mwbe_category_code", contract_type: "contract_type_code", award_method: "award_method_code", industry: "industry_code",
};
const cityFilters = {
  ...vendorFilters,
  agency_code: codeOrName("agency", "agency_code", "agency"),
  contract_id: exact("contract_id"),
  mwbe_category: oneOfSeveral("mwbe_category", "mwbe_category_code", "M/WBE category"),
  industry: codeOrName("industry", "industry_code", "industry"),
  current_amount: amounts("current_amount"),
  start_date: days("start_date", "start_date"),
  end_date: days("end_date", "end_date"),
  purpose: contains("purpose"),
  pin: exact("pin"),
  parent_contract_id: exact("parent_contract_id"),
};
const CITY_CODES = { agency_code: /^\d{3}$/, mwbe_category: /^[\d~]+$/, industry: /^\d+$/, contract_type: /^\d{2}$/, award_method: /^(?=\D*\d)\w{1,4}$/ }; // every award method code has a digit
/** Vendor and agency codes, as far as the API shows them: no spaces, and a digit in a vendor's. */
const PARTY_CODES = { vendor_code: /^(?=\D*\d)\S{1,20}$/, other_government_entities_code: /^\S{1,10}$/ };
const cityGroups = {
  vendor: { sql: "vendor" }, agency: { sql: "agency_name" }, mwbe_category: { sql: "mwbe_category" }, industry: { sql: "industry" },
  award_method: { sql: "award_method" }, contract_type: { sql: "contract_type" },
};

export const CITY_CONTRACTS: CopyTable = {
  spec: {
    name: "contracts",
    columns: {
      ...text(
        "kind", "contract_id", "agency", "agency_code", "agency_name", "vendor", "mwbe_category", "mwbe_category_code", "purpose", "parent_contract_id", "contract_type", "contract_type_code",
        "award_method", "award_method_code", "expense_category", "industry", "industry_code", "contract_class", "pin", "apt_pin", "oca_number", "percent_covid_spending",
        "percent_other_spending", "includes_sub_vendors", "prime_vendor", "prime_purpose", "sub_contract_status", "sub_contract_reference_id"
      ),
      ...each(DEC, "current_amount", "original_amount", "spent_to_date"),
      ...each("DATE", "start_date", "end_date", "registration_date"),
      ...each("BOOLEAN", "woman_owned", "emerging", "is_repeat"),
      version: "INTEGER",
    } satisfies LocalTableSpec["columns"],
    facts: lookupFacts(CITY_LOOKUPS, fiscalYearSql("registration_date")),
  },
  source: "contracts-copy",
  title: "Checkbook NYC's registered City contracts",
  note: "Each contract is counted once, at its latest version.",
  changes: "made a smaller file from a Checkbook NYC download; added agency, category and method codes; marked the kind of each record; left out repeats of a record; no amounts changed",
  leaveOut: "is_repeat",
  codes: { ...CITY_CODES, vendor_code: PARTY_CODES.vendor_code },
  filters: {
    ...cityFilters,
    fiscal_year: yearFrom(fiscalYearSql("registration_date")),
    contract_type: codeOrName("contract_type", "contract_type_code", "contract type"),
    award_method: codeOrName("award_method", "award_method_code", "award method"),
    registration_date: days("registration_date", "registration_date", true),
    contract_includes_sub_vendors: subVendorFlag,
  },
  groups: {
    ...cityGroups,
    fiscal_year: { sql: fiscalYearSql("registration_date"), byTime: true },
    prime_vendor: { sql: "case when kind = 'sub_vendor' then prime_vendor else vendor end" },
    sub_contract_status: { sql: "sub_contract_status" },
  },
};

export const CITY_PENDING: CopyTable = {
  spec: {
    name: "contracts-pending",
    columns: {
      ...text(
        "kind", "contract_id", "agency", "agency_code", "agency_name", "vendor", "mwbe_category", "mwbe_category_code", "purpose", "original_or_modified", "parent_contract_id", "contract_type",
        "award_method", "industry", "industry_code", "pin", "apt_pin", "oca_number"
      ),
      ...each(DEC, "current_amount", "original_amount"),
      ...each("DATE", "start_date", "end_date", "received_date"),
      ...each("BOOLEAN", "woman_owned", "emerging"),
      version: "INTEGER",
    },
    facts: lookupFacts({ ...CITY_LOOKUPS, contract_type: null, award_method: null }),
  },
  source: "contracts-pending-copy",
  title: "Checkbook NYC's pending City contracts",
  note: "Pending contracts change every day. One contract can have several pending versions: amounts are added up from the latest one that matches.",
  changes: "made a smaller file from a Checkbook NYC download; added agency and category codes; marked the kind of each record; no amounts changed",
  codes: { ...CITY_CODES, vendor_code: PARTY_CODES.vendor_code },
  filters: {
    ...cityFilters,
    contract_type: codeOrName("contract_type", null, "contract type"),
    award_method: codeOrName("award_method", null, "award method"),
    received_date: days("received_date", "received_date", true),
  },
  over: "row_number() over (partition by contract_id order by version desc, received_date desc, row_no) = 1 as is_latest",
  groups: cityGroups,
};

/** What `records` can ask for on City contracts, as SQL on `kind`. */
export const CITY_RECORDS = {
  contracts: "kind in ('contract', 'order', 'master')",
  delivery_orders: "kind = 'delivery_order'",
  sub_vendors: "kind = 'sub_vendor'",
} as const;
export type CityRecords = keyof typeof CITY_RECORDS;
export type Category = "expense" | "revenue" | "all";
export function cityOnly(records: CityRecords, category: Category): string {
  if (records !== "contracts" || category === "expense") return CITY_RECORDS[records];
  return category === "revenue" ? "kind = 'revenue'" : "kind in ('contract', 'order', 'master', 'revenue')";
}

const KIND_NAMES: Record<string, string> = {
  contract: "contracts",
  order: "orders under a master agreement",
  master: "master agreements",
  delivery_order: "delivery orders",
  revenue: "revenue contracts",
  sub_vendor: "sub-vendor records",
  release: "releases",
  line: "lines",
};

const LATE =
  "count(*) filter (registration_date is not null and start_date is not null) as with_both_dates, " +
  "count(*) filter (registration_date > start_date) as registered_after_start, " +
  "median(date_diff('day', start_date, registration_date))::decimal(9,1)::varchar as median_days_from_start_to_registration";
const SUM = (column: string, only = "") => `coalesce(sum(${column})${only && ` filter (${only})`}, 0)::decimal(38,2)::varchar`;
export const CITY_MEASURES = `${SUM("current_amount")} as current_amount, ${SUM("spent_to_date")} as spent_to_date`;
const PENDING_MEASURES = `count(distinct contract_id) as contracts, ${SUM("current_amount", "is_latest")} as current_amount`;
export const cityMeasures = (pending: boolean) => (pending ? PENDING_MEASURES : `${CITY_MEASURES}, ${LATE}`);

/** Group rows for City contracts: each kind in columns of its own, never in one sum. Only the
 * order, largest first, looks at contracts and orders together. */
export function cityGroupMeasures(records: CityRecords, category: Category, pending: boolean): { groupMeasures: string; largest: string } {
  // Delivery orders have no amount in the file, so none is given: "0.00" would read as one.
  if (records === "delivery_orders") return { groupMeasures: `count(*) as records, ${SUM("spent_to_date")} as spent_to_date`, largest: "spent_to_date::decimal(38,2) desc, records desc" };
  if (records !== "contracts") {
    return { groupMeasures: `count(*) as records, ${CITY_MEASURES}`, largest: "current_amount::decimal(38,2) desc, spent_to_date::decimal(38,2) desc, records desc" };
  }
  const of = (kind: string, count: string, amount: string, spent?: string) => [
    `count(${pending ? "distinct contract_id" : "*"}) filter (kind = '${kind}') as ${count}`,
    `${SUM("current_amount", `kind = '${kind}'${pending ? " and is_latest" : ""}`)} as ${amount}`,
    ...(spent && !pending ? [`${SUM("spent_to_date", `kind = '${kind}'`)} as ${spent}`] : []),
  ];
  const late = pending
    ? []
    : [
        "count(*) filter (kind = 'contract' and registration_date > start_date) as contracts_registered_after_start",
        "median(date_diff('day', start_date, registration_date)) filter (kind = 'contract')::decimal(9,1)::varchar as contracts_median_days_from_start_to_registration",
      ];
  const expense = [
    ...of("contract", "contracts", "contract_amount", "contract_spent"),
    ...of("order", "orders", "order_amount", "order_spent"),
    ...of("master", "master_agreements", "master_agreement_ceilings"),
    ...late,
  ];
  const revenue = of("revenue", "revenue_contracts", "revenue_amount");
  const D = "::decimal(38,2)";
  return {
    groupMeasures: [...(category === "revenue" ? [] : expense), ...(category === "expense" ? [] : revenue)].join(", "),
    largest: category === "revenue" ? `revenue_amount${D} desc` : `contract_amount${D} + order_amount${D} desc, master_agreement_ceilings${D} desc${category === "all" ? `, revenue_amount${D} desc` : ""}`,
  };
}

/** The counts of lines a sum leaves out, without the ones that are 0. */
export const leftOut = (r: LocalRow): Record<string, number> => Object.fromEntries(Object.entries(r).filter(([k, v]) => k.startsWith("lines_left_out") && Number(v ?? 0) > 0).map(([k, v]) => [k, Number(v)]));

/** The counts of one answer: the kinds asked for, and the others that match, never added together. */
export function countsOf(counts: readonly LocalRow[], asked: readonly string[]): { total: number; matching: Record<string, unknown>[]; others: Record<string, unknown>[] } {
  const named = (r: LocalRow) => {
    const { kind, n, contracts, without_invoiced_amount: without, lines_left_out_of_current_amount: a, lines_left_out_of_invoiced_amount: b, with_both_dates, registered_after_start, median_days_from_start_to_registration: median, ...sums } = r;
    if (kind === "delivery_order") delete sums.current_amount;
    // Pending: `contracts` is how many contracts the records are versions of.
    const count = { kind: KIND_NAMES[String(kind)] ?? String(kind), count: Number(contracts ?? n), ...(contracts === undefined ? {} : { pending_versions: Number(n) }), ...sums, ...(Number(without) > 0 ? { without_invoiced_amount: Number(without) } : {}), ...leftOut({ lines_left_out_of_current_amount: a, lines_left_out_of_invoiced_amount: b }) };
    return Number(with_both_dates) > 0 && ["contract", "order", "master", "revenue"].includes(String(kind))
      ? { ...count, with_start_and_registration_dates: Number(with_both_dates), registered_after_start: Number(registered_after_start), median_days_from_start_to_registration: median }
      : count;
  };
  const matching = counts.filter((r) => asked.includes(String(r.kind)));
  return { total: matching.reduce((n, r) => n + Number(r.n), 0), matching: matching.map(named), others: counts.filter((r) => !asked.includes(String(r.kind))).map((r) => ({ kind: KIND_NAMES[String(r.kind)] ?? String(r.kind), count: Number(r.contracts ?? r.n) })) };
}
/** The kinds a condition from cityOnly names. */
export const kindsIn = (only: string): string[] => [...only.matchAll(/'(\w+)'/g)].map((m) => m[1]);

// Field names are the API's for the same kind of search, so a reader of one can read the other.
const LAG = "case when registration_date is not null and start_date is not null then date_diff('day', start_date, registration_date)::varchar else '' end as days_from_start_to_registration";
const PRIME_COLUMNS = [
  TEXT("contract_id", "prime_contract_id"), TEXT("vendor", "prime_vendor"), TEXT("purpose", "prime_contract_purpose"), TEXT("agency", "prime_contracting_agency"),
  TEXT("current_amount", "prime_contract_current_amount"), TEXT("original_amount", "prime_contract_original_amount"), TEXT("spent_to_date", "prime_vendor_spent_to_date"),
  TEXT("start_date", "prime_contract_start_date"), TEXT("end_date", "prime_contract_end_date"), TEXT("registration_date", "prime_contract_registration_date"), LAG,
  TEXT("award_method", "prime_contract_award_method"), TEXT("contract_type", "prime_contract_type"), TEXT("mwbe_category", "prime_vendor_mwbe_category"),
  TEXT("industry", "prime_contract_industry"), TEXT("expense_category", "prime_contract_expense_category"), TEXT("pin", "prime_contract_pin"), YES("woman_owned", "prime_woman_owned_business"), YES("emerging", "prime_emerging_business"),
  TEXT("contract_class"), TEXT("parent_contract_id"), TEXT("version", "prime_contract_version"), TEXT("includes_sub_vendors", "contract_includes_sub_vendors"),
].join(", ");
const PLAIN_COLUMNS = (registered: boolean) =>
  [
    TEXT("contract_id"), TEXT("vendor", "prime_vendor"), TEXT("purpose"), TEXT("agency"), TEXT("current_amount"), TEXT("original_amount"), TEXT("start_date"), TEXT("end_date"),
    ...(registered ? [TEXT("registration_date"), LAG] : [TEXT("received_date"), TEXT("original_or_modified")]),
    TEXT("award_method"), TEXT("contract_type"), TEXT("mwbe_category", "prime_mwbe_category"), TEXT("industry"), TEXT("pin"),
    YES("woman_owned", "woman_owned_business"), YES("emerging", "emerging_business"), TEXT("version"), TEXT("parent_contract_id"),
  ].join(", ");
const DELIVERY_COLUMNS = [
  TEXT("contract_id", "prime_contract_id"), TEXT("parent_contract_id"), TEXT("vendor", "prime_vendor"), TEXT("purpose", "prime_contract_purpose"), TEXT("agency", "prime_contracting_agency"),
  TEXT("spent_to_date", "prime_vendor_spent_to_date"), TEXT("expense_category", "prime_contract_expense_category"), TEXT("mwbe_category", "prime_vendor_mwbe_category"),
  TEXT("pin", "prime_contract_pin"), TEXT("version", "prime_contract_version"),
].join(", ");
const SUB_COLUMNS = [
  TEXT("contract_id", "prime_contract_id"), TEXT("prime_vendor"), TEXT("vendor", "sub_vendor"), TEXT("mwbe_category", "sub_vendor_mwbe_category"), TEXT("purpose", "sub_contract_purpose"),
  TEXT("sub_contract_status"), TEXT("current_amount", "sub_contract_current_amount"), TEXT("original_amount", "sub_contract_original_amount"), TEXT("spent_to_date", "sub_vendor_paid_to_date"),
  TEXT("industry", "sub_contract_industry"), TEXT("start_date", "sub_contract_start_date"), TEXT("end_date", "sub_contract_end_date"), TEXT("sub_contract_reference_id"),
  YES("woman_owned", "sub_woman_owned_business"), YES("emerging", "sub_emerging_business"), TEXT("agency", "prime_contracting_agency"), TEXT("prime_purpose", "prime_contract_purpose"),
].join(", ");

/** What get_contract adds to a registered contract's record (#10): too seldom asked for to be in every list. */
export const ONE_CONTRACT_COLUMNS = [TEXT("apt_pin", "prime_contract_apt_pin"), TEXT("oca_number", "prime_oca_number"), TEXT("percent_covid_spending"), TEXT("percent_other_spending")].join(", ");

/** The columns and order for one City listing. */
export function cityListing(records: CityRecords, category: Category, pending: boolean): { columns: string; order: string; says: string } {
  if (pending) return { columns: PLAIN_COLUMNS(false), order: "t.received_date desc, t.current_amount desc", says: "newest received first" };
  if (records === "delivery_orders") return { columns: DELIVERY_COLUMNS, order: "t.spent_to_date desc", says: "most spent first" };
  if (records === "sub_vendors") return { columns: SUB_COLUMNS, order: "t.start_date desc nulls last, t.current_amount desc", says: "newest start date first" };
  return { columns: category === "revenue" ? PLAIN_COLUMNS(true) : PRIME_COLUMNS, order: "t.registration_date desc nulls last, t.current_amount desc", says: "newest registered first" };
}
/** Most subcontracts listed with one contract. */
export const SUBS_PER_CONTRACT = 20;
/** The sub-vendor records of the contracts `ids` names, the largest of each. */
export const subsOf = (ids: string, perContract: number) =>
  `select * exclude (k) from (select contract_id as of_contract, count(*) over (partition by contract_id) as of_total, row_number() over (partition by contract_id order by current_amount desc, row_no) k, ` +
  `${SUB_COLUMNS} from t where kind = 'sub_vendor' and not is_repeat and contract_id in (${ids})) where k <= ${perContract} order by of_contract, k`;
/** What is under a master agreement: how many orders, and what was spent on them. */
export const ordersUnder = (ids: string) =>
  `select kind, count(*) as n, ${SUM("spent_to_date")} as spent_to_date from t where parent_contract_id in (${ids}) and kind in ('order', 'delivery_order') and not is_repeat group by 1 order by 1`;

// ─── NYCEDC ──────────────────────────────────────────────────────────────────

export const NYCEDC_CONTRACTS: CopyTable = {
  spec: {
    name: "contracts-nycedc",
    columns: {
      ...text(
        "contract_id", "entity_contract_number", "commodity_line", "other_government_entities", "vendor", "purpose", "budget_name", "parent_contract_id", "document_code", "contract_type",
        "contract_type_code", "award_method", "award_method_code", "industry", "industry_code", "expense_category", "pin", "apt_pin"
      ),
      ...each(DEC, "current_amount", "original_amount", "spent_to_date"),
      ...each("DATE", "start_date", "end_date"),
      version: "INTEGER",
    },
    facts: lookupFacts({ award_method: "award_method_code" }, fiscalYearSql("start_date")),
  },
  source: "nycedc-contracts-copy",
  title: "Checkbook NYC's NYCEDC contracts",
  note: "One record is one commodity line of a contract, or a master agreement. Each line carries amounts for about the whole contract, so do not add them up.",
  changes: "made a smaller file from a Checkbook NYC download; added category and method codes; no amounts changed",
  codes: { award_method: CITY_CODES.award_method, expense_category: /^(\S{1,4}|\d+)$/, other_government_entities_code: PARTY_CODES.other_government_entities_code },
  filters: {
    prime_vendor: contains("vendor"),
    vendor_name_exact: sameText("vendor"),
    contract_id: exact("contract_id"),
    entity_contract_number: exact("entity_contract_number"),
    award_method: codeOrName("award_method", "award_method_code", "award method"),
    budget_name: contains("budget_name"),
    commodity_line: exact("commodity_line"),
    pin: exact("pin"),
    fiscal_year: yearFrom(fiscalYearSql("start_date")),
    current_amount: amounts("current_amount"),
    start_date: days("start_date", "start_date"),
    end_date: days("end_date", "end_date"),
  },
  groups: {
    vendor: { sql: "vendor" }, award_method: { sql: "award_method" }, contract_type: { sql: "contract_type" }, industry: { sql: "industry" }, budget_name: { sql: "budget_name" },
    fiscal_year: { sql: fiscalYearSql("start_date"), byTime: true },
  },
};
export const NYCEDC_COLUMNS = [
  TEXT("other_government_entities"), TEXT("vendor", "prime_vendor"), TEXT("contract_id"), TEXT("version"), TEXT("parent_contract_id"), TEXT("purpose"), TEXT("original_amount"),
  TEXT("current_amount"), TEXT("spent_to_date"), TEXT("pin"), TEXT("contract_type"), TEXT("award_method"), TEXT("expense_category"), TEXT("start_date"), TEXT("end_date"),
  TEXT("document_code"), TEXT("industry", "contract_industry"), TEXT("commodity_line"), TEXT("entity_contract_number"), TEXT("budget_name"), TEXT("apt_pin"),
].join(", ");

// ─── NYCHA ───────────────────────────────────────────────────────────────────

/** NYCHA's codes are not published. Three letters or more with no digit are taken for a name. A name the copy knows is never taken for one (copyOrLive). */
const NYCHA_CODE = /^(\S{1,2}|(?=\D*\d)\S{1,6})$/;
/** The vendor as an answer shows it. */
const NYCHA_VENDOR = `case when name_left_out then '${NAME_LEFT_OUT}' else vendor end`;
const nychaName = (column: string, what: string) => codeOrName(column, null, what);
export const NYCHA_CONTRACTS: CopyTable = {
  spec: {
    name: "contracts-nycha",
    columns: {
      ...text(
        "kind", "contract_id", "purchase_order_type", "release_number", "line_number", "shipment_number", "vendor", "purpose", "item_category", "item_description", "quantity_ordered",
        "responsibility_center", "location", "contract_type", "award_method", "industry", "pin", "grant_name", "expenditure_type", "funding_source", "program", "project"
      ),
      ...each(DEC, "current_amount", "original_amount", "invoiced_amount"),
      ...each("DATE", "start_date", "end_date", "approved_date"),
      number_of_releases: "INTEGER",
      ...each("BOOLEAN", "is_repeat", "amount_adds_up", "invoiced_adds_up", "name_left_out"),
    },
    facts: lookupFacts({ purchase_order_type: null, contract_type: null, award_method: null, industry: null, responsibility_center: null }, NYCHA_YEAR),
  },
  source: "nycha-contracts-copy",
  title: "Checkbook NYC's NYCHA contracts",
  note: "Contracts, their releases and their lines are separate records of the same money, so never add one kind to another. Purchase orders have no purpose here: BetaNYC left those notes out because some name people. BetaNYC left out vendor names that may be a person's, as in its copy of NYCHA's spending.",
  changes: "made a smaller file from a Checkbook NYC download; marked the kind of each record; left out repeats of a record, the notes on purchase orders, which can name people, vendor names that may be a person's, most names of staff in titles and items, some whole titles, and borough managers' names in responsibility centers; no amounts changed",
  leaveOut: "is_repeat",
  codes: { purchase_order_type: NYCHA_CODE, responsibility_center: NYCHA_CODE, contract_type: NYCHA_CODE, award_method: NYCHA_CODE, industry: NYCHA_CODE, ...PARTY_CODES },
  filters: {
    ...vendorFilters,
    contract_id: exact("contract_id"),
    purchase_order_type: nychaName("purchase_order_type", "purchase order type"),
    responsibility_center: nychaName("responsibility_center", "responsibility center"),
    contract_type: nychaName("contract_type", "contract type"),
    award_method: nychaName("award_method", "award method"),
    industry: nychaName("industry", "industry"),
    purpose: contains("purpose"),
    pin: exact("pin"),
    fiscal_year: yearFrom(NYCHA_YEAR),
    current_amount: amounts("current_amount"),
    start_date: days("start_date", "start_date"),
    end_date: days("end_date", "end_date"),
    approved_date: days("approved_date", "approved_date", true),
  },
  groups: {
    vendor: { sql: NYCHA_VENDOR }, purchase_order_type: { sql: "purchase_order_type" }, contract_type: { sql: "contract_type" }, award_method: { sql: "award_method" }, industry: { sql: "industry" },
    fiscal_year: { sql: NYCHA_YEAR, byTime: true }, responsibility_center: { sql: "responsibility_center" }, funding_source: { sql: "funding_source" },
  },
};
export const NYCHA_RECORDS = { contracts: "kind = 'contract'", releases: "kind = 'release'", lines: "kind = 'line'" } as const;
export type NychaRecords = keyof typeof NYCHA_RECORDS;
/** Some lines have no invoiced amount, which is not the same as $0: a sum of none is "", and each sum
 * says how many records it leaves out. */
export const NYCHA_MEASURES =
  `${SUM("current_amount")} as current_amount, coalesce(sum(invoiced_amount)::decimal(38,2)::varchar, '') as invoiced_amount, count(*) filter (invoiced_amount is null) as without_invoiced_amount`;
/** For lines: only those of an order whose lines add up to it. Some orders have a line two times, each with the whole
 * amount. The sums leave those orders out, and say how many lines that is. "" when none are left. */
const LINE_SUM = (column: string, adds: string) => `coalesce((sum(${column}) filter (${adds}))::decimal(38,2)::varchar, '')`;
export const NYCHA_LINE_MEASURES =
  `${LINE_SUM("current_amount", "amount_adds_up")} as current_amount, ${LINE_SUM("invoiced_amount", "invoiced_adds_up")} as invoiced_amount, count(*) filter (invoiced_amount is null) as without_invoiced_amount, ` +
  "count(*) filter (not amount_adds_up) as lines_left_out_of_current_amount, count(*) filter (not invoiced_adds_up) as lines_left_out_of_invoiced_amount";
const nychaAmounts = (level: string) => [TEXT("current_amount", `${level}_current_amount`), TEXT("original_amount", `${level}_original_amount`), TEXT("invoiced_amount", `${level}_invoiced_amount`)];
const NYCHA_ALL = [TEXT("contract_id"), TEXT("purchase_order_type"), TEXT(NYCHA_VENDOR, "vendor"), TEXT("purpose")];
const NYCHA_DAYS = [TEXT("start_date"), TEXT("end_date"), TEXT("approved_date"), TEXT("contract_type"), TEXT("award_method"), TEXT("industry"), TEXT("pin")];
export const NYCHA_COLUMNS: Record<NychaRecords, string> = {
  contracts: [...NYCHA_ALL, ...nychaAmounts("contract"), TEXT("number_of_releases"), ...NYCHA_DAYS].join(", "),
  releases: [...NYCHA_ALL, TEXT("release_number"), ...nychaAmounts("release"), ...NYCHA_DAYS].join(", "),
  lines: [
    ...NYCHA_ALL, TEXT("release_number"), TEXT("line_number"), TEXT("shipment_number"), TEXT("item_category"), TEXT("item_description"), TEXT("quantity_ordered"), ...nychaAmounts("line"),
    YES("amount_adds_up", "current_amount_adds_up"), YES("invoiced_adds_up", "invoiced_amount_adds_up"),
    ...NYCHA_DAYS, TEXT("responsibility_center"), TEXT("location"), TEXT("grant_name"), TEXT("expenditure_type"), TEXT("funding_source"), TEXT("program"), TEXT("project"),
  ].join(", "),
};

/** Every contracts table, for the store. */
export const CONTRACT_TABLES: readonly CopyTable[] = [CITY_CONTRACTS, CITY_PENDING, NYCEDC_CONTRACTS, NYCHA_CONTRACTS];

/** The criteria the API has no name for: only a copy can use them. */
export function vendorCriteria(input: { vendor_name?: string; vendor_match?: "contains" | "exact" }, name = "vendor_name"): Criteria[] {
  if (input.vendor_match && !input.vendor_name) throw new BadFilterError("vendor_match needs a vendor_name. Add one, or leave out vendor_match.");
  if (!input.vendor_name) return [];
  return [{ name: input.vendor_match === "exact" ? "vendor_name_exact" : name, type: "value", value: input.vendor_name }];
}
