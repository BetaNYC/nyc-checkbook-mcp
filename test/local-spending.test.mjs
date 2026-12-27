// #32: spending answers from BetaNYC's local copy, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";
import { SERVER_INSTRUCTIONS } from "../dist/betanyc.js";
import { toolListSize } from "../dist/betanyc-tools.js";
import { LocalStore, LocalStoreError } from "../dist/local-store.js";
import { aboutCopy, localSpendingFromEnv, LocalSpending, SPENDING_TABLE } from "../dist/local-spending.js";
import { build, newDir, removeDir, ROWS, row } from "./helpers/local-data.mjs";

const REPLY = `<response><status><result>success</result></status><result_records><record_count>1</record_count><t><transaction><agency>LIVE</agency></transaction></t></result_records></response>`;
let dir;
before(() => {
  dir = newDir();
  build(dir);
});
after(() => removeDir(dir));

/** A client on the real tools; `calls` are the bodies sent to the (stubbed) live API. */
async function withTools(local, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => (calls.push(String(init?.body)), new Response(REPLY, { status: 200 }));
  const server = new McpServer({ name: "nyc-checkbook-mcp", version: "0" });
  registerTools(server, local);
  const client = new Client({ name: "local-spending-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const ask = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return { error: res.isError === true, text, json: res.isError ? undefined : JSON.parse(text.split("\n\n")[0]) };
  };
  try {
    return await fn({ client, ask, calls });
  } finally {
    globalThis.fetch = original;
    await client.close();
    await server.close();
    await local?.store.close();
  }
}
const local = (d = dir, limits) => new LocalSpending(new LocalStore(d, [SPENDING_TABLE], { log: () => {}, limits }));

test("off by default: no setting means no copy, no sum_spending, no live parameter, and the same requests as before", async () => {
  assert.equal(localSpendingFromEnv({}), undefined);
  assert.equal(localSpendingFromEnv({ CHECKBOOK_LOCAL_DATA_DIR: "  " }), undefined);
  await withTools(undefined, async ({ client, ask, calls }) => {
    const { tools } = await client.listTools();
    assert.ok(!tools.some((t) => t.name === "sum_spending"));
    const search = tools.find((t) => t.name === "search_spending");
    assert.ok(!("live" in search.inputSchema.properties));
    assert.doesNotMatch(JSON.stringify(tools), /BetaNYC's copy \(/);
    const r = await ask("search_spending", { fiscal_year: "2025" });
    assert.equal(calls.length, 1);
    assert.ok(!("answered_by" in r.json));
    assert.equal(r.json.source.as_of_kind, "retrieved");
    assert.equal((await ask("search_spending", { fiscal_year: "2025", live: true })).error, true, "an unknown parameter is refused");
  });
});

test("the settings: folder, memory and threads; a wrong value keeps the default", () => {
  const on = localSpendingFromEnv({ CHECKBOOK_LOCAL_DATA_DIR: "/x", CHECKBOOK_LOCAL_MEMORY: "256MB", CHECKBOOK_LOCAL_THREADS: "2" });
  assert.equal(on.store.limits.memory, "256MB");
  assert.equal(on.store.limits.threads, 2);
  const bad = localSpendingFromEnv({ CHECKBOOK_LOCAL_DATA_DIR: "/x", CHECKBOOK_LOCAL_MEMORY: "lots", CHECKBOOK_LOCAL_THREADS: "0" });
  assert.equal(bad.store.limits.memory, "128MB");
  assert.equal(bad.store.limits.threads, 1);
  assert.deepEqual([bad.store.limits.lanes, bad.store.limits.line, bad.store.limits.waitMs, bad.store.limits.spill], [2, 40, 20_000, "256MB"]);
});

test("search_spending answers from the copy, with its date, source and link, and sends no request", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    const r = await ask("search_spending", { fiscal_year: "2025", agency_code: "056" });
    assert.equal(calls.length, 0);
    assert.equal(r.json.total_records, 5);
    assert.match(r.json.answered_by, /BetaNYC's copy of Checkbook NYC spending, downloaded 2026-12-20/);
    assert.match(r.json.answered_by, /live=true/);
    assert.deepEqual(r.json.source, {
      source: "Checkbook NYC spending data feed", publisher: "Office of the New York City Comptroller", source_url: "https://www.checkbooknyc.com/data-feeds",
      as_of: "2026-12-20", as_of_kind: "snapshot", retrieved_at: null, changed_by_betanyc: r.json.source.changed_by_betanyc,
    });
    assert.match(r.text, /BetaNYC modified this data: joined two Checkbook NYC downloads/);
    assert.match(r.text, /As of 2026-12-20/);
    // The API's own field names, every value text, "" for an empty one, newest first.
    assert.deepEqual(r.json.records[0], {
      agency: "Police Department", payee_name: "Acme Holdings", contract_id: "CT105620250000001", contract_purpose: "PENS", check_amount: "0.10", issue_date: "2025-06-30",
      expense_category: "SUPPLIES", spending_category: "Contracts", document_id: "2025-1-DSB-EFT", mwbe_category: "Non-M/WBE", fiscal_year: "2025", budget_code: "4000 (X)", sub_vendor: "No",
    });
    assert.match(r.json.sub_vendor_note, /do not add them/);
    const a = await ask("get_agency_spending", { agency_code: "040", fiscal_year: "2025" });
    assert.equal(a.json.records[0].check_amount, "9007199254740.93", "no cent lost to floating point");
    assert.equal(a.json.records[0].contract_id, "");
    assert.equal(a.json.agency_code, "040");
    assert.equal(calls.length, 0);
  });
});

