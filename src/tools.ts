/**
 * Tool registration for the NYC Checkbook MCP server.
 *
 * Zod schemas here are the single source of truth for each tool's input
 * schema: tools/list gives them as JSON Schema, and the one tools/call handler
 * (registerTools) parses the arguments with them (#76).
 *
 * The domain contracts (criteria names, response columns, required-field
 * rules, and the smart_search availability handling) match the live
 * CheckbookNYC API as verified in PR #4 (2026-07-06): the Budget year
 * criterion is "year" (not "fiscal_year"); payroll exposes no employee-name
 * fields; smart_search returns a structured unavailability result when the
 * WAF/JS-rendered web endpoint is unusable server-side.
 */

import { z } from "zod";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { getParseErrorMessage } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  callCheckbookApi,
  CheckbookApiError,
  smartSearch,
  DEFAULT_COLUMNS,
  type Criteria,
  type DataDomain,
} from "./checkbook.js";
import { BETANYC_INPUT_SCHEMAS, betanycTools, COPY_SOURCES, SPENDING_COPY_SOURCE } from "./betanyc.js";
import {
  aboutCopy,
  BadFilterError,
  LOCAL_PAGE_MAX,
  LocalStoreError,
  localSpendingFromEnv,
  NotInCopyError,
  SUM_GROUPS,
  checkFilters,
  coverage,
  type LocalSpending,
  type SumGroup,
} from "./local-spending.js";
import type { LocalRow, LocalStore, LocalTable } from "./local-store.js";
import { aboutNames, aboutTable, copyGroups, copyPage, hasContract, isKnownName, openEnds, type CopyTable, type NamesMet } from "./local-tables.js";
import { BLANK, BUDGET_TABLES, CITY_BUDGET, CITY_REVENUE, largestOf, NYCHA_BUDGET, NYCHA_REVENUE, sumsOf, type SimpleTable } from "./local-budget.js";
import { NYCEDC_SPENDING, NYCHA_SPENDING, OTHER_SPENDING_TABLES } from "./local-other-spending.js";
import {
  CITY_CONTRACTS, CITY_PENDING, CITY_RECORDS, cityGroupMeasures, cityListing, cityMeasures, cityOnly, CONTRACT_TABLES, countsOf, kindsIn, NYCEDC_COLUMNS, NYCEDC_CONTRACTS,
  NYCHA_COLUMNS, NYCHA_CONTRACTS, NYCHA_MEASURES, NYCHA_RECORDS, ordersUnder, SUBS_PER_CONTRACT, subsOf, vendorCriteria, type CityRecords, type NychaRecords,
} from "./local-contracts.js";
import { errorSummary, officialKind, parseDataSources, provenance, readOnlyAnnotations, toolError, type ToolAnnotations } from "./betanyc-tools.js";
import { readFileSync } from "node:fs";

// ─── Disclaimer ──────────────────────────────────────────────────────────────

const DISCLAIMER =
  // The source and publisher are in the source line above it (answerProvenance).
  "\n\n---\n⚠️ Data disclaimer: Accuracy depends on data " +
  "submitted by City agencies to the Comptroller's office. Records may be " +
  "incomplete, delayed, or reflect amendments. Verify critical figures " +
  "directly at checkbooknyc.com or via FOIL request to the relevant agency.";

// Every data answer names its source, a link and its as-of (#52, #53), from the source this
// server's DATA-SOURCES.json gives for the tool, so an answer and about_data cannot disagree.
// Every Checkbook tool asks the live API, so the as-of is the time of the request.
const DATA_SOURCES = parseDataSources(
  readFileSync(new URL("../DATA-SOURCES.json", import.meta.url), "utf8")
).doc;

/** What this server does to the data, in one line, for the Source line of each answer. It
 * must agree with the source's `changes` in DATA-SOURCES.json, which about_data gives
 * (test/answers.test.mjs checks the kind; the details are said in full there). */
const API_CHANGES =
  "converted from XML to JSON; asks for fewer fields than the API offers; spaces trimmed from the ends of values; rows not dropped or reordered";
const SMART_SEARCH_CHANGES =
  "fields picked out of the web page's text; results with no readable fields left out; only the first line of a value kept; a field name seen twice keeps its last value; total_results is this server's own count when the page shows no total";
/** The copy an answer came from: its date, how many downloads it was joined from and, for a table
 * other than spending, which one it is. */
export type AnswerCopy = Pick<LocalTable, "dataDate" | "downloads"> & { def?: Pick<CopyTable, "source" | "changes"> };
const spendingCopyChanges = ({ downloads: n }: AnswerCopy) =>
  `${n === 1 ? "made a smaller file from a Checkbook NYC download" : `joined ${n === 2 ? "two" : n} Checkbook NYC downloads into one file`}; added agency codes; left some fields out; sorted the records; no amounts changed`;
const spendingSumChanges = ({ downloads: n }: AnswerCopy) =>
  `added up the checks in a file ${n === 1 ? "made from a Checkbook NYC download" : `joined from ${n === 2 ? "two" : n} Checkbook NYC downloads`}; left out sub-vendor records, which repeat money already in the prime vendor's checks`;
const CHANGES_BY_SOURCE: Record<string, string> = {
  spending: API_CHANGES,
  contracts: API_CHANGES,
  budget: API_CHANGES,
  payroll: API_CHANGES,
  revenue: API_CHANGES,
  "nycedc-contracts": API_CHANGES,
  "nycha-contracts": API_CHANGES,
  "smart-search": SMART_SEARCH_CHANGES,
};

/** The provenance block for one answer from `tool`. Throws if DATA-SOURCES.json has no
 * source for it (assertEveryToolExplained in the tests keeps that from shipping). A source that
 * about_data says BetaNYC modified gets the same answer here: "BetaNYC modified this data: …
 * Official record: …" (module 1.5.2's changedByBetanyc), never a bare "Source: …". */
export function answerProvenance(tool: string, now: Date = new Date(), copy?: AnswerCopy) {
  // A local copy is its own source: an answer from it gives the copy's date, not "live" (#32).
  const copyId = copy && (copy.def?.source ?? SPENDING_COPY_SOURCE);
  const s = DATA_SOURCES?.sources.find(
    (x) => x.valid && x.tools.includes(tool) && (copyId ? x.id === copyId : !(COPY_SOURCES as readonly string[]).includes(x.id ?? ""))
  );
  if (!s?.source_name || !s.publisher?.name || !s.source_url) {
    throw new Error(`DATA-SOURCES.json has no usable source for ${tool}`);
  }
  const kind = officialKind(s.official === true, s.changes?.changed === true, s.changes?.steps ?? []);
  let changedByBetanyc: { kind: Exclude<typeof kind, "published-as-is">; detail: string } | undefined;
  if (kind !== "published-as-is") {
    const detail = copy
      ? copy.def?.changes ?? (tool === "sum_spending" ? spendingSumChanges : spendingCopyChanges)(copy)
      : CHANGES_BY_SOURCE[s.id ?? ""];
    if (!detail) throw new Error(`No one-line description of BetaNYC's changes for source ${s.id}`);
    changedByBetanyc = { kind, detail };
  }
  return provenance(
    { sourceName: s.source_name, publisher: s.publisher.name, sourceUrl: s.source_url, kind: copy ? "snapshot" : "live", asOf: copy?.dataDate, changedByBetanyc },
    now
  );
}

/** A data answer: the JSON (with its `source` object), then the source line and the disclaimer.
 * `copy` is the local copy, for an answer that came from it. */
function textResult(tool: string, json: Record<string, unknown>, copy?: AnswerCopy): CallToolResult {
  const p = answerProvenance(tool, new Date(), copy);
  return {
    content: [
      { type: "text", text: `${JSON.stringify({ ...json, source: p.provenance }, null, 2)}\n\n${p.text}${DISCLAIMER}` },
    ],
  };
}

/** One plain sentence on which records an answer holds and how to get the rest (#54). */
export function showing(total: number, page: number, pageSize: number, returned: number, max = MAX_RECORDS_PER_CALL): string {
  const n = (x: number) => x.toLocaleString("en-US");
  if (total === 0) return "No records match.";
  const from = (page - 1) * pageSize + 1;
  if (returned === 0) {
    const last = Math.ceil(total / pageSize);
    return `No records on page ${n(page)}: there are ${n(total)}, so the last page at page_size=${n(pageSize)} is ${n(last)}.`;
  }
  const to = from + returned - 1;
  const rest = total - to;
  return rest > 0
    ? `Showing records ${n(from)} to ${n(to)} of ${n(total)}. For the next ${n(Math.min(pageSize, rest))}, call again with page=${n(page + 1)} (page_size up to ${n(max)}).`
    : `Showing records ${n(from)} to ${n(to)} of ${n(total)}, the last of them.`;
}

const ISSUES_URL = "https://github.com/BetaNYC/nyc-checkbook-mcp/issues";

