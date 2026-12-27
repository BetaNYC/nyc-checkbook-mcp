/**
 * What every answer says: the disclaimer, its source, a link and its date, and the words of an error.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CheckbookApiError, MAX_RECORDS_PER_CALL } from "./checkbook.js";
import { COPY_SOURCES, SPENDING_COPY_SOURCE } from "./betanyc.js";
import { BadFilterError, LocalStoreError } from "./local-spending.js";
import type { LocalTable } from "./local-store.js";
import type { CopyTable } from "./local-tables.js";
import { errorSummary, officialKind, parseDataSources, provenance, toolError } from "./betanyc-tools.js";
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
export function answerProvenance(tool: string, now: Date = new Date(), copy?: AnswerCopy, also?: string) {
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
    changedByBetanyc = { kind, detail: also ? `${detail.replace("rows not dropped or reordered", "rows not reordered")}; ${also}` : detail };
  }
  return provenance(
    { sourceName: s.source_name, publisher: s.publisher.name, sourceUrl: s.source_url, kind: copy ? "snapshot" : "live", asOf: copy?.dataDate, changedByBetanyc },
    now
  );
}

/** A data answer: the JSON (with its `source` object), then the source line and the disclaimer.
 * `copy` is the local copy, for an answer that came from it. `also`: what else BetaNYC changed in this one. */
export function textResult(tool: string, json: Record<string, unknown>, copy?: AnswerCopy, also?: string): CallToolResult {
  const p = answerProvenance(tool, new Date(), copy, also);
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

export async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return failure(err);
  }
}
