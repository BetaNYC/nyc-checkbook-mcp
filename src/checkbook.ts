/**
 * Checkbook NYC API client
 *
 * Wraps the XML-based POST API at https://www.checkbooknyc.com/api
 * and the smart search web endpoint at /smart_search/citywide
 *
 * Docs: https://www.checkbooknyc.com/data-feeds/api
 */

import { XMLParser } from "fast-xml-parser";
import { errorSummary } from "./betanyc-tools.js";
import { VERSION } from "./version.js";

const API_ENDPOINT = "https://www.checkbooknyc.com/api";
const SMART_SEARCH_ENDPOINT = "https://www.checkbooknyc.com/smart_search/citywide";

// parseTagValue must stay false: numeric-looking codes ("040" agency codes,
// long contract/document IDs) would otherwise be coerced to numbers, dropping
// leading zeros and losing precision. All values are returned as strings.
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  trimValues: true,
});

// ─── Types ───────────────────────────────────────────────────────────────────

// The API's own ceiling. Note the practical limit for an MCP response is the
// caller's context window, not this number, which is why the default stays 50.
export const MAX_RECORDS_PER_CALL = 20_000;

export type DataDomain =
  | "Contracts"
  | "Contracts_OGE"
  | "Contracts_NYCHA"
  | "Spending"
  | "Budget"
  | "Payroll"
  | "Revenue";

type CriteriaType = "value" | "range";

export interface Criteria {
  name: string;
  type: CriteriaType;
  value?: string;
  start?: string;
  end?: string;
}

interface ApiRequest {
  type_of_data: DataDomain;
  records_from?: number;
  max_records?: number;
  criteria?: Criteria[];
  response_columns?: string[];
}

interface ApiResponse {
  success: boolean;
  total_records: number;
  records: Record<string, unknown>[];
  error?: string;
  /** True when the body is not the API's XML <response> at all (issue #39). */
  notApiXml?: boolean;
}

/**
 * A SUCCESSFUL Checkbook API call. Deliberately carries no `total_records` or
 * `records` on any failure path — failures throw `CheckbookApiError` instead
 * (issue #21). This is the type-level guarantee that an upstream error can never
 * be reported as `total_records: 0` ("unreachable" misread as "no records exist").
 */
export interface ApiSuccess {
  total_records: number;
  records: Record<string, unknown>[];
}

/**
 * Raised for ANY Checkbook API failure — network/timeout, a non-2xx HTTP status
 * (incl. a 403 block or an unfollowed 3xx redirect), or an API-level failure
 * status in the XML. Thrown rather than returned so the count-bearing success
 * shape is never populated on an error (issue #21). The MCP tool layer's `guard()`
 * wrapper turns it into an `isError` result, so a model sees a surfaced error,
 * not an empty result set.
 */
export class CheckbookApiError extends Error {
  readonly status?: number;
  readonly kind: "network" | "timeout" | "redirect" | "refused" | "locked" | "http" | "api" | "silent-empty" | ReplyKind;
  /** The API's own words, passed on to the caller cut to 500 characters (toolError, #57). */
  readonly upstream?: string;
  constructor(message: string, opts: { status?: number; kind: CheckbookApiError["kind"]; upstream?: string }) {
    super(message);
    this.name = "CheckbookApiError";
    this.status = opts.status;
    this.kind = opts.kind;
    this.upstream = opts.upstream;
  }
}

// ─── XML helpers ─────────────────────────────────────────────────────────────

