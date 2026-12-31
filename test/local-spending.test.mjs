// #32: spending answers from BetaNYC's local copy, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";
import { SERVER_INSTRUCTIONS } from "../dist/betanyc.js";
import { toolListSize } from "../dist/betanyc-tools.js";
import { LocalStore, LocalStoreError } from "../dist/local-store.js";
import { aboutCopy, localSpendingFromEnv, LocalSpending, SPENDING_TABLE } from "../dist/local-spending.js";
import { build, newDir, removeDir, ROWS, row, writeCurrent } from "./helpers/local-data.mjs";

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
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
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
      source: "Checkbook NYC data feeds", publisher: "Office of the New York City Comptroller", source_url: "https://www.checkbooknyc.com/data-feeds",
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
    [{ fiscal_year: "2025", amount_max: 0.1 }, (r) => +r["Check Amount"] >= 0 && +r["Check Amount"] <= 0.1 && r["Fiscal year"] === "2025"],
    [{ fiscal_year: "2025", amount_min: 5.1, amount_max: 7.77 }, (r) => r["Check Amount"] === "7.77"],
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
      const none = await ask("search_spending", { fiscal_year: "2025", payee_name: "nobody" });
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
      [{ fiscal_year: "2025", amount_min: 100.001, amount_max: 100.002 }, /whole cents/],
      [{ fiscal_year: "2025", amount_min: 1e-7 }, /whole cents/],
      [{ fiscal_year: "2025", amount_min: 5, amount_max: 4 }, /amount_min is more than amount_max/],
      [{ issue_date_from: "2025-02-02", issue_date_to: "2025-02-01" }, /issue_date_from is after/],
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
  const t = { name: "spending", file: "x.parquet", rows: 1, dataDate: "2026-12-01", sha256: "", downloads: 2, facts: [[], [], [], [{ c: 2025, n: "3" }], [{ c: "2025-02", n: "3", d: "2025-02-03" }]] };
  assert.doesNotMatch(aboutCopy(t, "LIVE.", new Date("2026-12-15T23:00:00Z")), /old/);
  assert.match(aboutCopy({ ...t, dataDateTo: "2026-12-14" }, "LIVE.", new Date("2026-12-16T01:00:00Z")), /^From BetaNYC's copy/, "by the last download: a refresh keeps older years of an earlier day");
  assert.equal(aboutCopy(t, "LIVE.", new Date("2026-12-16T01:00:00Z")), "This copy is old: BetaNYC downloaded it from Checkbook NYC on 2026-12-01, 15 days ago, so newer checks are missing. It has fiscal year 2025, with checks dated February 2025. LIVE.");
});

test("about_data gives the copy's date, or says there is no copy on this server", async () => {
  await withTools(local(), async ({ ask, client }) => {
    await ask("search_spending", { fiscal_year: "2025" });
    const s = (await client.callTool({ name: "about_data", arguments: { topic: "sum_spending" } })).structuredContent.sources;
    assert.deepEqual(s.slice(0, 1).map((x) => [x.topic, x.as_of]), [["spending-copy", "2026-12-20"]]);
    // sum_spending can also add up NYCEDC's and NYCHA's, where there are copies of those (#81).
    assert.deepEqual(s.slice(1).map((x) => x.topic), ["nycedc-spending-copy", "nycha-spending-copy"]);
  });
  await withTools(undefined, async ({ client }) => {
    const s = (await client.callTool({ name: "about_data", arguments: { topic: "spending-copy" } })).structuredContent.sources;
    assert.match(s[0].as_of, /^not available on this server/);
  });
});

test("the tool list with a copy stays small", async () => {
  // Measured 2026-12-26: about 27,000 characters, about 3,000 more than without a copy.
  // 2026-12-29, #99: search_annual_payroll, about 1,900 more.
  await withTools(local(), async ({ client }) => {
    const size = toolListSize((await client.listTools()).tools, SERVER_INSTRUCTIONS);
    assert.ok(size <= 29_300, `${size} characters`);
  });
});