test("each filter gives exactly the rows it should", async () => {
  const N = { "Department of Education": "040", "Police Department": "056" };
  const oath = (r) => r.Agency.startsWith("Office of Administrative Trials");
  const cases = [
    [{ fiscal_year: "2025" }, (r) => r["Fiscal year"] === "2025"],
    [{ fiscal_year: "2012", agency_code: "820" }, oath], // one code, two spellings
    [{ fiscal_year: "2025", agency_code: "040" }, (r) => r["Fiscal year"] === "2025" && N[r.Agency] === "040"],
    [{ fiscal_year: "2025", payee_name: "aCmE" }, (r) => /acme/i.test(r["Payee Name"]) && r["Fiscal year"] === "2025"],
    [{ fiscal_year: "2025", payee_name: "100%" }, (r) => r["Payee Name"].includes("100%")],
    [{ fiscal_year: "2025", payee_name: "_CME" }, () => false], // no wildcards
    [{ fiscal_year: "2025", payee_name: "o'brien & 100% \"sons\"" }, (r) => r["Payee Name"].startsWith("O'B")],
    [{ fiscal_year: "2025", payee_name: "') or 1=1 --" }, () => false],
    [{ fiscal_year: "2025", contract_id: "CT105620250000001" }, (r) => r["Contract ID"] === "CT105620250000001" && r["Fiscal year"] === "2025"],
    [{ issue_date_from: "2024-02-29", issue_date_to: "2024-08-16" }, (r) => r["Issue Date"] >= "2024-02-29" && r["Issue Date"] <= "2024-08-16"],
    [{ fiscal_year: "2025", issue_date_from: "2024-09-01" }, (r) => r["Issue Date"] >= "2024-09-01"], // the API refuses this pair
    [{ fiscal_year: "2025", amount_min: 0.1, amount_max: 100 }, (r) => +r["Check Amount"] >= 0.1 && +r["Check Amount"] <= 100 && r["Fiscal year"] === "2025"],
    [{ fiscal_year: "2025", amount_min: -100 }, (r) => +r["Check Amount"] <= 99999999999 && r["Fiscal year"] === "2025"],
    [{ fiscal_year: "2025", spending_category: "p" }, (r) => r["Spending Category"] === "Payroll"],
    [{ fiscal_year: "2012", spending_category: "ta" }, (r) => r["Spending Category"] === "Trust & Agency"],
    [{ fiscal_year: "2025", expense_category: "1000", mwbe_category: "2" }, (r) => r["M/WBE Category"] === "Black American"],
  ];
  await withTools(local(), async ({ ask, calls }) => {
    for (const [args, want] of cases) {
      const r = await ask("search_spending", args);
      assert.equal(r.error, false, r.text);
      const amounts = (l) => [...l].sort();
      assert.deepEqual(amounts(r.json.records.map((x) => x.check_amount)), amounts(ROWS.filter(want).map((x) => x["Check Amount"])), JSON.stringify(args));
      assert.equal(r.json.total_records, ROWS.filter(want).length);
    }
    assert.equal(calls.length, 0);
  });
});