/** Encode special XML characters in string values */
function encodeXmlValue(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildRequestXml(req: ApiRequest): string {
  const criteriaXml = (req.criteria ?? [])
    .map((c) => {
      if (c.type === "range") {
        return `<criteria><name>${c.name}</name><type>range</type><start>${encodeXmlValue(c.start ?? "")}</start><end>${encodeXmlValue(c.end ?? "")}</end></criteria>`;
      }
      return `<criteria><name>${c.name}</name><type>value</type><value>${encodeXmlValue(c.value ?? "")}</value></criteria>`;
    })
    .join("");

  const columnsXml = (req.response_columns ?? [])
    .map((col) => `<column>${col}</column>`)
    .join("");

  return `<request><type_of_data>${req.type_of_data}</type_of_data><records_from>${req.records_from ?? 1}</records_from><max_records>${req.max_records ?? 1000}</max_records>${criteriaXml ? `<search_criteria>${criteriaXml}</search_criteria>` : ""}${columnsXml ? `<response_columns>${columnsXml}</response_columns>` : ""}</request>`;
}

export function parseResponse(xmlText: string): ApiResponse {
  try {
    const parsed = xmlParser.parse(xmlText);
    const response = parsed?.response;

    if (!response) {
      return { success: false, total_records: 0, records: [], error: "Empty response", notApiXml: true };
    }

    const status = response?.status?.result;
    if (status !== "success") {
      const messages = response?.status?.messages?.message;
      const errMsg = Array.isArray(messages)
        ? messages.map((m: Record<string, unknown>) => m.description).join("; ")
        : messages?.description ?? "Unknown error";
      return { success: false, total_records: 0, records: [], error: errMsg };
    }

    const resultRecords = response?.result_records;
    if (!resultRecords) {
      return { success: true, total_records: 0, records: [] };
    }

    const totalRecords = parseInt(String(resultRecords?.record_count ?? "0"), 10);

    // Extract the transaction array — key name varies by domain
    const transactionKey = Object.keys(resultRecords).find((k) => k !== "record_count");
    if (!transactionKey) {
      return { success: true, total_records: totalRecords, records: [] };
    }

    const transactions = resultRecords[transactionKey];
    const transactionArray: Record<string, unknown>[] = [];

    if (transactions && typeof transactions === "object") {
      const inner = (transactions as Record<string, unknown>)["transaction"];
      if (Array.isArray(inner)) {
        transactionArray.push(...inner);
      } else if (inner && typeof inner === "object") {
        transactionArray.push(inner as Record<string, unknown>);
      }
    }

    return { success: true, total_records: totalRecords, records: transactionArray };
  } catch (err) {
    return {
      success: false,
      total_records: 0,
      records: [],
      error: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      notApiXml: true,
    };
  }
}

// ─── Core API call ────────────────────────────────────────────────────────────

// Version derived from package.json in one place (issue #22) so the UA can never
// again drift from the server version / published package. This UA is how the
// Comptroller's office identifies our traffic, so it must be truthful.
const USER_AGENT = `betanyc-checkbook-mcp/${VERSION} (github.com/BetaNYC/nyc-checkbook-mcp)`;
// 60 s, longer than the usual 15-30 s, on purpose (#51). A timed-out request is retried,
// and a retry re-sends a query the server may still be running, against an edge that
// blocks clients for bursts (1 req/sec; see pace()). One page can be up to 20,000 records of
// XML, and Checkbook's own database cancels slow queries itself (SQLSTATE 57014, #39), so a
// short client timeout would mostly turn slow answers into extra requests.
//
// Retry policy (#51). We follow the Comptroller's office's stated limits: 1 request per
// second per IP address for POST /api, at most 20,000 records per call, and a block (not a
// throttle) for going over. So:
//
//   Reply                       Retried?
//   2xx                         no, it is the answer
//   3xx                         no, never followed, returned as an error (#23)
//   403, 429                    NEVER, not even once, not even with Retry-After (#51)
//   the bot-check page (2xx/3xx) NEVER, and it locks like a 403 or 429 (#51, BOT_CHECK_LOCKS)
//   other 4xx                   no, it is an answer (#24)
//   5xx                         yes, up to 2 retries, backoff or Retry-After
//   network error               yes, up to 2 retries, backoff
//   timeout                     no (see below)
//
// Every attempt, first or retry, waits its turn in pace(): one request at a time, process-wide,
// each starting at least 1.1 s after the previous one finished (and after it started). No
// attempt starts more than 50 s (deadlineMs, CALL_BUDGET_MS) after the call began, time spent
// waiting in the pacer's queue included, and each attempt's timeout is cut to what is left of
// those 50 s. So a whole call ends within 50 s, before an AI app's own deadline (often 60 s), and
// the caller gets this server's plain "not 'no records'" error instead of a transport error
// (test bench, 2026-12-23: payroll calls ran to about two minutes, 60 s + retry + 60 s, and the
// client gave up first). A timed-out request is therefore not retried. Checkbook NYC's own
// database cancels a slow query at about 30 s (SQLSTATE 57014), so a good answer rarely needs more.
//
// After any 403 or 429 the whole process locks (lockUpstream): no request of any kind is sent
// again, queued ones included, until the process is restarted. No timer, no automatic unlock.
// A 2xx or 3xx reply that this file recognizes as the bot-challenge page (isBotCheckPage) locks
// it the same way (BOT_CHECK_LOCKS, decided 2026-11-18, to be confirmed by the owner).
const REQUEST_TIMEOUT_MS = 60_000;
/** The most one tool call waits for Checkbook NYC, retries and queue time included (bench 2026-12-23). */
const CALL_BUDGET_MS = 50_000;

// ─── Rate pacing ─────────────────────────────────────────────────────────────

// The Comptroller's office rate-limits this API to 1 request per second, per IP address,
// for POST requests to /api (confirmed by their team on 2026-07-28 and in writing on
// 2026-07-31; documented nowhere on checkbooknyc.com).
// Exceeding it does not throttle: their Imperva edge places the client into a
// blocked state that persists past the burst and returns 403 to every client on
// that IP, a browser included.
//
// This is distinct from the retry backoff below. Backoff spaces *retries of one
// call*; the pacer spaces *all calls*, including unrelated ones issued back to
// back by different tools. Both are needed.
const MIN_REQUEST_INTERVAL_MS = 1_100; // 100ms of headroom for clock skew

/** The pacer's clock. Monotonic (performance.now), so a wall-clock change cannot shorten a gap. */
export interface PacerClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const REAL_CLOCK: PacerClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

let clock: PacerClock = REAL_CLOCK;
/** The queue: each request waits for the one before it to finish. Never rejects. */
let paceTail: Promise<void> = Promise.resolve();
let lastStartedAt = -Infinity;
let lastFinishedAt = -Infinity;

/** Hand back the pacer's turn. Call it once the reply has arrived (and been checked for a block) or the attempt failed. */
export type ReleaseTurn = () => void;

/**
 * Wait for this request's turn and return the function that ends it. Every outbound
 * request goes through here, retries included, so no code path can burst:
 *
 * - one request at a time, process-wide (the next waits for the previous to be released);
 * - each starts at least MIN_REQUEST_INTERVAL_MS after the previous one FINISHED (the reply
 *   arrived: its headers, or for a 2xx or 3xx the whole reply, read for the bot-check page;
 *   or the attempt failed or timed out), and after it started. Measuring from the start alone
 *   let two requests reach the server less than a second apart when the first had to open a
 *   connection;
 * - once the process is locked (a 403, a 429 or the bot-check page), every waiting and later
 *   turn rejects with the locked error instead, and nothing is sent;
 * - a request canceled while it waits rejects and leaves the queue: it adds no wait for the next.
 *
 * The caller MUST call the returned function exactly once (fetchWithRetry does, in finally).
 *
 * KNOWN LIMITATION (issue #28): per-process only. The limit is per IP address
 * (the Comptroller's office, 2026-07-31), so two copies of this server on one
 * network can still exceed it together, and no in-process fix addresses that.
 */
export function pace(canceled?: AbortSignal): Promise<ReleaseTurn> {
  const previous = paceTail;
  let endTurn!: () => void;
  const turnEnded = new Promise<void>((resolve) => (endTurn = resolve));
  paceTail = previous.then(() => turnEnded);

  return previous.then(async () => {
    try {
      for (;;) {
        if (lock) throw lockedError();
        canceled?.throwIfAborted();
        const wait = Math.max(lastStartedAt, lastFinishedAt) + MIN_REQUEST_INTERVAL_MS - clock.now();
        if (wait <= 0) break;
        // Loop rather than trust one timer: a timer can fire a millisecond early.
        await clock.sleep(wait);
      }
    } catch (err) {
      endTurn(); // nothing was sent, so the next request's spacing is unchanged
      throw err;
    }
    lastStartedAt = clock.now();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      lastFinishedAt = clock.now();
      endTurn();
    };
  });
}