test("the build script refuses an agency name nobody has looked at, a bad value and a wrong row count, and keeps the copy in use", () => {
  const d = newDir();
  try {
    const first = build(d);
    for (const o of [{ rows: [row({ Agency: "Department of Surprises" })] }, { rows: [row({ "Check Amount": "ten" })] }, { rows: [row({ "Issue Date": "never" })] },
      { rows: [row({ "Check Amount": "10.005" })] }, { rows: [row(), row({ "Check Amount": "" })] }, { rows: [row({ "Sub Vendor": "YES" })] }, { rows: [row({ "Fiscal year": "2024.9" })] },
      { rows: [row({ "M/WBE Category": "Black american" })] }, { rows: [row({ "Spending Category": "Contract" })] }, { downloads: "0" }, { date: "2099-01-01" }, { args: ["--expect-rows", "11"] }, { date: "2026-13-01" }]) {
      assert.throws(() => build(d, o), undefined, JSON.stringify(o).slice(0, 80));
    }
    assert.deepEqual(build(d), first, "the same input gives the same file; the failed runs changed nothing");
  } finally {
    removeDir(d);
  }
});

// ─── Review of #75 ───────────────────────────────────────────────────────────

test("review of #75: an expense code or a year the copy lacks is asked live, never answered as zero", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    const cases = [
      [{ fiscal_year: "2025", expense_category: "999999" }, /no expense category code 999999/],
      [{ fiscal_year: "1999" }, /does not cover fiscal year 1999/],
      [{ issue_date_from: "2015-07-01", issue_date_to: "2016-06-30" }, /does not cover 2015-07-01 to 2016-06-30/],
      [{ issue_date_from: "2026-12-21" }, /does not cover dates after 2025-06-30/],
    ];
    for (const [i, [args, words]] of cases.entries()) {
      const r = await ask("search_spending", args);
      assert.equal(calls.length, i + 1);
      assert.match(r.json.answered_by, /^Checkbook NYC's live API: /);
      assert.match(r.json.answered_by, words);
      const s = await ask("sum_spending", args);
      assert.equal(s.error, true, "never a $0.00 sum");
      assert.match(s.text, words);
    }
    assert.equal(calls.length, cases.length);
  });
});

test("review of #75: the answer says which years the copy has and how many downloads it came from", async () => {
  const d = newDir();
  try {
    build(d, { rows: [...Array.from({ length: 2000 }, () => row()), row({ "Fiscal year": "2110" })], downloads: "1" });
    await withTools(local(d), async ({ ask }) => {
      const r = await ask("sum_spending", {});
      assert.equal(r.json.coverage, "This copy has fiscal year 2025, with checks dated August 2024. Fiscal year 2025 is not complete: it starts in August 2024. A few records carry other years, probably mistyped: 2110.");
      assert.match(r.json.answered_by, /It has fiscal year 2025, with/);
      assert.match(r.text, /a file made from a Checkbook NYC download/);
      assert.match((await ask("search_spending", { fiscal_year: "2025" })).text, /BetaNYC modified this data: made a smaller file from a Checkbook NYC download/);
    });
  } finally {
    removeDir(d);
  }
  await withTools(local(), async ({ ask }) => assert.match((await ask("sum_spending", {})).json.coverage, /^This copy has fiscal years 2012, 2024 to 2025, with checks dated January 2012 to June 2025\./));
  const e = newDir();
  try {
    build(e, { rows: [row(), row({ "Fiscal year": "2027", "Issue Date": "2026-08-01" })] });
    await withTools(local(e), async ({ ask }) => assert.match((await ask("sum_spending", {})).json.coverage, /Fiscal year 2027 was not over when it was downloaded\./));
  } finally {
    removeDir(e);
  }
});

test("review of #75: a canceled search, or one asked while the copy is checked, sends nothing to Checkbook NYC", async () => {
  const l = local(dir, { waitMs: 200 });
  const verify = l.store.verify.bind(l.store);
  let go;
  const gate = new Promise((r) => (go = r));
  l.store.verify = async (...a) => (await gate, verify(...a));
  await withTools(l, async ({ client, ask, calls }) => {
    const stop = new AbortController();
    const gone = assert.rejects(client.callTool({ name: "search_spending", arguments: { fiscal_year: "2025" } }, undefined, { signal: stop.signal }));
    setTimeout(() => stop.abort(), 10);
    await gone;
    const r = await ask("search_spending", { fiscal_year: "2025" });
    assert.equal(r.error, true);
    assert.match(r.text, /still checking its copy/);
    assert.equal(calls.length, 0);
    go();
    while (!l.store.peek("spending")) await new Promise((x) => setTimeout(x, 10));
    assert.equal((await ask("search_spending", { fiscal_year: "2025" })).error, false);
    assert.equal(calls.length, 0);
  });
});