test("pages do not overlap or skip, even when records are exact copies", async () => {
  const d = newDir();
  try {
    build(d, { rows: Array.from({ length: 57 }, (_, i) => row({ "Document ID": i < 40 ? "same" : `d${i}` })) });
    await withTools(local(d), async ({ ask }) => {
      const seen = [];
      for (let page = 1; page <= 6; page++) {
        const r = await ask("search_spending", { fiscal_year: "2025", page, page_size: 10 });
        assert.equal(r.json.total_records, 57);
        assert.equal(r.json.has_more, page < 6);
        seen.push(...r.json.records.map((x) => x.document_id));
      }
      assert.equal(seen.length, 57);
      assert.equal(seen.filter((x) => x === "same").length, 40);
      assert.equal(new Set(seen).size, 18);
      const past = await ask("search_spending", { fiscal_year: "2025", page: 9, page_size: 10 });
      assert.match(past.json.showing, /No records on page 9/);
      const none = await ask("search_spending", { fiscal_year: "1999" });
      assert.equal(none.json.showing, "No records match.");
    });
  } finally {
    removeDir(d);
  }
});

test("sum_spending leaves out sub-vendor records, says so, and adds to the cent", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    const all = (await ask("sum_spending", { fiscal_year: "2025" })).json;
    assert.equal(all.total_amount, "9007199254898.55"); // 100 + 100 + 0.10 - 50.25 + 9007199254740.93 + 7.77
    assert.equal(all.checks, 6);
    assert.deepEqual([all.sub_vendor_records_left_out.checks, all.sub_vendor_records_left_out.amount], [1, "70.00"]);
    assert.match(all.answered_by, /downloaded 2026-12-20/);
    assert.equal(all.source.as_of, "2026-12-20");
    assert.match(all.source.changed_by_betanyc.detail, /left out sub-vendor records/);
    assert.ok(!("groups" in all));

    const g = (await ask("sum_spending", { fiscal_year: "2025", group_by: "payee_name", limit: 1 })).json;
    assert.equal(g.groups.length, 1);
    assert.match(g.groups[0].payee_name, /^O'BRIEN/);
    assert.match(g.showing, /Showing 1 of 3 groups, largest first\. The other 2 add up to 157\.62\./);

    const y = (await ask("sum_spending", { group_by: "fiscal_year" })).json;
    assert.deepEqual(y.groups.map((x) => [x.fiscal_year, x.amount, x.checks]), [["2012", "200.00", 2], ["2024", "5.00", 1], ["2025", "9007199254898.55", 6]]);
    assert.equal(y.showing, "Showing all 3 groups.");
    const m = (await ask("sum_spending", { agency_code: "056", group_by: "issue_month", amount_min: -1000 })).json;
    assert.deepEqual(m.groups.map((x) => [x.issue_month, x.amount]), [["2024-08", "200.00"], ["2024-09", "-50.25"], ["2025-06", "0.10"]]);
    const none = (await ask("sum_spending", { payee_name: "nobody", group_by: "agency" })).json;
    assert.deepEqual([none.total_amount, none.checks, none.groups], ["0.00", 0, []]);
    assert.equal(calls.length, 0);
  });
});

test("live=true asks the live API, and the answer says it is live", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    const r = await ask("search_spending", { fiscal_year: "2025", live: true, page_size: 20000 });
    assert.equal(calls.length, 1);
    assert.equal(r.json.records[0].agency, "LIVE");
    assert.equal(r.json.source.as_of_kind, "retrieved");
    assert.equal(r.json.source.source, "Checkbook NYC API");
  });
});

test("a code the copy cannot look up goes to the live API and says so; it is never 'no records'", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    const r = await ask("search_spending", { fiscal_year: "2025", agency_code: "826" });
    assert.equal(calls.length, 1);
    assert.match(r.json.answered_by, /live API: BetaNYC's copy cannot look up agency code 826/);
    assert.equal(r.json.source.as_of_kind, "retrieved");
    assert.match((await ask("search_spending", { fiscal_year: "2025", mwbe_category: "4" })).json.answered_by, /M\/WBE category code 4/);
    const s = await ask("sum_spending", { agency_code: "826" });
    assert.equal(s.error, true);
    assert.match(s.text, /group_by="agency"/);
    assert.equal(calls.length, 2, "a sum never asks the live API");
  });
});