// ─── The lock after a 403 or 429 (#51) ───────────────────────────────────────

interface UpstreamLock {
  status: number;
  at: Date;
  incidentId?: string;
  /** The block was the bot-challenge page (a 2xx or 3xx), not a 403 or 429. */
  botCheck: boolean;
}

let lock: UpstreamLock | undefined;

/** True once Checkbook NYC has answered 403 or 429 in this process. Stays true until restart. */
export function upstreamLocked(): boolean {
  return lock !== undefined;
}

/** Lock the process. The first block is kept: its time, status and incident ID. */
function lockUpstream(status: number, incident?: string, botCheck = false): void {
  if (!lock) lock = { status, at: new Date(), botCheck };
  if (incident && !lock.incidentId) lock.incidentId = incident;
}

/** The answer to every upstream call once the process is locked. Nothing was sent. */
export function lockedMessage(): string {
  const l = lock;
  if (!l) return "";
  const what = l.botCheck
    ? "answered requests from this network with its bot-check page"
    : `${l.status === 429 ? "rate-limited" : "refused"} requests from this network`;
  return (
    `Checkbook NYC ${what} at ${l.at.toISOString()} (HTTP ${l.status}). This server has stopped sending requests to Checkbook NYC, ` +
    `and sent nothing for this call. Asking again will not help and could make the block last longer. ` +
    `Report it to whoever runs this server` +
    (l.incidentId ? `, with the Incapsula incident ID ${l.incidentId}` : "") +
    `. The server must be restarted, after a person has checked, before it will send anything again.`
  );
}

function lockedError(): CheckbookApiError {
  return new CheckbookApiError(lockedMessage(), { status: lock?.status, kind: "locked" });
}

/**
 * TESTS ONLY. Reset the pacer and the lock, and optionally swap the pacer's clock. Refuses to
 * run outside the Node test runner (NODE_TEST_CONTEXT), so the server cannot unlock itself.
 */
export function resetUpstreamForTests(testClock?: PacerClock): void {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error("resetUpstreamForTests is for the test runner only");
  lock = undefined;
  clock = testClock ?? REAL_CLOCK;
  paceTail = Promise.resolve();
  lastStartedAt = -Infinity;
  lastFinishedAt = -Infinity;
}

/**
 * Retry policy for {@link fetchWithRetry}. Deliberately conservative: the point
 * of issues #23/#24 is to REDUCE load on a government edge that is actively
 * blocking us, so we cap attempts tightly and always space them out.
 */
export interface RetryPolicy {
  /** Total attempts including the first (so 3 = initial + 2 retries). */
  maxAttempts: number;
  /** Base backoff before jitter, doubled each attempt. */
  baseDelayMs: number;
  /** Ceiling on a single backoff delay (before honoring Retry-After). */
  maxDelayMs: number;
  /** The whole call's budget: no attempt starts past it, and each attempt's timeout is cut to
   * what is left of it. */
  deadlineMs: number;
  /** Per-request timeout (AbortSignal), before the cut to the call's budget. */
  timeoutMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  deadlineMs: CALL_BUDGET_MS,
  timeoutMs: REQUEST_TIMEOUT_MS,
};

/** Injection seam for tests ONLY — production uses the real fetch/clock/timers. */
export interface RetryDeps {
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  nowImpl: () => number;
  randomImpl: () => number;
  /** The attempt's AbortSignal, for a timeout of `ms`. */
  makeSignal: (ms: number) => AbortSignal | undefined;
  /** Rate pacer. Injected as a no-op in unit tests so they need no real sleeps. Resolves to
   * the function that ends the turn (or to nothing, for a no-op). */
  paceImpl: (canceled?: AbortSignal) => Promise<ReleaseTurn | void>;
  /** NOT a test seam: which upstream path this is. When set, a 2xx or 3xx reply's body is read
   * (from a copy) before the turn ends, and the bot-challenge page locks the process (#51). */
  botCheckOn: UpstreamPath;
  /** NOT a test seam: the app canceled the question. Nothing more is sent for it; a request
   * already sent is still read, so a refusal locks the process as always. */
  canceled: AbortSignal;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A 3xx we deliberately did NOT follow (issue #23).
 *
 * Node/undici returns the ACTUAL 3xx response for `redirect: "manual"` — real
 * status code (e.g. 302) and inspectable `Location` — NOT a browser-style
 * opaqueredirect. Verified against undici source: "On the web this would return
 * an `opaqueredirect` response, but that doesn't make sense server side"
 * (https://github.com/nodejs/undici/issues/1193). We still defensively match a
 * spec-compliant opaqueredirect (status 0, type set) so the guard holds on any
 * runtime.
 */
export function isRedirectResponse(response: { status: number; type?: string }): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status <= 399);
}

/**
 * Equal-jitter exponential backoff (issue #24). `attempt` is 1-based.
 *
 *   expo  = min(maxDelayMs, baseDelayMs * 2^(attempt-1))
 *   delay = expo/2 + random()*(expo/2)     → always ≥ expo/2 > 0
 *
 * Equal jitter (rather than full jitter) keeps a guaranteed non-zero floor — so
 * there is never an "immediate" retry — while still de-correlating concurrent
 * clients. Algorithm: AWS Architecture Blog, "Exponential Backoff And Jitter".
 */
export function computeBackoffMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random
): number {
  const expo = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return expo / 2 + random() * (expo / 2);
}