test("a copy of downloads of two days can be asked about a day up to the last one, also in a new month", async () => {
  const d = newDir();
  try {
    const made = build(d, { date: "2026-11-30", rows: [
      ...Array.from({ length: 1500 }, () => row({ "Fiscal year": "2027", "Issue Date": "2026-11-10" })),
      row({ "Fiscal year": "2027", "Issue Date": "2026-12-01", "Check Amount": "7.00" }),
      row({ "Fiscal year": "2027", "Issue Date": "2026-12-03", "Check Amount": "9.00" }),
    ] });
    const on = (day) => ["search_spending", { issue_date_from: day, issue_date_to: day }];
    await withTools(local(d), async ({ ask, calls }) => {
      assert.match((await ask(...on("2026-12-01"))).json.answered_by, /live API/, "one download day: a later day is asked live");
      assert.equal(calls.length, 1);
    });
    writeCurrent(d, { ...made, data_date_to: "2026-12-02" });
    await withTools(local(d), async ({ ask, calls }) => {
      const last = await ask(...on("2026-12-01"));
      assert.equal(last.json.total_records, 1);
      assert.match(last.json.answered_by, /2026-11-30 to 2026-12-02/);
      assert.equal(calls.length, 0);
      assert.match((await ask(...on("2026-12-03"))).json.answered_by, /live API: BetaNYC's copy was downloaded on 2026-11-30 to 2026-12-02, before those dates/);
    });
  } finally {
    removeDir(d);
  }
});

test("second review of #75: checks dated ahead, months before the copy starts, and a stray record's year", async () => {
  const d = newDir();
  try {
    build(d, { date: "2026-12-20", rows: [
      ...Array.from({ length: 1500 }, () => row({ "Fiscal year": "2027", "Issue Date": "2026-12-10" })),
      row({ "Fiscal year": "2010", "Issue Date": "2009-12-31" }),
      ...Array.from({ length: 1500 }, () => row({ "Fiscal year": "2010", "Issue Date": "2010-01-04" })),
      row({ "Fiscal year": "2027", "Issue Date": "2026-12-31", "Check Amount": "9.00" }),
      row({ "Fiscal year": "2028", "Issue Date": "2028-03-30", "Sub Vendor": "Yes" }),
    ] });
    await withTools(local(d), async ({ ask, calls }) => {
      const ahead = await ask("sum_spending", { issue_date_from: "2026-12-31" });
      assert.equal(ahead.json.total_amount, "9.00", "dated after the download, and in the copy");
      assert.match(ahead.json.coverage, /dated January 2010 to December 2026\. Fiscal year 2010 is not complete: it starts in January 2010\. Fiscal year 2027 was not over/);
      assert.match((await ask("search_spending", { issue_date_from: "2026-12-31" })).json.answered_by, /live API: BetaNYC's copy was downloaded on 2026-12-20, before those dates/);
      for (const args of [{ issue_date_from: "2009-07-01", issue_date_to: "2009-11-30" }, { fiscal_year: "2028" }, { issue_date_from: "2028-01-01" }]) {
        const s = await ask("sum_spending", args);
        assert.equal(s.error, true, `${JSON.stringify(args)}: never a $0.00 sum`);
        assert.match((await ask("search_spending", args)).json.answered_by, /live API/);
      }
      assert.equal(calls.length, 4);
    });
  } finally {
    removeDir(d);
  }
});

test("second review of #75: a value that is wrong everywhere is refused, even beside a code the copy lacks", async () => {
  await withTools(local(), async ({ ask, calls }) => {
    const r = await ask("search_spending", { fiscal_year: "2025", expense_category: "999999", amount_min: 10.005 });
    assert.equal(r.error, true);
    assert.match(r.text, /whole cents/);
    assert.equal(calls.length, 0);
  });
});

test("Neon's review of #75: the fiscal year the download fell in counts as covered from its first day", async () => {
  const d = newDir();
  try {
    build(d, { date: "2026-07-01", rows: [...Array.from({ length: 2500 }, () => row({ "Fiscal year": "2026", "Issue Date": "2026-06-10" })), row({ "Fiscal year": "2027", "Issue Date": "2026-07-01", "Check Amount": "3.00" })] });
    await withTools(local(d), async ({ ask }) => {
      assert.equal((await ask("sum_spending", { fiscal_year: "2027" })).json.total_amount, "3.00");
      assert.equal((await ask("sum_spending", { issue_date_from: "2026-07-01" })).json.total_amount, "3.00");
    });
  } finally {
    removeDir(d);
  }
});

test("final review of #75: a value that is wrong everywhere is refused with no usable copy, and with live=true", async () => {
  const empty = newDir();
  try {
    for (const [d, extra] of [[empty, {}], [dir, { live: true }]]) {
      await withTools(local(d), async ({ ask, calls }) => {
        for (const [args, why] of [
          [{ fiscal_year: "2025", expense_category: "999999", amount_min: 10.005 }, /whole cents/],
          [{ fiscal_year: "2025", amount_min: 5, amount_max: 4 }, /more than amount_max/],
          [{ issue_date_from: "2025-02-30" }, /not a real date/],
          [{ issue_date_from: "2025-03-02", issue_date_to: "2025-03-01" }, /Swap them/],
          [{ fiscal_year: "2025", issue_date_to: "1989-12-31" }, /or give both: when left out, issue_date_from is 1990-01-01/],
          [{ issue_date_from: "2100-01-01" }, /or give both: .* issue_date_to is 2099-12-31/],
        ]) {
          const r = await ask("search_spending", { ...args, ...extra });
          assert.equal(r.error, true, JSON.stringify(args));
          assert.match(r.text, why);
        }
        assert.equal(calls.length, 0);
        assert.equal((await ask("search_spending", { fiscal_year: "2025", amount_min: 10.05, ...extra })).error, false);
        assert.equal(calls.length, 1);
      });
    }
  } finally {
    removeDir(empty);
  }
});

test("final review of #75: the coverage does not deny the few records dated outside it, or dated ahead", async () => {
  const d = newDir();
  try {
    build(d, { date: "2026-12-20", rows: [
      ...Array.from({ length: 1500 }, () => row({ "Fiscal year": "2027", "Issue Date": "2026-12-10" })),
      row({ "Fiscal year": "2027", "Issue Date": "2026-12-31" }),
      row({ "Fiscal year": "2027", "Issue Date": "2029-03-30" }),
    ] });
    await withTools(local(d), async ({ ask }) => {
      const { coverage } = (await ask("sum_spending", {})).json;
      assert.match(coverage, /with almost all checks dated December 2026\./);
      assert.match(coverage, /covers checks dated after the download, to 2026-12-31; sums include the ones that match\. A few records are dated outside those months; sums include the ones that match\./);
      const s = (await ask("search_spending", { issue_date_from: "2026-01-01" })).json;
      assert.equal(s.records[0].issue_date, "2029-03-30");
      assert.match(s.answered_by, /almost all checks dated/);
    });
  } finally {
    removeDir(d);
  }
});

test("#76: the app's cancel reaches the copy, on each tool that can answer from it", async () => {
  const l = local();
  await l.store.table("spending");
  let started;
  let stopped;
  l.store.ask = (_name, _make, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => (stopped(), reject(new LocalStoreError("canceled", "canceled"))));
      started();
    });
  await withTools(l, async ({ client, calls }) => {
    for (const name of ["search_spending", "get_agency_spending", "sum_spending"]) {
      const running = new Promise((r) => (started = r));
      const reached = new Promise((r) => (stopped = r));
      const stop = new AbortController();
      const args = { fiscal_year: "2025", ...(name === "get_agency_spending" ? { agency_code: "056" } : {}) };
      const gone = assert.rejects(client.callTool({ name, arguments: args }, undefined, { signal: stop.signal }));
      await running;
      stop.abort();
      await gone;
      await Promise.race([reached, new Promise((_, no) => setTimeout(no, 2000, new Error(`${name}: the cancel did not arrive`)).unref())]);
    }
    assert.equal(calls.length, 0);
  });
});