/** What to try after a Checkbook NYC failure, by kind (#57). Non-XML replies (#39) carry
 * their own advice in the message. */
function whatToTry(err: CheckbookApiError): string {
  switch (err.kind) {
    case "network":
      return "Try again in a minute. If it keeps failing, Checkbook NYC may be down.";
    case "timeout":
      return "Try a narrower search (a shorter date range, one agency, a smaller page_size), or try again later.";
    case "redirect":
      return "Wait several minutes before trying again, and do not repeat the call right away.";
    case "refused":
    case "locked":
      return ""; // refusedMessage and lockedMessage already say stop and report (#51)
    case "http":
      return (err.status ?? 0) >= 500
        ? "Checkbook NYC had a problem. Try again in a few minutes."
        : "Check the values sent against the tool's parameter descriptions.";
    case "api":
      return "Check each value against the tool's parameter descriptions; the API's own message is below.";
    case "silent-empty":
      return "Try different filters, for example without fiscal_year or with a date range.";
    default:
      return "";
  }
}

/** What to say when the local copy did not answer. "unavailable" is said only by sum_spending:
 * the other tools ask the live API instead. */
const LOCAL_PROBLEMS: Record<LocalStoreError["problem"], string> = {
  starting:
    "This server is still checking its copy of the spending data. Nothing is wrong with your question. Try again in a minute, or use search_spending with live=true.",
  busy: "This server is busy: too many spending questions at once. Nothing is wrong with your question. Try again in a minute.",
  "too-big":
    "That question is too big for this server's memory limit. Make it smaller: add fiscal_year, agency_code or payee_name, use a shorter date range, or group by something with fewer values.",
  "too-slow":
    "That question took too long, so it was stopped. Make it smaller: add fiscal_year, agency_code or payee_name, or use a shorter date range.",
  canceled: "The question was canceled.",
  unavailable:
    "BetaNYC's copy of the spending data is not available on this server right now, and Checkbook NYC's API cannot add up checks. " +
    "Try again in a few minutes, or use search_spending to list the checks.",
};

/** Every failure, as an isError result: what went wrong, what to try, and the API's own
 * words cut to 500 characters (toolError from the shared module, #57). No stack traces, no
 * file paths: an error this server did not write itself gives only its first plain line
 * (errorSummary). */
export function failure(err: unknown): CallToolResult {
  if (err instanceof CheckbookApiError) {
    const msg = [err.message, whatToTry(err)].filter(Boolean).join(" ");
    return toolError(msg, { upstreamBody: err.upstream }) as CallToolResult;
  }
  if (err instanceof LocalStoreError) return toolError(LOCAL_PROBLEMS[err.problem]) as CallToolResult;
  // Our own guidance (a refused input) is already a sentence that says what to do. Anything
  // else is a bug in this server.
  return toolError(
    err instanceof GuidanceError || err instanceof BadFilterError
      ? err.message
      : `The tool failed: ${errorSummary(err).replace(/\.$/, "")}. Try again; if it keeps failing, report it at ${ISSUES_URL}`
  ) as CallToolResult;
}

/** An input this server refuses on purpose, with guidance (not a bug). */
export class GuidanceError extends Error {}

async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return failure(err);
  }
}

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

// The API's own ceiling. Note the practical limit for an MCP response is the
// caller's context window, not this number, which is why the default stays 50.
export const MAX_RECORDS_PER_CALL = 20_000;

/** Rows get_contract asks for (one per contract version or line). */
export const GET_CONTRACT_MAX = 10;


export async function runSearch(
  tool: string,
  domain: DataDomain,
  columns: string[],
  criteria: Criteria[],
  page: number,
  page_size: number,
  extra?: Record<string, unknown>,
  canceled?: AbortSignal
): Promise<CallToolResult> {
  // The API accepts up to 20,000 records per call (confirmed by the
  // Comptroller's office, 2026-07-28). We previously clamped to 1,000, which
  // silently capped anyone asking for more and wasted the 1 req/sec budget by
  // forcing extra calls. Same bug class as New-York-City-Budget#42.
  const pageSize = Math.min(page_size, MAX_RECORDS_PER_CALL);
  const result = await callCheckbookApi({
    type_of_data: domain,
    records_from: (page - 1) * pageSize + 1,
    max_records: pageSize,
    criteria,
    response_columns: columns,
  }, canceled);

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
    showing: showing(result.total_records, page, pageSize, result.records.length),
    records: result.records,
  });
}

// ─── Spending: BetaNYC's local copy, or the live API (#32) ───────────────────