/**
 * Parse a `Retry-After` header to milliseconds of delay, or undefined if absent
 * or unparseable. Per RFC 9110 §10.2.3 / MDN, the value is EITHER `delay-seconds`
 * (a non-negative integer) OR an `HTTP-date`. Never returns a negative delay.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now: () => number = Date.now
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000; // delay-seconds
  const dateMs = Date.parse(trimmed); // HTTP-date
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - now());
}

/**
 * POST/GET with retries that BACK OFF (issue #24) and do NOT follow redirects
 * (issue #23).
 *
 * - `redirect: "manual"` — a 3xx is surfaced, never chased. One logical call was
 *   measured fanning out to ~40 requests against the Checkbook edge before a
 *   terminal 403; that amplification is the harm this closes.
 * - Retries ONLY on 5xx and network/timeout errors (the original trigger set),
 *   but now with equal-jitter exponential backoff, an attempt cap, and an overall
 *   deadline. Immediate zero-backoff retry is exactly the pattern the API
 *   operator named as their block trigger.
 * - NEVER retries a 4xx — 403 is an answer, not a transient failure. A 403 or
 *   429 is never retried even when it carries Retry-After (#51): going over the
 *   Comptroller's limit gets the whole network blocked, so we stop.
 * - Honors `Retry-After` on a retryable 5xx when present.
 *
 * Returns the terminal Response (2xx, 4xx, or an unfollowed 3xx/5xx); the caller
 * decides what is an error. Rejects when every attempt hit a network error, and with the
 * locked error (CheckbookApiError, kind "locked") once the process is locked (#51).
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  deps: Partial<RetryDeps> = {}
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleepImpl = deps.sleepImpl ?? defaultSleep;
  // Monotonic for the deadline; Retry-After dates are wall-clock (parseRetryAfterMs).
  const now = deps.nowImpl ?? (() => clock.now());
  const wallNow = deps.nowImpl ?? Date.now;
  const random = deps.randomImpl ?? Math.random;
  const makeSignal = deps.makeSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  const paceImpl = deps.paceImpl ?? pace;

  // When the call began, before any wait in the pacer's queue (#51: the call's deadline counts
  // queue time).
  const start = now();
  let lastError: unknown;
  let lastResponse: Response | undefined;

  /** Sleep before the next attempt if budget remains; false = give up now. */
  const backoffOrGiveUp = async (attempt: number, delayMs: number): Promise<boolean> => {
    if (attempt >= policy.maxAttempts) return false;
    if (now() - start + delayMs > policy.deadlineMs) return false;
    await sleepImpl(delayMs);
    return true;
  };

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    // Locked after a 403 or 429 (#51): send nothing, not even a retry already planned.
    if (lock) throw lockedError();
    // Rate pacing applies to every attempt, not just the first: a retry is
    // still a request against the 1 req/sec budget. A locked pacer rejects here.
    const endTurn = await paceImpl(deps.canceled);
    let response: Response | undefined;
    let pastDeadline = false;
    try {
      if (lock) throw lockedError(); // an injected pacer does not check the lock
      deps.canceled?.throwIfAborted();
      // An attempt that waited in the queue past the call's budget is not sent (#51; bench
      // 2026-12-23: the first attempt too, since the caller has likely given up by then).
      const left = policy.deadlineMs - (now() - start);
      pastDeadline = left <= 0;
      if (!pastDeadline) {
        try {
          response = await fetchImpl(url, {
            ...init,
            redirect: "manual",
            signal: makeSignal(Math.ceil(Math.min(policy.timeoutMs, left))), // a whole number of ms
          });
        } catch (err) {
          lastError = err; // network error or per-request timeout: retryable
          lastResponse = undefined;
        }
        // Lock BEFORE the turn ends, so no request queued behind this one is sent. Read the
        // incident ID first (from a copy, so the caller can still read the body) and lock in one
        // step, so every locked error, even one for a call that arrives meanwhile, repeats it.
        // Nothing else can be sent while this turn is held.
        if (response && (response.status === 403 || response.status === 429)) {
          const id = incidentId(await response.clone().text().catch(() => ""));
          lockUpstream(response.status, id);
        } else if (response && deps.botCheckOn && response.status >= 200 && response.status <= 399) {
          // The bot-challenge page is the same block in another form (#51): the same lock, in
          // the same step, before the turn ends.
          const page = await response.clone().text().catch(() => "");
          if (botCheckLocks(deps.botCheckOn, response.status, response.headers.get("content-type"), page)) {
            lockUpstream(response.status, incidentId(page), true);
          }
        }
      }
    } finally {
      endTurn?.(); // the attempt has finished: the reply arrived and was checked, or it failed
    }
    if (pastDeadline) break;
    if (!response) {
      if (!(await backoffOrGiveUp(attempt, computeBackoffMs(attempt, policy, random)))) break;
      continue;
    }

    if (response.status === 403 || response.status === 429) return response; // #51: never retried, locked above
    if (isRedirectResponse(response)) return response; // #23: never follow, never retry
    if (response.status >= 400 && response.status <= 499) return response; // #24: never retry 4xx

    if (response.status >= 500) {
      lastError = new Error(`HTTP ${response.status}: ${response.statusText}`);
      lastResponse = response;
      const delayMs =
        parseRetryAfterMs(response.headers.get("retry-after"), wallNow) ??
        computeBackoffMs(attempt, policy, random);
      if (!(await backoffOrGiveUp(attempt, delayMs))) return response; // out of budget → surface the 5xx
      continue;
    }

    return response; // 2xx
  }

  if (lastResponse) return lastResponse; // the last attempt was a 5xx: surface it
  if (lastError === undefined) throw timeoutError(policy.deadlineMs, false); // never sent: queue wait
  if (isTimeout(lastError)) throw timeoutError(policy.deadlineMs, true);
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** An abort from AbortSignal.timeout: the attempt ran out of time. */
function isTimeout(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "TimeoutError";
}

/** The call ran out of its budget (bench 2026-12-23). Says plainly it is not "no records". */
function timeoutError(budgetMs: number, sent: boolean): CheckbookApiError {
  const s = Math.round(budgetMs / 1000);
  return new CheckbookApiError(
    (sent
      ? `Checkbook NYC did not answer within ${s} seconds, so this server stopped waiting.`
      : `This call waited ${s} seconds behind other requests to Checkbook NYC (one at a time, by its rate limit) and was not sent.`) +
      ` This is not "no records": the search did not finish.`,
    { kind: "timeout" }
  );
}

/**
 * Silent-empty guard (issue #42). The API can report a success with
 * record_count N > 0 and return no rows for a page that should have rows. Two
 * causes seen live on 2026-10-16: an accepted response column (`contract_class`
 * on registered revenue contracts) and an upstream defect independent of
 * columns (registered revenue with fiscal_year). Passed through, that reads as "nothing on
 * this page" while the count says thousands exist, and a caller would report the
 * wrong answer. So it THROWS, by the same rule as #21: a reply that cannot be
 * the true answer is an error, never a quiet empty result. A page past the end
 * (records_from > N) and a true zero (N = 0) are normal empties and pass.
 *
 * The reply's message (code 1, "no results found") is NOT the signal: the API
 * sends the same message when rows are returned.
 */
