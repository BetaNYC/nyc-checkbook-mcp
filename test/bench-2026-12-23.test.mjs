/**
 * Fixes from the MCP test bench of 2026-12-23 (two AI testers, loop 1):
 *
 * 1. search_spending's spending_category: the old description said 'c' = capital and
 *    'e' = expense. Checkbook NYC's own code list (checkbooknyc.com/ref_code_list/spending_category,
 *    read 2026-12-23) is cc Capital Contracts, c Contracts, p Payroll, o Others, ta Trust & Agency,
 *    ts Total. 'e' matched nothing and read as "no spending". Unknown codes are now refused.
 * 2. search_nycha_contracts with fiscal_year alone (or no filter) matches over a million rows and
 *    Checkbook NYC sends none of them. Refused before any request, with what to add instead.
 * 3. A slow Checkbook NYC reply outlived the client's deadline, so the caller saw only a transport
 *    error. The whole call now has a 50 s budget and says plainly it is not "no records".
 * 4. search_contracts with fiscal_year: the amount is that year's version, spent-to-date is not.
 *    A note says so.
 *
 * All offline: fetch is a fake.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fetchWithRetry, DEFAULT_RETRY_POLICY, CheckbookApiError } from "../dist/checkbook.js";
import { registerTools } from "../dist/tools.js";
import { freshUpstream, withFetch } from "./helpers/upstream.mjs";

const OK_XML =
  "<response><status><result>success</result></status>" +
  "<result_records><record_count>0</record_count></result_records></response>";
const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

beforeEach(() => {
  freshUpstream();
});

async function connect() {
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
  registerTools(server);
  const client = new Client({ name: "bench-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

/** Call a tool with a fake fetch; returns the result, its text, and every request body sent. */
async function call(name, args, reply = () => new Response(OK_XML, { status: 200 })) {
  const bodies = [];
  const { client, close } = await connect();
  try {
    const result = await withFetch(
      async (_url, init) => {
        bodies.push(String(init.body));
        return reply();
      },
      () => client.callTool({ name, arguments: args })
    );
    return { result, text: result.content.map((c) => c.text).join("\n"), bodies };
  } finally {
    await close();
  }
}

// ─── 1. spending_category codes ──────────────────────────────────────────────

for (const code of ["e", "capital", "ts", "C"]) {
  test(`spending_category '${code}' is refused before any request`, async () => {
    const { result, text, bodies } = await call("search_spending", { fiscal_year: "2025", spending_category: code });
    assert.equal(result.isError, true, text);
    assert.equal(bodies.length, 0, "nothing was sent");
    assert.match(text, /cc/);
  });
}

for (const code of ["cc", "c", "p", "o", "ta"]) {
  test(`spending_category '${code}' is sent as given`, async () => {
    const { result, bodies } = await call("search_spending", { fiscal_year: "2025", spending_category: code });
    assert.notEqual(result.isError, true);
    assert.equal(bodies.length, 1);
    assert.match(bodies[0], new RegExp(`<name>spending_category</name>\\s*<type>value</type>\\s*<value>${code}</value>`));
  });
}

test("spending_category's description lists the real codes, not 'e' for expense", async () => {
  const { client, close } = await connect();
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "search_spending");
    const d = JSON.stringify(tool.inputSchema.properties.spending_category);
    assert.doesNotMatch(d, /'e'|expense/i);
    assert.match(d, /Capital Contracts/);
  } finally {
    await close();
  }
});

// ─── 2. NYCHA contracts: fiscal_year alone ───────────────────────────────────

for (const args of [{ fiscal_year: "2025", page_size: 3 }, { page_size: 3 }]) {
  test(`search_nycha_contracts ${JSON.stringify(args)} is refused with guidance, nothing sent`, async () => {
    const { result, text, bodies } = await call("search_nycha_contracts", args);
    assert.equal(result.isError, true, text);
    assert.equal(bodies.length, 0);
    assert.match(text, /contract_id|vendor_code/);
    assert.doesNotMatch(text, /No records match/);
  });
}