/** An issue-date or amount filter, for the spending tools. */
function spendingCriteria(input: Omit<SpendingFilters, "spending_category"> & { spending_category?: string; payee_match?: "contains" | "exact" }): Criteria[] {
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
async function spendingPage(
  local: LocalSpending | undefined,
  tool: string,
  criteria: Criteria[],
  input: { page: number; page_size: number; live?: boolean },
  signal: AbortSignal | undefined,
  extra?: Record<string, unknown>
): Promise<CallToolResult> {
  const { page, page_size } = input;
  const live = async (note?: Record<string, unknown>) => {
    if (criteria.some((c) => c.name === "payee_name_exact")) throw new GuidanceError(`${note ? `${String(note.answered_by).replace(/^Checkbook NYC's live API: /, "").replace(/\.$/, "")}, and ` : ""}Checkbook NYC's live API cannot match a whole payee name. Leave out payee_match.`);
    return runSearch(tool, "Spending", DEFAULT_COLUMNS["Spending"], criteria, page, page_size, { ...extra, ...note }, local && signal);
  };
  if (!local) return live();
  checkFilters(criteria); // before choosing a side: a value that is wrong on both is never sent on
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
    found = await local.search(criteria, page, page_size, signal);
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
      records,
    },
    table
  );
}

/** What an answer says of the payee names a filter met. */
function payeesMet(found: { names?: NamesMet }, criteria: readonly Criteria[]): Record<string, unknown> {
  const c = criteria.find((x) => x.name === "payee_name" || x.name === "payee_name_exact");
  return aboutNames(found.names, { value: c?.value ?? "", exact: c?.name === "payee_name_exact", what: "payee", counted: "records" }) ?? {};
}

/** Most groups one sum_spending answer lists. */
const SUM_LIMIT_MAX = 500;

async function spendingSum(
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
const COPY_PROBLEMS = (what: string): Partial<Record<LocalStoreError["problem"], string>> => ({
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
async function copyOrLive(
  local: LocalSpending | undefined,
  def: CopyTable,
  input: { live?: boolean; page_size?: number },
  copyOnly: string[],
  signal: AbortSignal,
  fromCopy: (store: LocalStore) => Promise<CallToolResult | undefined>,
  askApi: (note?: Record<string, unknown>) => Promise<CallToolResult>
): Promise<CallToolResult> {
  if (!local) return askApi();
  // The copy takes names where the API takes codes only: a name is never sent there as a code. The
  // names come from the copy, so wait for its first check.
  if (Object.keys(def.codes ?? {}).some((k) => (input as Record<string, unknown>)[k])) {
    await local.store.table(def.spec.name, signal).catch((err) => {
      if (signal.aborted) throw new LocalStoreError("canceled", "the question was canceled");
      if (err instanceof LocalStoreError && err.problem === "starting") throw new GuidanceError(COPY_PROBLEMS(def.title).starting ?? err.message);
    });
  }
  const named = namesGiven(def, input, local.store);
  const live = (note?: Record<string, unknown>) => {
    if (named.length) {
      const why = note ? `${String(note.answered_by).replace(/^Checkbook NYC's live API: /, "").replace(/\.$/, "")}, and ` : "";
      throw new GuidanceError(`${why}${why ? "the" : "The"} live API takes ${named.join(" and ")} only as a code, not a name. Use the code, or leave it out.`);
    }
    return askApi(note);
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

/** How to ask the live API, said only where the same question can be put to it. */
const liveTip = (def: CopyTable, input: object, store: LocalStore) =>
  usedCopyOnly({ ...input }, ["vendor_match", "records", "parent_contract_id", "group_by", "keyword"]).length || (def.source.startsWith("contracts") && usedCopyOnly({ ...input }, ["vendor_name"]).length) || namesGiven(def, input, store).length ? "" : ASK_LIVE;

/** The inputs that hold a name where the live API takes only a code. */
function namesGiven(def: CopyTable, input: object, store: LocalStore): string[] {
  return Object.entries(def.codes ?? {}).filter(([k, code]) => {
    const v = (input as Record<string, unknown>)[k];
    return typeof v === "string" && v !== "" && (!code.test(v) || isKnownName(store.peek(def.spec.name), k.replace(/_code$/, ""), v));
  }).map(([k]) => k);
}

/** The fields every listing from a copy has. */
const pageFields = (total: number, page: number, page_size: number, returned: number) => ({
  total_records: total,
  page,
  page_size,
  has_more: total > page * page_size,
  showing: showing(total, page, page_size, returned, LOCAL_PAGE_MAX),
});
const groupFields = (by: string, total: number, page: number, page_size: number, groups: LocalRow[]) => ({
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
function checkStatusFilters(input: ContractsSearchInput): void {
  const pending = input.status === "pending";
  const other = usedCopyOnly({ ...input }, pending ? ["registration_date_from", "registration_date_to", "contract_includes_sub_vendors"] : ["received_date_from", "received_date_to"]);
  if (other.length) throw new GuidanceError(`${other.join(" and ")} ${other.length === 1 ? "is" : "are"} only for ${pending ? "registered" : "pending"} contracts. Leave ${other.length === 1 ? "it" : "them"} out, or change status.${pending ? " Pending contracts have received_date_from and received_date_to." : ""}`);
}

/** search_contracts from the copy. Undefined when a contract asked for by its number is not there. */
async function cityFromCopy(store: LocalStore, input: CityInput, signal: AbortSignal): Promise<CallToolResult | undefined> {
  const pending = input.status === "pending";
  const def = pending ? CITY_PENDING : CITY_CONTRACTS;
  const what = (input.records ?? "").replace("sub_vendors", "sub-vendor records").replace("_", " ");
  if (pending && input.records && input.records !== "contracts") throw new GuidanceError(`Pending contracts have no ${what} here. Leave out records.`);
  if (input.category === "revenue" && input.records && input.records !== "contracts") throw new GuidanceError(`Revenue contracts have no ${what}. Leave out category, or records.`);
  // A contract number says what kind it is, so it is found without saying `records` or `category`.
  const id = input.contract_id || undefined;
  if (id && !pending) checkCategory(id, input.category);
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
  const base = { criteria, only, page, pageSize, measures: cityMeasures(pending), kind: "kind", ...vendorAsked(input, pending ? "count(distinct contract_id)" : undefined) };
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
      answered_by: aboutTable(def, found.table, liveTip(def, input, store)),
      counts: matching,
      ...vendorNames(found, input, pending ? "contracts" : "records"),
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

/** Refuses category="revenue" for a contract whose number says it is not one. */
function checkCategory(contract_id: string, category: string): void {
  if (category === "revenue" && !contract_id.startsWith("RCT")) throw new GuidanceError(`${contract_id.slice(0, 40)} is not a revenue contract: their numbers start with RCT. Leave out category.`);
}

/** The category when the caller gives none: expense, or what a contract number shows. A registered revenue
 * contract's starts with RCT, in the copy and the API. A few pending ones do not, so a pending
 * contract is looked for in all of them. */
const categoryOf = (contract_id: string | undefined, pending: boolean): "expense" | "revenue" | "all" =>
  contract_id?.startsWith("RCT") ? "revenue" : contract_id && pending ? "all" : "expense";

/** For a filter by vendor name: the question which names it met, and what the answer says of them. */
const vendorAsked = (input: { vendor_name?: string; vendor_match?: string }, count?: string) =>
  input.vendor_name ? { names: { column: "vendor", value: input.vendor_name, count: count ?? "count(*)" } } : {};
/** `counted` names what the numbers beside the names are. */
const vendorNames = (found: { names?: NamesMet }, input: { vendor_name?: string; vendor_match?: string }, counted: string) =>
  aboutNames(found.names, { value: input.vendor_name ?? "", exact: input.vendor_match === "exact", what: "vendor", counted }) ?? {};

/** Most sub-vendor records get_contract lists. */
const SUBS_IN_ONE_CONTRACT = 50;

/** get_contract from the copy. Undefined when it is not there. */
async function oneFromCopy(store: LocalStore, contract_id: string, pending: boolean, asked: "expense" | "revenue" | undefined, signal: AbortSignal): Promise<CallToolResult | undefined> {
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
      only, page: 1, pageSize: GET_CONTRACT_MAX, measures: cityMeasures(pending), kind: "kind", columns: listing.columns, order: listing.order,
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
      answered_by: aboutTable(def, table, "For newer versions, call search_contracts with this contract_id and live=true."),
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
  "Checkbook NYC's all-years file has no year column. Here fiscal_year is BetaNYC's own reading: the calendar year (NYCHA's fiscal year) in which the record was approved or, with no approval date, started. Checkbook NYC's own list for a year can differ.";
const NYCEDC_YEAR_NOTE =
  "Checkbook NYC's all-years file has no year column. Here fiscal_year is BetaNYC's own reading: contracts that start between July 1 and June 30 of that year. Checkbook NYC's own list for a year can differ.";

type EntityInput = { contract_id?: string; entity_contract_number?: string; vendor_name?: string; vendor_match?: "contains" | "exact"; fiscal_year?: string; group_by?: string; page: number; page_size: number };

/** What only NYCHA's lines say. */
const NYCHA_LINES_ONLY = ["responsibility_center", "funding_source"];

async function nychaFromCopy(store: LocalStore, input: EntityInput & { records?: NychaRecords; responsibility_center?: string }, criteria: Criteria[], signal: AbortSignal): Promise<CallToolResult | undefined> {
  const def = NYCHA_CONTRACTS;
  const records = input.records ?? "contracts";
  const lineOnly = records === "lines" ? undefined : input.responsibility_center && isKnownName(store.peek(def.spec.name), "responsibility_center", input.responsibility_center) ? "responsibility_center" : NYCHA_LINES_ONLY.find((k) => k === input.group_by);
  if (lineOnly) throw new GuidanceError(`Only lines have a ${lineOnly.replace("_", " ")}. Call again with records="lines".`);
  const { page, page_size: pageSize, group_by: by } = input;
  const base = { criteria: [...openEnds(criteria, { ...input }).filter((c) => c.name !== "vendor_name"), ...vendorCriteria(input)], only: NYCHA_RECORDS[records], page, pageSize, measures: NYCHA_MEASURES, kind: "kind", ...vendorAsked(input) };
  const found = by
    ? await copyGroups(store, def, { ...base, by, groupMeasures: `count(*) as ${records}, ${NYCHA_MEASURES}`, largest: "current_amount::decimal(38,2) desc" }, signal)
    : await copyPage(store, def, { ...base, columns: NYCHA_COLUMNS[records], order: "coalesce(t.approved_date, t.start_date) desc nulls last, t.current_amount desc" }, signal);
  const { total, matching, others } = countsOf(found.counts, kindsIn(base.only));
  if (input.contract_id && found.counts.length === 0 && !(await hasContract(store, def, input.contract_id, signal))) return undefined;
  return textResult(
    "search_nycha_contracts",
    {
      answered_by: aboutTable(def, found.table, liveTip(def, input, store)),
      counts: matching,
      ...vendorNames(found, input, records),
      ...(others.length ? { also_match_but_not_counted: others } : {}),
      notes: [
        ...(input.fiscal_year || by === "fiscal_year" ? [NYCHA_YEAR_NOTE] : []),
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

async function nycedcFromCopy(store: LocalStore, input: EntityInput, criteria: Criteria[], signal: AbortSignal): Promise<CallToolResult | undefined> {
  const def = NYCEDC_CONTRACTS;
  const { page, page_size: pageSize, group_by: by } = input;
  // CTA1 is an order under a master agreement, MMA1 a master agreement: never one count.
  const count = "count(distinct contract_id) filter (document_code <> 'MMA1') as contracts, count(distinct contract_id) filter (document_code = 'MMA1') as master_agreements, count(commodity_line) as lines";
  const base = {
    criteria: [...openEnds(criteria, { ...input }).filter((c) => !["status", "category", "prime_vendor"].includes(c.name)), ...vendorCriteria(input, "prime_vendor")],
    only: "true", page, pageSize, measures: count, kind: "'line'", ...vendorAsked(input, "count(distinct contract_id)"),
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
      ...vendorNames(found, input, "contracts"),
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
export const OTHER_COPIES: readonly CopyTable[] = [...CONTRACT_TABLES, ...BUDGET_TABLES, ...OTHER_SPENDING_TABLES];

const payeeAsked = (criteria: readonly Criteria[]) => {
  const value = criteria.find((c) => c.name === "payee_name" || c.name === "payee_name_exact")?.value;
  return value ? { names: { column: "payee_name", value, count: "count(*)" } } : {};
};

interface SimpleInput {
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
    ? await copyGroups(store, def, { ...base, by, groupMeasures: `count(*) as records, ${sumsOf(def)}`, largest: largestOf(def) }, signal)
    : await copyPage(store, def, { ...base, columns: def.columns, order: def.order, countsOnly: totalsOnly }, signal);
  const { kind: _kind, n, ...totals } = noBlanks(found.counts[0] ?? {});
  if ("groups" in found) found.groups = found.groups.map(noBlanks);
  const note = def.adding(found.table);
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
          ? { ...pageFields(Number(n ?? 0), page, pageSize, found.records.length), order: def.says, records: found.records }
          : {}),
    },
    { ...found.table, def }
  );
}

/** search_budget and search_revenue: the City's table or NYCHA's, or the live API, which has only the City's here. */
function budgetOrRevenue(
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
function checkCityOnly(input: { keyword?: string; spending_category?: string; group_by?: string }): void {
  const by = input.group_by ?? "";
  const having = input.keyword ? ["nycedc", "nycha"] : [NYCEDC_SPENDING, NYCHA_SPENDING].filter((t) => Object.hasOwn(t.groups, by)).map((t) => (t === NYCHA_SPENDING ? "nycha" : "nycedc"));
  const other = `only with ${having.map((e) => `entity="${e}"`).join(" or ")}`;
  if (input.keyword) throw new GuidanceError(`keyword works ${other}. For the City, use payee_name, or group_by in sum_spending.`);
  if (input.spending_category === "s8") throw new GuidanceError('Section 8 (s8) is NYCHA\'s spending. Add entity="nycha".');
  if (input.group_by && !Object.hasOwn(SUM_GROUPS, input.group_by)) throw new GuidanceError(`group_by="${input.group_by}" works ${other}. The City's spending can be grouped by ${Object.keys(SUM_GROUPS).join(", ")}.`);
}

/** search_spending and sum_spending for NYCEDC or NYCHA: from the copy, or not at all. `sums` leaves the records out. */
async function entitySpending(local: LocalSpending, tool: string, input: SimpleInput, criteria: Criteria[], signal: AbortSignal, sums = false): Promise<CallToolResult> {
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
const usedCopyOnly = (input: Record<string, unknown>, names: string[]) => names.filter((n) => input[n] !== undefined && input[n] !== "");

// ─── Shared schema fragments ─────────────────────────────────────────────────

// Bounded, not clamped. #19 established that this server rejects bad input rather
// than silently coercing it; an unbounded page/page_size reached the wire as
// max_records=-5 or records_from=-49, spending a request from a 1/sec budget on a
// call that cannot succeed.
const pageSchema = z
  .number()
  .int()
  .min(1)
  .optional()
  .default(1)
  .describe("Page number, 1-based (default: 1)");
const pageSizeSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_RECORDS_PER_CALL)
  .optional()
  .default(50)
  .describe("Results per page (default: 50, max: 20000)");
const fiscalYearSchema = z.string().optional().describe("Fiscal year, e.g. '2024'");
// Agency codes, vendor names, contract field names and the fiscal year are explained in full
// once, in the server instructions (src/betanyc.ts, CHECKBOOK_GUIDE) (#59). Some AI apps ignore
// server instructions, so each tool that needs one also carries a short, must-have version.
// Every agency code example is a checked one (test/agency-codes.test.mjs).
const AGENCY_CODE = "3-digit agency code, e.g. '056' for NYPD, '040' for Education";
/** Where to look up a contract by vendor name, said on the tools that take a vendor. */
const VENDOR_NAME_TIP = "To find contracts by vendor name: search_spending payee_name, then its contract_id.";
/** Vendor names on contracts: a product is often sold through a reseller. */
const RESELLER_TIP = "The vendor may be a reseller, not the product's maker.";
/** Record field names by contract shape. */
const CONTRACT_FIELDS =
  "Fields: registered expense/all use prime_contract_*; registered revenue and pending use plain names (contract_id, purpose).";
const agencyCodeSchema = z.string().optional().describe(AGENCY_CODE);
/** Checkbook NYC's spending category codes, from its own list
 * (https://www.checkbooknyc.com/ref_code_list/spending_category, read 2026-12-23). The old
 * description said 'c' = capital and 'e' = expense: 'c' is Contracts and 'e' matched nothing,
 * which read as "no spending" (test bench, 2026-12-23). "ts" (Total) is left out: the API docs
 * say to omit the criterion for total spending. */
export const SPENDING_CATEGORY_CODES = ["cc", "c", "p", "o", "ta"] as const;

const liveSchema = z.boolean().optional().describe("true: ask Checkbook NYC's live API, not BetaNYC's copy");
/** Said on the contracts tools when the server has a copy of them. */
const CONTRACTS_COPY_TIP =
  "Answers come from BetaNYC's copy, one record per contract, with counts and totals; group_by gives the largest vendors, agencies and so on. " +
  "vendor_code, or live=true, asks Checkbook NYC's live API. With the live API: ";
const ENTITY_COPY_TIP = "Answers come from BetaNYC's copy, with counts; group_by gives the largest vendors and so on. Codes the copy lacks, or live=true, ask Checkbook NYC's live API. ";
/** Said on search_spending when the server has a local copy. */
const COPY_TIP = `Answers come from BetaNYC's copy (page_size up to ${LOCAL_PAGE_MAX}) unless live=true.`;

// Inputs a contracts tool has only where there is a copy.
const vendorMatchSchema = z.enum(["contains", "exact"]).optional().describe("How vendor_name matches, in any case: contains (default, and the safer choice: one vendor can be under several names, such as with and without INC.) or exact, which misses those");
const groupBySchema = <K extends string>(names: readonly K[]) =>
  z.enum(names as unknown as [K, ...K[]]).optional().describe("Count and add up by this instead of listing records; page_size is then how many groups");
const cityCopyShape = {
  vendor_match: vendorMatchSchema,
  records: z.enum(Object.keys(CITY_RECORDS) as [CityRecords, ...CityRecords[]]).optional()
    .describe("What to list and count: contracts (default), delivery_orders (small orders under master agreements, 5.6 million), or sub_vendors (one per subcontract; vendor, M/WBE, amount and date filters are then the sub-vendor's)"),
  parent_contract_id: z.string().optional().describe("Master agreement ID: the orders under it"),
  group_by: groupBySchema(Object.keys(CITY_CONTRACTS.groups)),
  live: liveSchema,
};
const nychaCopyShape = {
  vendor_match: vendorMatchSchema,
  records: z.enum(Object.keys(NYCHA_RECORDS) as [NychaRecords, ...NychaRecords[]]).optional().describe("What to list and count: contracts (default), releases (orders under a contract) or lines (items)"),
  group_by: groupBySchema(Object.keys(NYCHA_CONTRACTS.groups)),
  live: liveSchema,
};
const nycedcCopyShape = { vendor_match: vendorMatchSchema, group_by: groupBySchema(Object.keys(NYCEDC_CONTRACTS.groups)), live: liveSchema };
const entitySchema = z.enum(["city", "nycha"]).optional().describe("Whose: city (default) or nycha (the Housing Authority)");
const budgetCopyShape = {
  entity: entitySchema,
  keyword: z.string().optional().describe("Words in the department, budget name or expense category (NYCHA: also the funding source, responsibility center, program or project)"),
  group_by: groupBySchema([...new Set([CITY_BUDGET, NYCHA_BUDGET].flatMap((t) => Object.keys(t.groups)))]),
  live: liveSchema,
};
const revenueCopyShape = {
  entity: entitySchema,
  keyword: z.string().optional().describe("Words in the revenue category, class or source (NYCHA: also the budget name, funding source or responsibility center)"),
  group_by: groupBySchema([...new Set([CITY_REVENUE, NYCHA_REVENUE].flatMap((t) => Object.keys(t.groups)))]),
  live: liveSchema,
};
const BUDGET_COPY_TIP = " Answers come from BetaNYC's copy, with totals; group_by gives totals by year, agency and so on. Filters take the names the records show. NYCHA too, with entity=\"nycha\". live=true asks Checkbook NYC's live API.";
const spendingEntitySchema = z
  .enum(["city", "nycedc", "nycha"])
  .optional()
  .describe("Whose: city (default), nycedc (Economic Development Corporation; its payments are in the City's too) or nycha (Housing Authority; calendar years)");
const SPENDING_GROUPS = [...new Set([SUM_GROUPS, NYCEDC_SPENDING.groups, NYCHA_SPENDING.groups].flatMap((g) => Object.keys(g)))];
const otherSpendingShape = {
  entity: spendingEntitySchema,
  payee_match: z.enum(["contains", "exact"]).optional().describe("How payee_name matches, in any case: contains (default, and the safer choice: one payee can be under several names, such as with and without INC.) or exact, which misses those"),
  spending_category: z.enum([...SPENDING_CATEGORY_CODES, "s8"]).optional().describe("cc Capital Contracts, c Contracts, p Payroll, o Others, ta Trust & Agency, s8 Section 8 (nycha only); omit for all"),
  keyword: z.string().optional().describe("nycedc and nycha only: words in the expense category (nycedc: also the contract's purpose and budget name; nycha: also the funding source, responsibility center, program or project)"),
};
/** With a copy there is no default to fill in: an answer must know whether the caller asked for a category. */
const categorySchema = <K extends string>(names: readonly [K, ...K[]], text: string, copy: unknown) =>
  (copy ? z.enum(names).optional().describe(`${text}. A contract asked for by its number is found without it`) : z.enum(names).optional().default("expense" as never).describe(text)) as z.ZodOptional<z.ZodEnum<[K, ...K[]]>>;
/** For a tool that takes `shape` only where there is a copy: typed as always there, and optional. */
const ifCopy = <S extends z.ZodRawShape>(local: unknown, shape: S): S => (local ? shape : {}) as S;

/** The filters search_spending and sum_spending share. */
const spendingFilters = {
  fiscal_year: fiscalYearSchema,
  agency_code: agencyCodeSchema,
  payee_name: z
    .string()
    .optional()
    .describe("Payee (vendor) name. The way to find a vendor's contracts: read contract_id from the checks."),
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
const copyFilters = {
  ...spendingFilters,
  amount_max: z.number().optional().describe("Maximum check amount (nycha: the invoice line's share). Without amount_min, the range starts at 0: negative checks (corrections) are left out"),
};
type SpendingFilters = { [K in keyof typeof spendingFilters]?: z.infer<(typeof spendingFilters)[K]> };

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

// ─── Strict input schemas (issue #19) ────────────────────────────────────────

/**
 * Guidance for the undeclared parameter name a caller is most likely to guess.
 *
 * `vendor` is not a parameter, so zod used to strip it and the vendor_name guard
 * below never fired — search_contracts(vendor="…") returned 5,755,099 unrelated
 * rows (issue #19). A one-word typo defeated a deliberate guard.
 */
const VENDOR_ALIAS_HINT =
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

function sendsFiscalYear(criteria: Criteria[]): boolean {
  return criteria.some((c) => c.name === "fiscal_year");
}

/** A NYCHA contracts search with no filter, or fiscal_year alone, matches over a million rows
 * (1,754,779 for FY2025; 6,799,087 with no filter) and Checkbook NYC returns none of them, a
 * silent empty (test bench, 2026-12-23; seen again live the same day with one response column,
 * so no column is the cause). Refused before any request. */
export function nychaTooBroad(criteria: Criteria[]): boolean {
  return criteria.every((c) => c.name === "fiscal_year");
}
const NYCHA_TOO_BROAD_RULE =
  "fiscal_year alone (or no filter) is refused: Checkbook NYC sends no rows for it.";
export const NYCHA_TOO_BROAD_MESSAGE =
  "search_nycha_contracts needs at least one filter besides fiscal_year. With no filter, or fiscal_year alone, " +
  "Checkbook NYC matches over a million NYCHA records and returns none of them, so nothing was sent. " +
  "Add contract_id, pin, vendor_code, vendor_name, or another filter (and fiscal_year if the year matters). " +
  "A broad filter can still hit Checkbook NYC's database time limit.";

/** With fiscal_year, a registered contract's amount and version are the ones in that fiscal year,
 * which can be an older version, while spent-to-date is not limited to that year (test bench,
 * 2026-12-23: version 1 at $1.2M beside $2.9M spent; get_contract showed version 3 at $2.9M). */
const FISCAL_YEAR_AMOUNTS_NOTE =
  "With fiscal_year, each contract's amount and version are the ones in that fiscal year, which can be an older version. " +
  "Spent to date is not limited to that year, so it can be more than the amount shown. For the latest amount, use get_contract.";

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

// ─── smart_search hard-gate (issue #25) ──────────────────────────────────────
// /smart_search is NOT a supported Checkbook NYC API endpoint. It is a
// WAF-fronted (Incapsula), JavaScript-rendered web page — confirmed with the NYC
// Comptroller's office as not-a-supported-endpoint — so the server does NOT call
// it by default. The tool stays registered (so a calling model still discovers it
// and its guidance, and tools/list is unchanged — no breaking surface change),
// but by default the handler fails fast WITHOUT any network call. An operator can
// opt in with CHECKBOOK_ENABLE_SMART_SEARCH=1 (mirrors the standards §7 operator-authorized gate
// above). Gating rather than removing keeps this a minor, not a major, change.

/** True when the operator has opted into the unsupported smart_search endpoint (issue #25). */
export function smartSearchEnabled(): boolean {
  const v = process.env.CHECKBOOK_ENABLE_SMART_SEARCH;
  return v === "1" || v === "true";
}

export const SMART_SEARCH_DISABLED_MESSAGE =
  "smart_search is disabled by default. The checkbooknyc.com /smart_search endpoint " +
  "is NOT a supported Checkbook NYC API endpoint (confirmed with the NYC Comptroller's " +
  "office) — it is a WAF-fronted, JavaScript-rendered web page, not a documented API — so " +
  "this server does not call it by default. Use the structured tools instead: " +
  "search_spending(payee_name=…) to find checks paid to a named vendor, search_contracts " +
  "(by vendor_code / agency_code) for contracts, or the budget/payroll/revenue tools. To opt " +
  "in anyway (it will almost always report unavailable behind the WAF), set the environment " +
  "variable CHECKBOOK_ENABLE_SMART_SEARCH=1.";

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

// ─── The tools, and the one handler that answers them (#76) ──────────────────

/** One tool: what tools/list says about it, and how it answers. `inputSchema` is the only
 * description of its arguments: tools/list gives it as JSON Schema, and the handler parses with it. */
interface Tool {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.AnyZodObject;
  annotations: ToolAnnotations;
  answer: (input: unknown, signal: AbortSignal) => CallToolResult | Promise<CallToolResult>;
}

/** A Tool whose `answer` takes the arguments as its own schema parses them. */
function defineTool<S extends z.AnyZodObject>(
  name: string,
  about: Pick<Tool, "description" | "annotations"> & { inputSchema: S },
  answer: (input: z.infer<S>, extra: { signal: AbortSignal }) => Promise<CallToolResult>
): Tool {
  return { name, ...about, answer: (input, signal) => answer(input as z.infer<S>, { signal }) };
}

/** The arguments, checked and with defaults filled in, or an error naming each bad one, in the words
 * of the SDK that is installed. A call may leave `arguments` out: that is the same as `{}`. McpServer
 * took it that way in newer SDKs, the ones npx installs, and refused it in 1.29.0. */
async function parseArgs(tool: Tool, args: unknown): Promise<unknown> {
  const parsed = await tool.inputSchema.safeParseAsync(args ?? {});
  if (parsed.success) return parsed.data;
  throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${tool.name}: ${getParseErrorMessage(parsed.error)}`);
}

/**
 * Give the server its tools: this server's Checkbook tools, then whats_changed, about_betanyc and
 * about_data, the three tools BetaNYC adds to each of its MCP servers (src/betanyc.ts).
 * about_data is told whether smart_search is on, so it does not describe an off tool's
 * source as "fetched when you ask".
 *
 * Every call to every tool goes through the one CallToolRequestSchema handler below, as on
 * BetaNYC's other servers, so a change for all tools has one place to go. The words of its errors
 * are the ones the SDK's McpServer used before (test/wire.test.mjs compares them byte for byte).
 */
export function registerTools(server: Server, local: LocalSpending | undefined = localCopiesFromEnv()): void {
  const names = new Set(local?.store.names);
  const copies = [[SPENDING_COPY_SOURCE, "spending"], ...OTHER_COPIES.map((t) => [t.source, t.spec.name])].filter(([, name]) => names.has(name));
  const shared = betanycTools({
    smartSearch: smartSearchEnabled(),
    ...(local ? { copyDates: Object.fromEntries(copies.map(([id, name]) => [id, () => local.store.peek(name)?.dataDate ?? null])) } : {}),
  });
  const tools: Tool[] = [
    ...checkbookTools(local),
    ...shared.tools.map(({ name, title, description, annotations }) => ({
      name,
      title,
      description,
      annotations,
      inputSchema: BETANYC_INPUT_SCHEMAS[name as keyof typeof BETANYC_INPUT_SCHEMAS],
      answer: (input: unknown) => shared.call(name, input) as CallToolResult,
    })),
  ];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const list = tools.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema: toJsonSchemaCompat(inputSchema, { strictUnions: true, pipeStrategy: "input" }) as { type: "object" },
    annotations,
    execution: { taskSupport: "forbidden" as const },
  }));

  server.registerCapabilities({ tools: { listChanged: true } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: list }));
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const { name, arguments: args } = request.params;
    try {
      const tool = byName.get(name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
      const result = await tool.answer(await parseArgs(tool, args), signal);
      // Two turns of the promise queue, as many as McpServer took here. They let a
      // refusal of a call sent just before this one go out first. That order decides which answer
      // carries BetaNYC's news, which goes out once (withNotices in betanyc-tools.ts).
      await null;
      await null;
      return result;
    } catch (err) {
      // An answer that says it is an error, never a protocol error, so the model can read it.
      return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  });

  // Check the files now, so the first question does not wait for it. Problems go to stderr, and
  // the questions then go to the live API.
  for (const name of names) local?.store.table(name).catch(() => undefined);
}

/** Every local copy this server knows, from the folder CHECKBOOK_LOCAL_DATA_DIR names. */
export const localCopiesFromEnv = (env: NodeJS.ProcessEnv = process.env) => localSpendingFromEnv(env, OTHER_COPIES.map((t) => t.spec));

// Every Checkbook tool only reads, and calls the live Checkbook NYC API, so each one is
// readOnlyHint: true, openWorldHint: true (#50). smart_search too: when it is turned on, it
// calls the checkbooknyc.com website. test/annotations.test.mjs fails on a tool without them.
function checkbookTools(local: LocalSpending | undefined): Tool[] {
  // `live` is a parameter only where there is a copy to choose against; elsewhere every answer is live.
  const liveShape = ifCopy(local, { live: liveSchema });
  // A store made for spending alone has no contracts copy.
  const contracts = local?.store.names.includes(CITY_CONTRACTS.spec.name) ? local : undefined;
  const others = local?.store.names.includes(NYCHA_SPENDING.spec.name) ? local : undefined;
  const budgets = local?.store.names.includes(CITY_BUDGET.spec.name) ? local : undefined;
  return [
    defineTool(
      "smart_search",
      {
        annotations: readOnlyAnnotations(true, "Smart search (off by default)"),
        description:
          "DISABLED BY DEFAULT (opt in with CHECKBOOK_ENABLE_SMART_SEARCH=1). The " +
          "checkbooknyc.com /smart_search endpoint is not a supported Checkbook NYC API " +
          "endpoint — it is a WAF-fronted, JavaScript-rendered web page — so this server " +
          "does not call it by default. Prefer the structured tools: search_spending" +
          "(payee_name=…) to find checks paid to a named vendor, search_contracts for " +
          "contract filters. When disabled (or when opted-in but WAF-blocked) this returns " +
          "structured fallback guidance rather than data.",
        inputSchema: strictSchema({
          query: z
            .string()
            .describe("Search term — product name, vendor name, keyword, or phrase"),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe("Max results to return (default 25, max 100)"),
        }),
      },
      async ({ query, limit }) =>
        guard(async () => {
          // Hard-gate (issue #25): do not touch the unsupported endpoint unless the
          // operator has explicitly opted in. Fail fast BEFORE any network call.
          if (!smartSearchEnabled()) {
            throw new GuidanceError(SMART_SEARCH_DISABLED_MESSAGE);
          }
          const result = await smartSearch(query, limit ?? 25);
          if (!result.available) {
            throw new GuidanceError(`Smart search is not available: ${result.reason?.replace(/\.$/, "")}. ${result.fallback ?? ""}`.trim());
          }
          return textResult("smart_search", {
            query,
            total_results: result.total,
            returned: result.results.length,
            showing: showing(result.total, 1, limit ?? 25, result.results.length),
            results: result.results,
          });
        })
    ),

    defineTool(
      "search_contracts",
      {
        annotations: readOnlyAnnotations(true, "Search contracts"),
        description:
          "Search NYC registered and pending contracts with structured filters. " +
          "Filter by agency, vendor_code, contract ID, date range, amount range, industry, MWBE category, and more. " +
          (contracts ? CONTRACTS_COPY_TIP : "No vendor-name filter (vendor_code only). " + VENDOR_NAME_TIP + " ") +
          "KNOWN API LIMITATION: registered revenue contracts (category 'revenue') with fiscal_year return no rows " +
          "from Checkbook NYC (a match count, no records), so the tool refuses that combination without sending a request; omit fiscal_year and filter by dates instead.",
        inputSchema: strictSchema({
          status: z
            .enum(["registered", "pending"])
            .optional()
            .default("registered")
            .describe("Contract status (default: registered)"),
          category: categorySchema(["expense", "revenue", "all"], "Contract category (default: expense). " + CONTRACT_FIELDS, contracts),
          fiscal_year: fiscalYearSchema,
          agency_code: z
            .string()
            .optional()
            .describe(AGENCY_CODE),
          vendor_name: z
            .string()
            .optional()
            .describe(
              contracts ? `Vendor name, or part of it. ${RESELLER_TIP}` : "NOT SUPPORTED: no vendor-name filter. Use vendor_code. " + VENDOR_NAME_TIP
            ),
          vendor_code: z.string().optional().describe(contracts ? "Vendor identification code. Asks the live API: the copy has no vendor codes" : "Vendor identification code (the only vendor filter for contracts)"),
          contract_id: z
            .string()
            .optional()
            .describe("Contract number, e.g. 'CT185820201424467'"),
          amount_min: z.number().optional().describe("Minimum current contract amount"),
          amount_max: z.number().optional().describe("Maximum current contract amount"),
          start_date_from: z
            .string()
            .optional()
            .describe("Contract start date range begin (YYYY-MM-DD)"),
          start_date_to: z
            .string()
            .optional()
            .describe("Contract start date range end (YYYY-MM-DD)"),
          end_date_from: z
            .string()
            .optional()
            .describe("Contract end date range begin (YYYY-MM-DD)"),
          end_date_to: z
            .string()
            .optional()
            .describe("Contract end date range end (YYYY-MM-DD)"),
          award_method: z.string().optional().describe("Award method code"),
          mwbe_category: z.string().optional().describe("M/WBE category code"),
          industry: z.string().optional().describe("Industry code"),
          contract_type: z.string().optional().describe("Contract type code"),
          purpose: z
            .string()
            .optional()
            .describe(
              "Contract purpose keyword (server-side 'contains' match). " +
                "Live-verified 2026-07-28. purpose='software' returned 168 of 19,139 registered/expense FY2025."
            ),
          pin: z
            .string()
            .optional()
            .describe(
              "Contract PIN / tracking number. Live-verified 2026-07-28. An exact PIN returned exactly 1 record."
            ),
          registration_date_from: z
            .string()
            .optional()
            .describe(
              "Registration date range begin (YYYY-MM-DD). Registered contracts only. " +
                "Live-verified 2026-07-28."
            ),
          registration_date_to: z
            .string()
            .optional()
            .describe(
              "Registration date range end (YYYY-MM-DD). Registered contracts only. " +
                "Live-verified 2026-07-28. A 6-month range returned 9,599 of 19,139."
            ),
          received_date_from: z
            .string()
            .optional()
            .describe(
              "Received date range begin (YYYY-MM-DD). Pending contracts only (registered " +
                "use registration_date). Live-verified 2026-07-28. An open-ended range returned the full pending set."
            ),
          received_date_to: z
            .string()
            .optional()
            .describe(
              "Received date range end (YYYY-MM-DD). Pending contracts only. Live-verified 2026-07-28."
            ),
          contract_includes_sub_vendors: z
            .number()
            .int()
            .min(0)
            .max(99)
            .optional()
            .describe(
              "Sub-vendor flag: 1 = contracts that include sub-vendors. Registered contracts " +
                "only. Live-verified 2026-07-28. 1 returned 3,246 of 19,139 registered/expense FY2025; 0 returned 0. " +
                "This is an INTEGER, not a status code — the API rejects a non-numeric value " +
                "with \"is not of data type integer\", and it does so as HTTP 200 with a " +
                "plain-text (non-XML) body, which parses as an empty response. Note the " +
                "response column of the same name reports 'N/A', so an observed column value " +
                "cannot be fed back in as a filter value."
            ),
          include_sub_vendors: z
            .boolean()
            .optional()
            .default(false)
            .describe(
              "Include sub-vendor / subcontractor detail columns (sub_vendor, " +
                "sub_vendor_mwbe_category, sub_contract_current_amount, etc.) in the response. " +
                "Applies to registered expense/all contracts only; ignored for status='pending' " +
                "and for category='revenue', whose domains list no sub-vendor columns."
            ),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...ifCopy(contracts, cityCopyShape),
        }, { vendor: contracts ? "'vendor' is not a parameter of search_contracts: use 'vendor_name'." : VENDOR_ALIAS_HINT }),
      },
      async (args, { signal }) =>
        guard(() => {
          const input = contracts ? { ...args, category: args.category ?? (args.records && args.records !== "contracts" ? "expense" : categoryOf(args.contract_id, args.status === "pending")) } : { ...args, category: args.category ?? "expense" };
          if (contracts) checkStatusFilters(input);
          return copyOrLive(
          contracts,
          input.status === "pending" ? CITY_PENDING : CITY_CONTRACTS,
          input,
          usedCopyOnly(input, ["vendor_name", "vendor_match", "records", "parent_contract_id", "group_by"]),
          signal,
          (store) => cityFromCopy(store, input, signal),
          async (note) => {
          if (input.vendor_name) {
            throw new GuidanceError(VENDOR_NAME_UNSUPPORTED_MESSAGE);
          }
          const criteria = contractsCriteria(input);
          if (isRegisteredRevenueFiscalYear(criteria)) {
            // Fail fast, no network call (#42 upstream limitation).
            throw new GuidanceError(REVENUE_FISCAL_YEAR_UNSUPPORTED_MESSAGE);
          }
          return runSearch(
            "search_contracts",
            "Contracts",
            contractsColumns(criteria, input.include_sub_vendors),
            criteria,
            input.page,
            input.page_size,
            { ...note, ...(input.status === "registered" && sendsFiscalYear(criteria) ? { note: FISCAL_YEAR_AMOUNTS_NOTE } : {}) },
            contracts && signal
          );
          }
        );
        })
    ),

    defineTool(
      "get_contract",
      {
        annotations: readOnlyAnnotations(true, "Get one contract"),
        description:
          "Look up a single NYC contract by its contract ID. Returns full contract details. " +
          "Use this after finding a contract ID via search_contracts or search_spending. " +
          CONTRACT_FIELDS,
        inputSchema: strictSchema({
          contract_id: z
            .string()
            .describe("Contract ID, e.g. 'CT185820201424467' or 'DO185820252009241'"),
          status: z
            .enum(["registered", "pending"])
            .optional()
            .default("registered")
            .describe("Contract status (default: registered)"),
          category: categorySchema(["expense", "revenue"], "Contract category (default: expense)", contracts),
          ...ifCopy(contracts, { live: liveSchema }),
        }),
      },
      async ({ contract_id, status, category: asked, live }, { signal }) =>
        guard(() => {
          const inferred = categoryOf(contract_id, false);
          const category = asked ?? inferred;
          return copyOrLive(
          contracts,
          status === "pending" ? CITY_PENDING : CITY_CONTRACTS,
          { live },
          [],
          signal,
          (store) => oneFromCopy(store, contract_id, status === "pending", asked, signal),
          async (note) => {
          const criteria: Criteria[] = [
            { name: "status", type: "value", value: status },
            { name: "category", type: "value", value: category },
            { name: "contract_id", type: "value", value: contract_id },
          ];
          const result = await callCheckbookApi({
            type_of_data: "Contracts",
            records_from: 1,
            max_records: GET_CONTRACT_MAX,
            criteria,
            // Per (status, category), as search_contracts does (#42). Sending the
            // expense list for category=revenue failed every revenue lookup.
            response_columns: contractsColumns(criteria),
          }, contracts && signal);
          // No `error` field: an upstream failure throws (issue #21) and is
          // surfaced by guard(), so `records` is only ever a genuine result set.
          // Up to GET_CONTRACT_MAX rows (one per version or line), with the count, so a
          // contract with more is never cut off silently (#54).
          return textResult("get_contract", {
            contract_id,
            ...note,
            total_records: result.total_records,
            showing:
              result.total_records > result.records.length
                ? `Showing the first ${result.records.length} of ${result.total_records} records for this contract. ` +
                  `For all of them, use search_contracts with contract_id="${contract_id}" and page/page_size.`
                : showing(result.total_records, 1, GET_CONTRACT_MAX, result.records.length),
            records: result.records,
          });
          }
        );
        })
    ),

    defineTool(
      "search_spending",
      {
        annotations: readOnlyAnnotations(true, "Search spending"),
        description:
          "Search NYC spending (check) records. Filter by agency, payee, contract, date range, amount, or expense category. " +
          "Either fiscal_year or issue_date_from is required." +
          (local ? ` ${COPY_TIP} For totals, use sum_spending.` : "") + (others ? " NYCEDC and NYCHA spending too, with entity; for those no year or date is needed." : ""),
        inputSchema: strictSchema({
          ...(local ? copyFilters : spendingFilters),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...liveShape,
          ...ifCopy(others, otherSpendingShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          if (others && input.entity && input.entity !== "city") return entitySpending(others, "search_spending", input, spendingCriteria(input), signal);
          checkCityOnly(input);
          if (!input.fiscal_year && !input.issue_date_from) {
            throw new GuidanceError("Either fiscal_year or issue_date_from is required. Give one, for example fiscal_year=\"2026\".");
          }
          return spendingPage(local, "search_spending", spendingCriteria(input), input, signal);
        })
    ),

    defineTool(
      "search_budget",
      {
        annotations: readOnlyAnnotations(true, "Search budget"),
        description: "Search NYC budget data by agency, department, fiscal year, or budget code." + (budgets ? BUDGET_COPY_TIP : ""),
        inputSchema: strictSchema({
          fiscal_year: fiscalYearSchema,
          agency_code: agencyCodeSchema,
          department_code: z.string().optional().describe(budgets ? "Department, by the name the records show (a code asks the live API)" : "Department code"),
          budget_code: z.string().optional().describe("Budget code"),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...ifCopy(budgets, budgetCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          // The Budget domain's year criterion is named "year", not "fiscal_year".
          const criteria = valueCriteria(input, {
            fiscal_year: "year",
            agency_code: "agency_code",
            department_code: "department_code",
            budget_code: "budget_code",
          });
          return budgetOrRevenue(budgets, "search_budget", [CITY_BUDGET, NYCHA_BUDGET], input, criteria, signal, (note) =>
            runSearch("search_budget", "Budget", DEFAULT_COLUMNS["Budget"], criteria, input.page, input.page_size, note, budgets && signal)
          );
        })
    ),

    defineTool(
      "search_payroll",
      {
        annotations: readOnlyAnnotations(true, "Search payroll"),
        description:
          "Search NYC payroll records by agency, job title, pay frequency, pay date, or amount range. " +
          "Requires fiscal_year or calendar_year. " +
          "NOTE: no employee names, and no search by name. Each row is one unnamed payment; several can share " +
          "an agency, title and pay date, so one is not the group's total.",
        inputSchema: strictSchema({
          fiscal_year: z
            .string()
            .optional()
            .describe("Fiscal year, e.g. '2026'. Either fiscal_year or calendar_year is required."),
          calendar_year: z
            .string()
            .optional()
            .describe("Calendar year, e.g. '2025'. Either fiscal_year or calendar_year is required."),
          agency_code: z
            .string()
            .optional()
            .describe(AGENCY_CODE),
          title: z.string().optional().describe("Job title (partial match)"),
          pay_frequency: z
            .string()
            .optional()
            .describe("Pay frequency, e.g. 'BI-WEEKLY', 'SUPPLEMENTAL'"),
          pay_date_from: z.string().optional().describe("Pay date range start (YYYY-MM-DD)"),
          pay_date_to: z.string().optional().describe("Pay date range end (YYYY-MM-DD)"),
          amount_min: z.number().optional().describe("Minimum payment amount"),
          amount_max: z.number().optional().describe("Maximum payment amount"),
          page: pageSchema,
          page_size: pageSizeSchema,
        }),
      },
      async (input) =>
        guard(() => {
          if (!input.fiscal_year && !input.calendar_year) {
            throw new GuidanceError("Either fiscal_year or calendar_year is required. Give one, for example fiscal_year=\"2026\".");
          }
          const criteria = valueCriteria(input, {
            fiscal_year: "fiscal_year",
            calendar_year: "calendar_year",
            agency_code: "agency_code",
            title: "title",
            pay_frequency: "pay_frequency",
          });
          const payDate = rangeCriterion("pay_date", input.pay_date_from, input.pay_date_to, "1990-01-01", "2099-12-31");
          if (payDate) criteria.push(payDate);
          const amount = rangeCriterion("amount", input.amount_min, input.amount_max, "0", "99999999");
          if (amount) criteria.push(amount);
          return runSearch("search_payroll", "Payroll", DEFAULT_COLUMNS["Payroll"], criteria, input.page, input.page_size);
        })
    ),

    defineTool(
      "search_revenue",
      {
        annotations: readOnlyAnnotations(true, "Search revenue"),
        description:
          "Search NYC revenue data by agency, revenue category/class/source, fund class, or fiscal year." + (budgets ? BUDGET_COPY_TIP : ""),
        inputSchema: strictSchema({
          fiscal_year: z.string().optional().describe("Fiscal year, e.g. '2026'"),
          budget_fiscal_year: z.string().optional().describe("Budget fiscal year, e.g. '2026'"),
          agency_code: agencyCodeSchema,
          revenue_category: z
            .string()
            .optional()
            .describe(budgets ? "Revenue category, by the name the records show, e.g. TAXES (a 2-character code asks the live API)" : "2-character revenue category code (not the category name)"),
          revenue_class: z.string().optional().describe(budgets ? "Revenue class, by the name the records show (a code asks the live API)" : "Revenue class code"),
          revenue_source: z.string().optional().describe(budgets ? "Revenue source, by the name the records show (a code asks the live API)" : "Revenue source code"),
          fund_class: z.string().optional().describe(budgets ? "Fund class, by the name the records show (a code asks the live API)" : "Fund class code"),
          funding_class: z.string().optional().describe(budgets ? "Funding class, by the name the records show (a code asks the live API)" : "Funding class code"),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...ifCopy(budgets, revenueCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const criteria = valueCriteria(input, {
            fiscal_year: "fiscal_year",
            budget_fiscal_year: "budget_fiscal_year",
            agency_code: "agency_code",
            revenue_category: "revenue_category",
            revenue_class: "revenue_class",
            revenue_source: "revenue_source",
            fund_class: "fund_class",
            funding_class: "funding_class",
          });
          return budgetOrRevenue(budgets, "search_revenue", [CITY_REVENUE, NYCHA_REVENUE], input, criteria, signal, (note) =>
            runSearch("search_revenue", "Revenue", DEFAULT_COLUMNS["Revenue"], criteria, input.page, input.page_size, note, budgets && signal)
          );
        })
    ),

    defineTool(
      "get_agency_spending",
      {
        annotations: readOnlyAnnotations(true, "Agency spending for a year"),
        description:
          "Get all spending for a specific NYC agency in a fiscal year. " +
          "A convenience wrapper around search_spending for agency-level financial overview." +
          (local ? ` ${COPY_TIP}` : ""),
        inputSchema: strictSchema({
          agency_code: z
            .string()
            .describe(AGENCY_CODE),
          fiscal_year: z.string().describe("Fiscal year, e.g. '2024'"),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...liveShape,
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const { agency_code, fiscal_year } = input;
          return spendingPage(
            local,
            "get_agency_spending",
            [
              { name: "agency_code", type: "value", value: agency_code },
              { name: "fiscal_year", type: "value", value: fiscal_year },
            ],
            input,
            signal,
            { agency_code, fiscal_year }
          );
        })
    ),

    // Only with a local copy: the live API lists checks but cannot add them up.
    ...(local ? [
      defineTool(
        "sum_spending",
        {
          annotations: readOnlyAnnotations(false, "Add up spending"),
          description:
            "Add up NYC checks: the total and the number of checks (for nycha, of invoice lines) for any mix of filters, and, with group_by, " +
            "the totals by year, month, agency, payee, contract or category. Sub-vendor records are left out, so no money is counted twice. " +
            "Use this for any 'how much' or 'who got the most' question. " + (others ? "NYCEDC and NYCHA too, with entity. " : "") + "From BetaNYC's copy of Checkbook NYC; each answer gives its date.",
          inputSchema: strictSchema({
            ...copyFilters,
            ...ifCopy(others, otherSpendingShape),
            group_by: z.enum((others ? SPENDING_GROUPS : Object.keys(SUM_GROUPS)) as [string, ...string[]]).optional().describe("Break the total down by this"),
            limit: z.number().int().min(1).max(SUM_LIMIT_MAX).optional().default(25).describe(`Groups to list (default: 25, max: ${SUM_LIMIT_MAX})`),
          }),
        },
        async (input, { signal }) => guard(() => {
          if (others && input.entity && input.entity !== "city") return entitySpending(others, "sum_spending", { ...input, page: 1, page_size: input.limit }, spendingCriteria(input), signal, true);
          checkCityOnly(input);
          return spendingSum(local, spendingCriteria(input), input.group_by as SumGroup | undefined, input.limit, signal);
        })
      ),
    ] : []),

    defineTool(
      "search_nycedc_contracts",
      {
        annotations: readOnlyAnnotations(true, "Search NYCEDC contracts"),
        description:
          "Search NYCEDC / Other Government Entities (OGE) contracts (Checkbook domain Contracts_OGE). " +
          "These are separate from citywide contracts and cover economic-development-corporation and " +
          "other-government-entity agreements. Registered expense contracts only. Filter by fiscal year, " +
          "vendor, entity contract number, OGE agency code, award method, expense category, budget name, " +
          "commodity line, amount, and date ranges." + (contracts ? ` ${ENTITY_COPY_TIP.trim()}` : ""),
        inputSchema: strictSchema({
          fiscal_year: fiscalYearSchema,
          vendor_name: z
            .string()
            .optional()
            .describe(contracts ? `Prime vendor name, or part of it. ${RESELLER_TIP}` : `Prime vendor name (first 3 characters matched). ${RESELLER_TIP}`),
          contract_id: z.string().optional().describe("Contract number"),
          entity_contract_number: z
            .string()
            .optional()
            .describe("OGE entity contract number"),
          other_government_entities_code: z
            .string()
            .optional()
            .describe("OGE agency code (identifies the other government entity)"),
          award_method: z.string().optional().describe("Award method code"),
          expense_category: z.string().optional().describe("Expense category code"),
          budget_name: z
            .string()
            .optional()
            .describe(contracts ? "Budget name, or part of it" : "Budget name (first 3 characters matched)"),
          commodity_line: z.string().optional().describe("Commodity line code (EDC contracts)"),
          pin: z.string().optional().describe("Contract PIN / tracking number"),
          amount_min: z.number().optional().describe("Minimum current contract amount"),
          amount_max: z.number().optional().describe("Maximum current contract amount"),
          start_date_from: z.string().optional().describe("Start date range begin (YYYY-MM-DD)"),
          start_date_to: z.string().optional().describe("Start date range end (YYYY-MM-DD)"),
          end_date_from: z.string().optional().describe("End date range begin (YYYY-MM-DD)"),
          end_date_to: z.string().optional().describe("End date range end (YYYY-MM-DD)"),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...ifCopy(contracts, nycedcCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const criteria = nycedcContractsCriteria(input);
          return copyOrLive(contracts, NYCEDC_CONTRACTS, input, usedCopyOnly(input, ["vendor_match", "group_by"]), signal, (store) => nycedcFromCopy(store, input, criteria, signal), (note) =>
            runSearch("search_nycedc_contracts", "Contracts_OGE", nycedcContractsColumns(criteria), criteria, input.page, input.page_size, {
              ...note,
              ...(contracts && (input.vendor_name || input.budget_name) ? { name_note: "The live API matches only the first 3 characters of vendor_name and budget_name, so some of these may be others." } : {}),
            }, contracts && signal)
          );
        })
    ),

    defineTool(
      "search_nycha_contracts",
      {
        annotations: readOnlyAnnotations(true, "Search NYCHA contracts"),
        description:
          "Search NYCHA (New York City Housing Authority) contracts (Checkbook domain Contracts_NYCHA). " +
          "These are separate from citywide contracts and are reported at release / line-item granularity " +
          "(purchase-order releases, funding source, program/project). Filter by fiscal year, vendor, " +
          "purchase-order type, responsibility center, contract type, industry, amount, and date ranges " +
          "(including approved date). " +
          (contracts
            ? ENTITY_COPY_TIP
            : "Results carry a year field only when you filter by fiscal_year; " +
              "without fiscal_year they carry no year or fiscal-year field. " + NYCHA_TOO_BROAD_RULE + " ") +
          "start_date, end_date, and approved_date are per record.",
        inputSchema: strictSchema({
          fiscal_year: fiscalYearSchema,
          vendor_name: z.string().optional().describe(`Vendor name (contains match). ${RESELLER_TIP}`),
          vendor_code: z.string().optional().describe("Vendor number / code"),
          contract_id: z.string().optional().describe("Contract ID"),
          purchase_order_type: z.string().optional().describe(contracts ? "Purchase order type, by the name the records show" : "Purchase order type code"),
          responsibility_center: z.string().optional().describe(contracts ? "Responsibility center, by the name the records show (lines only)" : "Responsibility center code"),
          contract_type: z.string().optional().describe(contracts ? "Contract type, by the name the records show" : "Contract type code"),
          award_method: z.string().optional().describe(contracts ? "Award method, by the name the records show" : "Award method code"),
          industry: z.string().optional().describe(contracts ? "Industry type, by the name the records show" : "Industry type code"),
          other_government_entities_code: z
            .string()
            .optional()
            .describe("NYCHA agency code"),
          purpose: z.string().optional().describe("Contract purpose (contains match)"),
          pin: z.string().optional().describe("PO header ID / PIN"),
          amount_min: z.number().optional().describe("Minimum contract amount"),
          amount_max: z.number().optional().describe("Maximum contract amount"),
          start_date_from: z.string().optional().describe("Start date range begin (YYYY-MM-DD)"),
          start_date_to: z.string().optional().describe("Start date range end (YYYY-MM-DD)"),
          end_date_from: z.string().optional().describe("End date range begin (YYYY-MM-DD)"),
          end_date_to: z.string().optional().describe("End date range end (YYYY-MM-DD)"),
          approved_date_from: z
            .string()
            .optional()
            .describe("Release approved date range begin (YYYY-MM-DD)"),
          approved_date_to: z
            .string()
            .optional()
            .describe("Release approved date range end (YYYY-MM-DD)"),
          page: pageSchema,
          page_size: pageSizeSchema,
          ...ifCopy(contracts, nychaCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const criteria = nychaContractsCriteria(input);
          return copyOrLive(contracts, NYCHA_CONTRACTS, input, usedCopyOnly(input, ["vendor_match", "records", "group_by"]), signal, (store) => nychaFromCopy(store, input, criteria, signal), async (note) => {
            if (nychaTooBroad(criteria)) throw new GuidanceError(NYCHA_TOO_BROAD_MESSAGE);
            return runSearch("search_nycha_contracts", "Contracts_NYCHA", nychaContractsColumns(criteria), criteria, input.page, input.page_size, note, contracts && signal);
          });
        })
    ),
  ];
}