export function assertNotSilentEmpty(
  req: Pick<ApiRequest, "type_of_data" | "records_from">,
  totalRecords: number,
  rowCount: number
): void {
  const from = req.records_from ?? 1;
  if (rowCount === 0 && totalRecords > 0 && from <= totalRecords) {
    throw new CheckbookApiError(
      `Checkbook NYC matched ${totalRecords} ${req.type_of_data} record(s) but returned none ` +
        `for records_from=${from}. This is not an empty result: the API counted matches and sent ` +
        `no rows. Causes seen so far include a response column that suppresses rows and an ` +
        `upstream defect (registered revenue contracts with fiscal_year), issue #42. ` +
        `Do not conclude that no records exist.`,
      { kind: "silent-empty" }
    );
  }
}

// ─── Replies that are not the API's XML (issue #39) ─────────────────────────

/**
 * What a reply that is not the API's XML most likely was. Each marker below was
 * seen in a real reply; none is guessed.
 *
 *   server_timeout        "SQLSTATE[57014] ... canceling statement due to statement
 *                         timeout", 87-byte plain-text body, HTTP 200 (captured
 *                         2026-10-23, #39 comment; fixture sqlstate-timeout.txt).
 *   api_rejected_request  "is not of data type", the API's plain-text answer to a
 *                         non-numeric contract_includes_sub_vendors (live,
 *                         2026-07-28, #8). Only that phrase was recorded.
 *   access_challenge      Imperva/Incapsula markers (fixture
 *                         smart-search-incapsula-403.html, 2026-07-06), or HTML where
 *                         XML was expected (the 212-byte page seen 2026-10-14, #39).
 *   empty_body            0 bytes.
 *   unparseable           anything else.
 */
export type ReplyKind = "server_timeout" | "api_rejected_request" | "access_challenge" | "empty_body" | "unparseable";

const REPLY_MEANING: Record<ReplyKind, string> = {
  server_timeout:
    "Checkbook NYC's database gave up on the query (a statement timeout). Try a narrower search " +
    "(another filter this tool takes, or a shorter date range; in search_spending, a shorter payee_name).",
  api_rejected_request:
    "The API rejected a value in the request. Check each value against the tool's parameter descriptions.",
  access_challenge:
    "This looks like a web page from the site's bot check, not an API reply. Stop calling Checkbook NYC " +
    "for a while: more requests can extend a block.",
  empty_body: "The reply was empty. The cause is not known.",
  unparseable: "The cause is not known.",
};

/** Most characters of a non-XML reply kept as evidence. */
export const REPLY_EXCERPT_MAX = 300;

export function classifyReply(contentType: string | null, body: string): ReplyKind {
  if (body.length === 0) return "empty_body";
  if (/SQLSTATE\[57014\]|canceling statement due to statement timeout/.test(body)) return "server_timeout";
  if (/is not of data type/.test(body)) return "api_rejected_request";
  if (/_Incapsula_Resource|Incapsula incident ID/i.test(body)) return "access_challenge";
  if (/text\/html/i.test(contentType ?? "") || /^\s*(<!doctype html|<html)/i.test(body)) return "access_challenge";
  return "unparseable";
}

// ─── The bot-challenge page locks the server (#51) ───────────────────────────

/**
 * #51, decided 2026-11-18, TO BE CONFIRMED BY THE OWNER. The publisher's rule is to stop on any
 * 403 or 429. A 2xx or 3xx reply that this file already recognizes as the bot-challenge page is
 * the same block in another form, so it locks the process exactly like a 403 or 429: the same
 * lock, the same message, the incident ID when the page shows one.
 * To undo this decision, set it to false: the page is then an error again (no lock), and the
 * tests in test/bot-check-lock.test.mjs that expect a lock fail until they are changed too.
 */
const BOT_CHECK_LOCKS = true;

/** The two upstream paths. Each recognizes the bot-challenge page its own way. */
export type UpstreamPath = "api" | "smart_search";

/** The Incapsula markers this file has always matched (classifyReply, classifySmartSearchResponse). */
const INCAPSULA_MARKER_RE = /_Incapsula_Resource|Incapsula incident ID/i;

/**
 * True when a 2xx or 3xx reply is the bot-challenge page, by the detection this file already had,
 * and no wider:
 *   - either path, 2xx or 3xx: an Incapsula marker in the body;
 *   - /api, 2xx: a reply that is not the API's XML and that classifyReply calls
 *     access_challenge (the bot-check, or HTML where XML was expected, #39).
 * A 3xx without a marker is a plain redirect, not recognized: an error, no lock. On smart search
 * an HTML page without a marker is the site's page, not recognized either.
 */
export function isBotCheckPage(path: UpstreamPath, status: number, contentType: string | null, body: string): boolean {
  if (status < 200 || status > 399) return false;
  if (INCAPSULA_MARKER_RE.test(body)) return path === "smart_search" || status >= 300 || parseResponse(body).notApiXml === true;
  return (
    path === "api" &&
    status < 300 &&
    classifyReply(contentType, body) === "access_challenge" &&
    parseResponse(body).notApiXml === true
  );
}

/** isBotCheckPage, when the decision above is on. */
function botCheckLocks(path: UpstreamPath, status: number, contentType: string | null, body: string): boolean {
  return BOT_CHECK_LOCKS && isBotCheckPage(path, status, contentType, body);
}

/** The error for a reply that is not the API's XML: what it most likely was, and the evidence. */
export function nonXmlReplyError(status: number, contentType: string | null, body: string): CheckbookApiError {
  const kind = classifyReply(contentType, body);
  // Control characters stripped so the excerpt reads as one line of text.
  const excerpt = [...body.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()].slice(0, REPLY_EXCERPT_MAX).join("");
  return new CheckbookApiError(
    `Checkbook NYC did not return data, so this is not "no records". The reply was not the API's XML ` +
      `(${kind}): ${REPLY_MEANING[kind]} HTTP ${status}, Content-Type ${contentType || "none"}, ` +
      `${Buffer.byteLength(body)} bytes.` + (excerpt ? ` Start of the reply: "${excerpt}"` : ""),
    { status, kind }
  );
}