test("a live NYCHA answer for a year says what the year means, also with no records", async () => {
  const none = "<response><status><result>success</result></status><result_records><record_count>0</record_count></result_records></response>";
  const ask = async (args) => JSON.parse((await call("search_nycha_contracts", args, () => new Response(none))).result.content[0].text.split("\n}\n")[0] + "}");
  const { note, showing } = await ask({ fiscal_year: "2025", vendor_name: "ACME" });
  assert.equal(showing, "No records match.");
  assert.match(note, /in effect at any time in that calendar year.*for that year only: leave out fiscal_year/);
  assert.equal((await ask({ vendor_name: "ACME" })).note, undefined);
});

test("search_nycha_contracts with fiscal_year and a narrower filter is sent as before", async () => {
  const { result, bodies } = await call("search_nycha_contracts", { fiscal_year: "2025", vendor_code: "12345" });
  assert.notEqual(result.isError, true);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /<column>year<\/column>/);
});

test("search_nycha_contracts' description no longer recommends fiscal_year alone", async () => {
  const { client, close } = await connect();
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "search_nycha_contracts");
    assert.match(tool.description, /fiscal_year alone/);
  } finally {
    await close();
  }
});

// ─── 3. One deadline for the whole call ──────────────────────────────────────

test("the default call budget is under a minute", () => {
  assert.ok(DEFAULT_RETRY_POLICY.deadlineMs <= 50_000, String(DEFAULT_RETRY_POLICY.deadlineMs));
});

test("each attempt's timeout is cut to what is left of the call budget", async () => {
  let t = 0;
  const asked = [];
  await assert.rejects(() =>
    fetchWithRetry("http://x/api", {}, undefined, {
      nowImpl: () => t,
      paceImpl: async () => {},
      sleepImpl: async (ms) => { t += ms; },
      randomImpl: () => 1,
      makeSignal: (ms) => { asked.push(ms); return undefined; },
      fetchImpl: async () => { t += 10_000; throw new TypeError("fetch failed"); },
    })
  );
  assert.equal(asked[0], DEFAULT_RETRY_POLICY.deadlineMs);
  for (const ms of asked) assert.ok(ms <= DEFAULT_RETRY_POLICY.deadlineMs);
  assert.ok(asked[1] < asked[0], "the retry gets only what is left");
});

test("a timed-out request is not retried past the budget, and the error says it is not 'no records'", async () => {
  let t = 0;
  let calls = 0;
  const err = await fetchWithRetry("http://x/api", {}, undefined, {
    nowImpl: () => t,
    paceImpl: async () => {},
    sleepImpl: async (ms) => { t += ms; },
    makeSignal: () => undefined,
    fetchImpl: async () => { calls++; t += DEFAULT_RETRY_POLICY.deadlineMs; throw timeoutError(); },
  }).catch((e) => e);
  assert.equal(calls, 1);
  assert.ok(err instanceof CheckbookApiError, String(err));
  assert.equal(err.kind, "timeout");
  assert.match(err.message, /not "no records"/);
});

test("no attempt is sent once the budget is spent waiting for a turn", async () => {
  let t = 0;
  let calls = 0;
  const err = await fetchWithRetry("http://x/api", {}, undefined, {
    nowImpl: () => t,
    paceImpl: async () => { t += DEFAULT_RETRY_POLICY.deadlineMs + 1; },
    makeSignal: () => undefined,
    fetchImpl: async () => { calls++; return new Response(OK_XML); },
  }).catch((e) => e);
  assert.equal(calls, 0);
  assert.equal(err.kind, "timeout");
});

test("search_payroll that times out answers with a clear error, not a transport error", async () => {
  const { result, text } = await call("search_payroll", { agency_code: "002", fiscal_year: "2025" }, () => {
    throw timeoutError();
  });
  assert.equal(result.isError, true);
  assert.match(text, /not "no records"/);
  assert.match(text, /50 seconds/);
  assert.match(text, /narrower|smaller/);
});

// ─── 4. search_contracts with fiscal_year: a note on the amounts ────────────

test("search_contracts with fiscal_year carries a note on version amounts vs spent to date", async () => {
  const { result, text } = await call("search_contracts", { fiscal_year: "2025", contract_id: "CT1" });
  assert.notEqual(result.isError, true);
  assert.match(text, /"note": ".*get_contract/);
});

test("search_contracts without fiscal_year has no such note", async () => {
  const { text } = await call("search_contracts", { contract_id: "CT1" });
  assert.doesNotMatch(text, /"note":/);
});
