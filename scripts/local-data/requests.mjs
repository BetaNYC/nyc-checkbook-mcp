// What to ask Checkbook NYC's data feeds for, and how often, to keep BetaNYC's copies fresh (#93).
// A list, not a client: nothing here sends anything. feeds.mjs asks for the files, or a person does on
// https://www.checkbooknyc.com/data-feeds, and refresh.mjs add files them.
//
// Each request has an id: a table's name, and the year when the download is for one year
// (spending-2027, contracts). Every week: this year and last year, and the contracts whole. Every three
// months: all the years, because the City can change old records.
import { TABLES } from "./tables.mjs";

export const WEEK = 7;
export const QUARTER = 91;

/** The City's fiscal year starts in July and has the number of the year it ends in. NYCHA's is the calendar year. */
const cityYear = (day) => Number(day.slice(0, 4)) + (Number(day.slice(5, 7)) >= 7 ? 1 : 0);
const nychaYear = (day) => Number(day.slice(0, 4));

/** The spending download's columns: build-spending.mjs has no list of its own. */
const SPENDING_COLUMNS = [
  "Agency", "Associated Prime Vendor", "Budget Code", "Capital Project", "Check Amount", "Contract ID", "Contract Purpose", "Department", "Document ID", "Emerging Business", "Expense Category",
  "Expense Category Code", "Fiscal year", "Industry", "Issue Date", "M/WBE Category", "MOCS Registered", "Payee Name", "Spending Category", "Sub Contract Reference ID", "Sub Vendor", "Woman Owned Business",
];

/** One entry per table. `first` is the first year Checkbook NYC has, `yearColumn` the download's own year. `leftOut`
 * marks the records the answers do not add up (for the City's sub vendors: that they give as a sum of its own),
 * `onlyWhen` the ones a sum takes, and `latest` a column worked out over all of them, as the server does (src/local-*.ts). `groups` are the kinds there are. */
const LIST = {
  spending: { ask: "Spending, Citywide (All Agencies), Total Spending, by fiscal year", year: cityYear, first: 2010, yearColumn: "Fiscal year", columns: SPENDING_COLUMNS, money: ["check_amount"], group: "fiscal_year", leftOut: "is_sub_vendor", alsoSummed: true },
  // Not its check_amount: that is the whole check, again on each of its lines.
  "spending-nycha": { ask: "Spending, New York City Housing Authority, by fiscal year", year: nychaYear, first: 2010, group: "fiscal_year", money: ["amount_spent"], leftOut: "is_void" },
  "spending-nycedc": { ask: "Spending, NYC Economic Development Corporation, all years (one small file)", group: "fiscal_year", closedBefore: cityYear },
  contracts: { ask: "Contracts, Citywide (All Agencies), registered, all years", group: "kind", groups: ["contract", "order", "master", "delivery_order", "revenue", "sub_vendor"], leftOut: "is_repeat" },
  "contracts-pending": { ask: "Contracts, Citywide (All Agencies), pending", changesDaily: true, leftOut: "not is_latest", latest: "row_number() over (partition by contract_id order by version desc, received_date desc) = 1 as is_latest" },
  "contracts-nycha": { ask: "Contracts, New York City Housing Authority, all years", group: "kind", groups: ["contract", "release", "line"], leftOut: "is_repeat",
    // An order with a line two times, each with the whole amount: the answers leave its lines out of the sum.
    onlyWhen: { current_amount: "(kind <> 'line' or amount_adds_up)", invoiced_amount: "(kind <> 'line' or invoiced_adds_up)" },
  },
  "contracts-nycedc": { ask: "Contracts, NYC Economic Development Corporation, all years", group: "document_code", groups: ["CTA1", "MMA1"] },
  budget: { ask: "Budget, Citywide (All Agencies), by fiscal year", year: cityYear, first: 2011, group: "fiscal_year" },
  "budget-nycha": { ask: "Budget, New York City Housing Authority, by fiscal year", year: nychaYear, first: 2018, group: "fiscal_year" },
  revenue: { ask: "Revenue, Citywide (All Agencies), by budget fiscal year", year: cityYear, first: 2011, group: "budget_fiscal_year" },
  "revenue-nycha": { ask: "Revenue, New York City Housing Authority, by budget fiscal year", year: nychaYear, first: 2018, group: "budget_fiscal_year" },
};
/** Every table: what to ask for, the columns that must come back, and how two builds of it are compared. */
export const REQUESTS = Object.fromEntries(
  Object.entries(LIST).map(([table, r]) => [table, { table, edition: TABLES[table]?.edition, columns: TABLES[table]?.columns, money: TABLES[table]?.money, yearColumn: TABLES[table]?.yearly, ...r }]),
);
/** Tables that are not from Checkbook NYC and have no week: feeds.mjs never asks for them, `ask` and `check` never list them, and a
 * release can be without them. A person files a new download (refresh.mjs add); a build takes it once, and every
 * later build and release carries it on. A closed year is as for the others: City years, this one and the last still open. */
export const BY_HAND = {
  "payroll-annual": {
    table: "payroll-annual", edition: TABLES["payroll-annual"].edition, columns: TABLES["payroll-annual"].columns, yearColumn: "fiscal_year",
    money: ["regular_gross_paid", "total_ot_paid", "total_other_pay"], group: "fiscal_year", closedBefore: cityYear,
  },
};
export const ALL_TABLES = { ...REQUESTS, ...BY_HAND };
/** What two builds of a table are compared by, beside all its records: the records in the answers, and each sum. */
export const COUNTED = "records in the answers";
export function measuresOf({ money, leftOut, alsoSummed, onlyWhen = {} }) {
  const counted = leftOut ? [`not (${leftOut})`] : [];
  const filter = (all) => (all.length ? ` filter (${all.join(" and ")})` : "");
  const sum = (m, all) => `coalesce(sum(${m})${filter(all)}, 0)::varchar`;
  return {
    ...(leftOut && { [COUNTED]: `(count(*)${filter(counted)})::varchar` }),
    ...Object.fromEntries(money.map((m) => [m, sum(m, [...counted, ...(onlyWhen[m] ? [onlyWhen[m]] : [])])])),
    ...(alsoSummed && Object.fromEntries(money.map((m) => [`${m} of sub vendors`, sum(m, [leftOut])]))),
  };
}
/** Whether --accept can name it: a table, or one of its years or kinds. */
export function acceptable(text) {
  const [table, group, ...more] = text.split(":");
  if (!Object.hasOwn(ALL_TABLES, table) || more.length) return false;
  if (group === undefined) return true;
  const { year, closedBefore, groups = ["all"] } = ALL_TABLES[table];
  return year || closedBefore ? /^\d{4}$/.test(group) : groups.includes(group);
}
/** A download of every year at once. Only the City's spending has one: the first file, of December 2026. */
export const ALL_YEARS = "spending-all";
/** The one column it has beside the download's: BetaNYC noted there which download a record is from. */
export const OURS = "betanyc_source_file";

/** All the requests there are on a day: {id, table, year, weekly}. */
export function requestsOn(day) {
  return Object.values(REQUESTS).flatMap(({ table, year, first }) => {
    if (!year) return [{ id: table, table, weekly: true }];
    const now = year(day);
    return Array.from({ length: now - first + 1 }, (_, i) => ({ id: `${table}-${now - i}`, table, year: now - i, weekly: i < 2 }));
  });
}
/** The request an id stands for, or undefined. */
export const requestOf = (id, day) => (id === ALL_YEARS ? { id, table: "spending" } : Object.hasOwn(BY_HAND, id) ? { id, table: id } : requestsOn(day).find((r) => r.id === id));