const REPORT_URL = "https://github.com/BetaNYC/nyc-checkbook-mcp/issues";

/** The Incapsula incident ID on a block page, if it shows one: the Comptroller's office
 * can look it up, so it goes in the report. */
export function incidentId(body: string): string | undefined {
  return /incident[ _]id\s*[:=]\s*(\d+(?:-\d+)*)/i.exec(body)?.[1];
}

/** The answer to a 403 or 429 (#51). It says stop and report, and never invites a retry:
 * going over the Comptroller's limit blocks the whole network, and more requests can make
 * the block last longer. fetchWithRetry has already locked the process; later calls get
 * lockedMessage(). */
export function refusedMessage(status: number, body = "", botCheck = false): string {
  const id = incidentId(body);
  const what = botCheck
    ? `answered with its bot-check page instead of data (HTTP ${status}). That is a block, the same as a refusal`
    : `has ${status === 429 ? "rate-limited" : "refused"} requests from this network (HTTP ${status})`;
  return (
    `Checkbook NYC ${what}. This is not "no records". Do not ask Checkbook NYC again now: it blocks a ` +
    `network that sends too many requests, and each new request can make the block last longer. ` +
    `This server has stopped sending requests to Checkbook NYC until it is restarted, after a ` +
    `person has checked. Stop using these tools, and report it to whoever runs this server or at ${REPORT_URL}` +
    (id ? ` with the Incapsula incident ID ${id}.` : ".")
  );
}

/** A request that failed on the network (no reply, a timeout, or a reply cut off): one plain
 * line, never a stack or a file path (errorSummary). */
function networkError(err: unknown): CheckbookApiError {
  // The body still arriving when the call's budget ran out (the attempt's signal covers it).
  if (isTimeout(err)) return timeoutError(DEFAULT_RETRY_POLICY.deadlineMs, true);
  return new CheckbookApiError(`Request to Checkbook NYC failed: ${errorSummary(err)}.`, { kind: "network" });
}

/**
 * Call the Checkbook XML API. Returns records on success; THROWS
 * {@link CheckbookApiError} on any failure (issue #21) — never a zero-count
 * "success". A genuinely empty-but-successful result still returns
 * `{ total_records: 0, records: [] }`; only errors throw, so "no matches" and
 * "unreachable" are no longer conflated.
 */
export async function callCheckbookApi(req: ApiRequest, canceled?: AbortSignal): Promise<ApiSuccess> {
  const body = buildRequestXml(req);

  let response: Response;
  try {
    response = await fetchWithRetry(API_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/xml", "User-Agent": USER_AGENT },
      body,
    }, DEFAULT_RETRY_POLICY, { botCheckOn: "api", canceled });
  } catch (err) {
    if (err instanceof CheckbookApiError) throw err; // locked (#51) or out of time (timeoutError)
    throw networkError(err);
  }

  if (isRedirectResponse(response)) {
    const page = await response.text().catch(() => "");
    if (botCheckLocks("api", response.status, response.headers.get("content-type"), page)) {
      throw new CheckbookApiError(refusedMessage(response.status, page, true), { status: response.status, kind: "refused" });
    }
    throw new CheckbookApiError(
      `Checkbook NYC returned an unexpected redirect (HTTP ${response.status || "opaque"}) which this client does not follow; the endpoint is likely behind a WAF/interstitial. This is an error, not an empty result set.`,
      { status: response.status, kind: "redirect" }
    );
  }

  if (response.status === 403 || response.status === 429) {
    const text = await response.text().catch(() => "");
    throw new CheckbookApiError(refusedMessage(response.status, text), { status: response.status, kind: "refused" });
  }

  if (!response.ok) {
    throw new CheckbookApiError(
      `Checkbook NYC returned HTTP ${response.status}: ${response.statusText}. This is an error, not an empty result set.`,
      { status: response.status, kind: "http" }
    );
  }

  // A connection that breaks while the body arrives is a network error, said plainly, not a
  // raw message (review of #65).
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw networkError(err);
  }
  const parsed = parseResponse(text);
  // Not retried (#39): one request is how we learn what the reply was, and a second
  // spends the 1 req/sec budget on a reply we cannot use.
  if (parsed.notApiXml) {
    const contentType = response.headers.get("content-type");
    if (botCheckLocks("api", response.status, contentType, text)) {
      throw new CheckbookApiError(refusedMessage(response.status, text, true), { status: response.status, kind: "refused" });
    }
    throw nonXmlReplyError(response.status, contentType, text);
  }
  if (!parsed.success) {
    throw new CheckbookApiError("Checkbook NYC refused the request.", {
      kind: "api",
      upstream: parsed.error ?? "(no message)",
    });
  }
  assertNotSilentEmpty(req, parsed.total_records, parsed.records.length);
  return { total_records: parsed.total_records, records: parsed.records };
}

// ─── Smart search (web endpoint) ─────────────────────────────────────────────

interface SmartSearchResult {
  type: string;
  fields: Record<string, string>;
}

export interface SmartSearchOutcome {
  available: boolean;
  total: number;
  results: SmartSearchResult[];
  reason?: string;
  fallback?: string;
}

/**
 * Detect whether a smart_search HTTP response is usable server-side.
 *
 * Verified live 2026-07-06: checkbooknyc.com fronts /smart_search with an
 * Imperva/Incapsula WAF that answers non-browser clients with a JavaScript
 * challenge (302 "Loading" interstitial, then 403 with an _Incapsula_Resource
 * iframe). The results grid itself is also rendered client-side by
 * JavaScript, so even a passed challenge would return no data in the raw
 * HTML. This function classifies those failure shapes.
 */