test("no usable copy: the live API answers and says so; sum_spending explains", async () => {
  await withTools(local("/nonexistent/ck"), async ({ ask, calls }) => {
    const r = await ask("search_spending", { fiscal_year: "2025", page_size: 5000 });
    assert.equal(r.error, false, r.text);
    assert.equal(calls.length, 1);
    assert.match(r.json.answered_by, /BetaNYC's copy of the spending data is not available on this server right now/);
    const s = await ask("sum_spending", { fiscal_year: "2025" });
    assert.equal(s.error, true);
    assert.match(s.text, /not available on this server right now/);
    assert.doesNotMatch(s.text + r.text, /nonexistent/, "no file path in an answer");
  });
});

test("busy, too big and too slow are plain errors, and never a request to Checkbook NYC", async () => {
  for (const [problem, words] of [["busy", /Try again in a minute/], ["too-big", /too big/], ["too-slow", /took too long/]]) {
    const l = local();
    await l.store.table("spending");
    l.store.read = async () => {
      throw new LocalStoreError(problem, "x");
    };
    await withTools(l, async ({ ask, calls }) => {
      for (const tool of ["search_spending", "sum_spending"]) {
        const r = await ask(tool, { fiscal_year: "2025" });
        assert.equal(r.error, true);
        assert.match(r.text, words);
      }
      assert.equal(calls.length, 0);
    });
  }
});

test("wrong input is refused with what to send: page size, year, dates, amounts", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    for (const [args, words] of [
      [{ fiscal_year: "2025", page_size: 1001 }, /at most 1,000 from BetaNYC's copy/],
      [{ fiscal_year: "FY25" }, /4-digit year/],
      [{ issue_date_from: "2025-02-30" }, /not a real date/],
      [{ issue_date_from: "2025-02-01", issue_date_to: "soon" }, /not a real date/],
      [{ fiscal_year: "2025", amount_min: 1e20 }, /ordinary dollar amounts/],
      [{ agency_code: "056" }, /Either fiscal_year or issue_date_from is required/],
    ]) {
      const r = await ask("search_spending", args);
      assert.equal(r.error, true, JSON.stringify(args));
      assert.match(r.text, words);
    }
    assert.equal(calls.length, 0);
  });
});

test("past 14 days the answer says the copy is old and offers the live API", () => {
  const t = { name: "spending", file: "x.parquet", rows: 1, dataDate: "2026-12-01", sha256: "" };
  assert.doesNotMatch(aboutCopy(t, "LIVE.", new Date("2026-12-15T23:00:00Z")), /old/);
  assert.equal(aboutCopy(t, "LIVE.", new Date("2026-12-16T01:00:00Z")), "This copy is old: BetaNYC downloaded it from Checkbook NYC on 2026-12-01, 15 days ago, so newer checks are missing. LIVE.");
});

test("about_data gives the copy's date, or says there is no copy on this server", async () => {
  await withTools(local(), async ({ ask, client }) => {
    await ask("search_spending", { fiscal_year: "2025" });
    const s = (await client.callTool({ name: "about_data", arguments: { topic: "sum_spending" } })).structuredContent.sources;
    assert.deepEqual(s.map((x) => [x.topic, x.as_of]), [["spending-copy", "2026-12-20"]]);
  });
  await withTools(undefined, async ({ client }) => {
    const s = (await client.callTool({ name: "about_data", arguments: { topic: "spending-copy" } })).structuredContent.sources;
    assert.match(s[0].as_of, /^not available on this server/);
  });
});

test("the tool list with a copy stays small", async () => {
  // Measured 2026-12-26: about 27,000 characters, about 3,000 more than without a copy.
  await withTools(local(), async ({ client }) => {
    const size = toolListSize((await client.listTools()).tools, SERVER_INSTRUCTIONS);
    assert.ok(size <= 27_500, `${size} characters`);
  });
});

test("the build script refuses an agency name nobody has looked at, a bad value and a wrong row count, and keeps the copy in use", () => {
  const d = newDir();
  try {
    const first = build(d);
    for (const o of [{ rows: [row({ Agency: "Department of Surprises" })] }, { rows: [row({ "Check Amount": "ten" })] }, { rows: [row({ "Issue Date": "never" })] }, { args: ["--expect-rows", "11"] }, { date: "2026-13-01" }]) {
      assert.throws(() => build(d, o), undefined, JSON.stringify(o).slice(0, 80));
    }
    assert.deepEqual(build(d), first, "the same input gives the same file; the failed runs changed nothing");
  } finally {
    removeDir(d);
  }
});