export function classifySmartSearchResponse(
  status: number,
  html: string
): { usable: boolean; reason?: string; stop?: boolean } {
  // stop: a block, or what looks like one. No "try the other tools": they call the same site.
  if (status === 403 || status === 429) return { usable: false, reason: refusedMessage(status, html), stop: true };
  if (botCheckLocks("smart_search", status, null, html)) {
    return { usable: false, reason: refusedMessage(status, html, true), stop: true }; // locked (#51)
  }
  if (status >= 300 && status <= 399) {
    // A 3xx is never followed (#23) and never a result. Not recognized as the bot check: no lock.
    return {
      usable: false,
      reason:
        `Checkbook NYC answered with a redirect (HTTP ${status}), which this server never follows. On this ` +
        `site a redirect is usually its bot check. Stop calling Checkbook NYC for now, and report it to ` +
        `whoever runs this server or at ${REPORT_URL}`,
      stop: true,
    };
  }
  if (status >= 400) return { usable: false, reason: `HTTP ${status} (WAF challenge or error)` };
  if (INCAPSULA_MARKER_RE.test(html)) {
    // Only when BOT_CHECK_LOCKS is off: the bot check, but no lock.
    return {
      usable: false,
      reason:
        `Checkbook NYC answered with its bot-check page instead of results. Stop calling Checkbook NYC ` +
        `for now, and report it to whoever runs this server or at ${REPORT_URL}`,
      stop: true,
    };
  }
  if (!/TRANSACTION #\d+:/.test(html)) {
    return {
      usable: false,
      reason: "Response contains no result data (results are rendered client-side by JavaScript)",
    };
  }
  return { usable: true };
}

const SMART_SEARCH_UNAVAILABLE_FALLBACK =
  "Use the structured tools instead (search_spending with payee_name for checks " +
  "paid to a vendor by name, or search_contracts with vendor_code / agency_code " +
  "— note contracts have no vendor-name filter), or browse the search in a web " +
  "browser at https://www.checkbooknyc.com/smart_search";

/**
 * Attempt a smart search against the Checkbook NYC web endpoint.
 *
 * NOTE: as of 2026-07-06 this endpoint is not usable server-side (Incapsula
 * WAF JS challenge + client-side-rendered results). The request is still
 * attempted in case access is restored, but callers should expect
 * `available: false` with a structured reason and fallback guidance.
 */
export async function smartSearch(
  query: string,
  limit = 25
): Promise<SmartSearchOutcome> {
  const url = `${SMART_SEARCH_ENDPOINT}?search_term=${encodeURIComponent(query)}`;

  let status: number;
  let html: string;
  try {
    const response = await fetchWithRetry(url, {
      headers: { Accept: "text/html", "User-Agent": USER_AGENT },
    }, DEFAULT_RETRY_POLICY, { botCheckOn: "smart_search" });
    status = response.status;
    html = await response.text();
  } catch (err) {
    if (err instanceof CheckbookApiError) throw err; // locked (#51) or out of time: said plainly
    return {
      available: false,
      total: 0,
      results: [],
      reason: `Request failed: ${errorSummary(err)}`,
      fallback: SMART_SEARCH_UNAVAILABLE_FALLBACK,
    };
  }

  const check = classifySmartSearchResponse(status, html);
  if (!check.usable) {
    return {
      available: false,
      total: 0,
      results: [],
      reason: check.reason,
      // After a 403, a 429, a redirect or the bot-check page, no "try these other tools": they
      // call the same site (#51).
      fallback: check.stop ? undefined : SMART_SEARCH_UNAVAILABLE_FALLBACK,
    };
  }

  // Best-effort parse if the endpoint ever returns server-rendered results.
  const results: SmartSearchResult[] = [];
  const transactionPattern =
    /TRANSACTION #\d+:\s*(\w+[\w\s]*?)\n([\s\S]*?)(?=TRANSACTION #\d+:|Showing:|$)/g;

  let match;
  while ((match = transactionPattern.exec(html)) !== null && results.length < limit) {
    const type = match[1].trim();
    const block = match[2];

    const fields: Record<string, string> = {};
    const fieldPattern = /^([A-Z][A-Z\s\/]+?):\s*(.+)$/gm;
    let fieldMatch;
    while ((fieldMatch = fieldPattern.exec(block)) !== null) {
      fields[fieldMatch[1].trim()] = fieldMatch[2].trim();
    }

    if (Object.keys(fields).length > 0) {
      results.push({ type, fields });
    }
  }

  const countMatch = html.match(/Showing:\s*\d+\s*to\s*\d+\s*of\s*(\d+)\s*entries/i);
  const total = countMatch ? parseInt(countMatch[1], 10) : results.length;

  return { available: true, total, results };
}

// ─── Default response columns per domain ────────────────────────────────────

export const DEFAULT_COLUMNS: Record<string, string[]> = {
  Contracts: [
    "prime_contract_id",
    "prime_vendor",
    "prime_contract_purpose",
    "prime_contracting_agency",
    "prime_contract_current_amount",
    "prime_contract_original_amount",
    "prime_vendor_spent_to_date",
    "prime_contract_start_date",
    "prime_contract_end_date",
    "prime_contract_award_method",
    "prime_contract_type",
    "prime_vendor_mwbe_category",
    "prime_contract_industry",
    "prime_contract_pin",
    // NOTE: "year" is intentionally NOT a response column for the citywide
    // Registered Contracts domain. The live API ('Registered Contracts(expense)
    // All Years') rejects it — "Provided response column 'year' value is not
    // allowed ... Valid values are '...prime_contract_id,...prime_vendor,...'"
    // (observed 2026-07-16, issue #16). The domain's response vocabulary is the
    // prime_contract_* / prime_vendor set.
    // Added v1.2.0 — documented Contracts response columns confirmed against
    // https://www.checkbooknyc.com/contract-api (2026-07-09). WBE/EBE flags
    // (issue #9) and low-priority lineage/registration columns (issue #10).
    "prime_woman_owned_business",
    "prime_emerging_business",
    "mocs_registered",
    // Kept here although it suppresses rows in the registered/revenue domain (see
    // Contracts_revenue): search_contracts {category:"all", contract_id:
    // "RCT186620208202671"} returned that revenue contract with this list (live,
    // 2026-10-16), so it does not suppress revenue rows in the "all" domain.
    "contract_class",
    "parent_contract_id",
    "prime_contract_version",
  ],
  Contracts_pending: [
    "contract_id",
    "prime_vendor",
    "purpose",
    "agency",
    "current_amount",
    "original_amount",
    "start_date",
    "end_date",
    "award_method",
    "contract_type",
    "industry",
    "pin",
    "received_date",
  ],
  // Registered REVENUE contracts (status=registered, category=revenue), issue
  // #42. This domain does NOT use the prime_contract_* vocabulary of
  // registered/expense: sending DEFAULT_COLUMNS.Contracts failed every revenue
  // search live (2026-10-16, 1106 on 'prime_contract_id' for 'Registered
  // Contracts(revenue) All Years'). Every name below is in BOTH live valid lists,
  // 'Registered Contracts(revenue) All Years' (no fiscal_year) and 'Registered
  // Contracts(revenue)' (with fiscal_year), probe 2026-10-16. "year" is listed
  // only with fiscal_year, so it is left out. "contract_class" is left out because
  // it silently suppresses every row (see below). The domain lists no sub_* columns
  // and no spent_to_date. Selected by contractsColumns() in tools.ts. The other
  // shapes need no list of their own: registered/all lists the same
  // prime_contract_* names as registered/expense, and every pending shape
  // (expense, revenue, all, with or without fiscal_year) lists the same names as
  // pending/expense.
  Contracts_revenue: [
    "contract_id",
    "prime_vendor",
    "purpose",
    "agency",
    "current_amount",
    "original_amount",
    "start_date",
    "end_date",
    "award_method",
    "contract_type",
    "prime_mwbe_category",
    "industry",
    "pin",
    "woman_owned_business",
    "emerging_business",
    // DO NOT re-add "contract_class". It IS in both live valid lists, but sending
    // it makes the API return zero rows: without fiscal_year the reply is a
    // success with record_count 12293 and no transactions (live, 2026-10-16;
    // bisected over this list in 9 paced calls, contract_id+contract_class ->
    // empty, every half without it -> rows). The fiscal_year case (record_count
    // 399, no rows) is NOT this column: it is upstream and returns no rows for any
    // column set, contract_id alone included, so search_contracts refuses that
    // shape (#42). The column checker cannot see either: it only proves a name is
    // accepted. The silent-empty guard in callCheckbookApi() turns both into errors.
    "version",
  ],
  // NYCEDC / Other Government Entities (OGE) contracts. Domain token
  // "Contracts_OGE"; supports registered expense contracts only. Derived from
  // the CheckbookNYC API config (checkbook_api/src/config/contracts_oge.json,
  // rowElements, 2026-07-09), then corrected against the live API (issue #40):
  // the config lists "apt_pin". The live API rejected it on a fiscal_year search
  // ('Registered Contracts_oge(expense)', 2026-10-15) and lists it as valid
  // without fiscal_year ('... All Years', probe 2026-10-16). This base list is
  // what every call shape sends; one rejected column fails the whole call, so do
  // NOT add "apt_pin" here. It is appended only for calls without fiscal_year, by
  // nycedcContractsColumns() / OGE_ALL_YEARS_COLUMNS in tools.ts. "year" is
  // valid in both. Check changes with scripts/check-default-columns.mjs, not
  // against the config.
  Contracts_OGE: [
    "other_government_entities",
    "prime_vendor",
    "contract_id",
    "version",
    "year",
    "parent_contract_id",
    "purpose",
    "original_amount",
    "current_amount",
    "spent_to_date",
    "pin",
    "contract_type",
    "award_method",
    "expense_category",
    "start_date",
    "end_date",
    "document_code",
    "contract_industry",
    "commodity_line",
    "entity_contract_number",
    "budget_name",
  ],
  // NYCHA (New York City Housing Authority) contracts. Domain token
  // "Contracts_NYCHA"; release/line-item granularity. Derived from the
  // CheckbookNYC API config (checkbook_api/src/config/contracts_nycha.json,
  // rowElements, 2026-07-09), then corrected against the live API (issue #40):
  // the config lists "year". The live API rejected it on a vendor_name-only
  // search (2026-10-15) and lists it as valid with fiscal_year (probe
  // 2026-10-16). This base list is what every call shape sends; one rejected
  // column fails the whole call, so do NOT add "year" here. It is appended only
  // for calls with fiscal_year, by nychaContractsColumns() /
  // NYCHA_FISCAL_YEAR_COLUMNS in tools.ts, so results carry year only then.
  // Check changes with scripts/check-default-columns.mjs, not against the config.
  Contracts_NYCHA: [
    "contract_id",
    "purchase_order_type",
    "record_type",
    "number_of_releases",
    "quantity_ordered",
    "release_number",
    "item_description",
    "item_category",
    "shipment_number",
    "start_date",
    "end_date",
    "approved_date",
    "line_current_amount",
    "line_number",
    "line_original_amount",
    "line_invoiced_amount",
    "release_current_amount",
    "release_original_amount",
    "release_invoiced_amount",
    "contract_current_amount",
    "contract_original_amount",
    "contract_invoiced_amount",
    "purpose",
    "vendor",
    "location",
    "contract_type",
    "award_method",
    "grant_name",
    "expenditure_type",
    "industry",
    "funding_source",
    "responsibility_center",
    "pin",
    "program",
    "project",
  ],
  Spending: [
    "agency",
    "payee_name",
    "contract_id",
    "contract_purpose",
    "check_amount",
    "issue_date",
    "expense_category",
    "spending_category",
    "document_id",
    "mwbe_category",
    "fiscal_year",
    "budget_code",
  ],
  // Budget/Payroll/Revenue column names verified live against the API
  // (2026-07-06): invalid names are rejected with error code 1101.
  Budget: [
    "agency",
    "department",
    "expense_category",
    "budget_code",
    "budget_name",
    "adopted",
    "modified",
    "committed",
    "pre_encumbered",
    "encumbered",
    "accrued_expense",
    "cash_expense",
    "post_adjustment",
    "year",
  ],
  Payroll: [
    "agency",
    "title",
    "pay_frequency",
    "pay_date",
    "payroll_type",
    "annual_salary",
    "hourly_rate",
    "gross_pay",
    "base_pay",
    "other_payments",
    "overtime_payments",
    "gross_pay_ytd",
    "fiscal_year",
    "calendar_year",
  ],
  Revenue: [
    "agency",
    "revenue_category",
    "revenue_source",
    "revenue_class",
    "fund_class",
    "funding_class",
    "budget_fiscal_year",
    "fiscal_year",
    "adopted",
    "modified",
    "recognized",
  ],
};
