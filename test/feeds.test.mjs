// #93: the script that asks Checkbook NYC for the weekly files. A pretend site: nothing here reaches the real one.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { main, readForm, words } from "../scripts/local-data/feeds.mjs";
import { REQUESTS, requestsOn } from "../scripts/local-data/requests.mjs";
import { newDir, removeDir, row, toCsv as spendingCsv } from "./helpers/local-data.mjs";
import { budget, city, edc, nycedcCheck, nycha, nychaBudget, nychaCheck, nychaRevenue, pending, revenue, toCsv } from "./helpers/local-tables.mjs";

const DAY = "2026-12-28";
const base = newDir();
after(() => removeDir(base));
let n = 0;
const dirs = () => { const d = join(base, `case${n++}`); mkdirSync(d); return [join(d, "saved"), join(d, "work")]; };
const readJson = (...p) => JSON.parse(readFileSync(join(...p), "utf8"));

const ROWS = {
  spending: (y) => [row({ "Fiscal year": String(y) })], "spending-nycha": (y) => [nychaCheck({ Year: String(y) })], "spending-nycedc": () => [nycedcCheck()],
  contracts: () => [city()], "contracts-pending": () => [pending()], "contracts-nycha": () => [nycha("Agreement")], "contracts-nycedc": () => [edc()],
  budget: (y) => [budget({ Year: String(y) })], "budget-nycha": (y) => [nychaBudget({ Year: String(y) })],
  revenue: (y) => [revenue({ "Budget Fiscal Year": String(y) })], "revenue-nycha": (y) => [nychaRevenue({ "Budget Fiscal Year": String(y) })],
};
const csvOf = (table, year) => (table === "spending" ? spendingCsv(ROWS.spending(year)) : toCsv(table, ROWS[table](year)));

const NYCHA = "NEW YORK CITY HOUSING AUTHORITY[996]", EDC = "NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION[z81]", ALL = "Agency: Citywide (All Agencies)";
const years = (from, to, p = "") => Array.from({ length: to - from + 1 }, (_, i) => p + (to - i));
/** The pretend site's second page: per kind the lists of years and columns, and what its summary says for a table. */
const KINDS = {
  spending: { lists: { year: ["0", ...years(2010, 2027, "FY")], nycha_year: ["0", ...years(2010, 2026, "FY")] }, columns: { checkbook: ["spending", "column_select"], checkbook_nycha: ["spending-nycha", "nycha_column_select"], checkbook_oge: ["spending-nycedc", "oge_column_select"] } },
  contracts: { lists: { df_contract_status: ["registered", "pending"], category: ["all", "expense", "revenue"], year: ["0", "FY2027"] }, columns: { checkbook: ["contracts", "column_select_all"], pending: ["contracts-pending", "column_select_pending_all"], checkbook_nycha: ["contracts-nycha", "column_select_nycha"], checkbook_oge: ["contracts-nycedc", "column_select_oge_expense"] }, more: ["Year"] },
  budget: { lists: { fiscal_year: years(2011, 2027), nycha_fiscal_year: years(2018, 2026) }, columns: { checkbook: ["budget", "column_select_expense"], checkbook_nycha: ["budget-nycha", "nycha_column_select"] } },
  revenue: { lists: { budget_fiscal_year: years(2011, 2027), nycha_budget_year: years(2018, 2026) }, columns: { checkbook: ["revenue", "column_select"], checkbook_nycha: ["revenue-nycha", "nycha_column_select"] } },
};
const SUMMARY = {
  spending: (q) => `${ALL} Spending Category: Total Spending Year: ${q.year.replace("FY", "FY ")}`, "spending-nycha": (q) => `Other Government Entity: ${NYCHA} Spending Category: Total Spending Purchase Order Type: All Year: ${q.nycha_year.replace("FY", "FY ")}`,
  "spending-nycedc": () => `Other Government Entity: ${EDC} Spending Category: Total Spending Year: All Years`,
  contracts: (q) => `Status: registered Category: ${q.category} ${ALL} Year: All Years`, "contracts-pending": () => `Status: pending Category: all ${ALL}`,
  "contracts-nycha": (q) => `Purchase Order Type: All Other Government Entities: ${q.agency} Year: All Years`, "contracts-nycedc": (q) => `Status: registered Other Government Entities: ${EDC} Category: ${q.category} Year: All Years`,
  budget: (q) => `${ALL} Year: ${q.fiscal_year}`, "budget-nycha": (q) => `Other Government Entity: ${NYCHA} Year: ${q.nycha_fiscal_year}`,
  revenue: (q) => `Budget Fiscal Year: ${q.budget_fiscal_year} ${ALL} Revenue Category: All Revenue Categories Fiscal Year: All Fiscal Years Funding Class: All Funding Classes Fund Class: General Fund [001]`,
  "revenue-nycha": (q) => `Other Government Entity: ${NYCHA} Budget Fiscal Year: ${q.nycha_budget_year}`,
};
const tag = (name, id, value) => `<input data-drupal-selector="x" type="submit" id="${id}" name="${name}" value="${value}" class="b" />`;
const pageOf = (inner) => `<html><script src="/_Incapsula_Resource?x=1"></script><main id="m"><form id="checkbook-smart-search-form"><input name="search_box" /><input type="hidden" name="form_id" value="other"></form><form id="checkbook-datafeeds-form" method="post">${inner}<input type="hidden" name="form_build_id" value="form-${++n}" /><input type="hidden" name="form_id" value="checkbook_datafeeds_form" /></form></main></html>`;

/** The site. `queued`: ids it makes later. `ready`: whether those are made. `change(html, step, id)` spoils a page; `reply(step, id)` replaces it. */
function site({ queued = () => false, ready = () => true, change = (h) => h, reply = () => undefined, rows = (x) => x, lists = {} } = {}) {
  const calls = [];
  const codes = new Map();
  let last; // what the form in hand is for
  const html = (h, step) => new Response(change(h, step, last?.id), { headers: { "content-type": "text/html; charset=UTF-8" } });
  const csv = ({ table, year }) => { const t = csvOf(table, year); return new Response(t, { headers: { "content-type": "text/csv; utf-8", "content-length": String(Buffer.byteLength(t)) } }); };
  async function fetch(url, init) {
    const { pathname, searchParams } = new URL(url);
    assert.equal(new URL(url).host, "www.checkbooknyc.com");
    assert.equal(init.redirect, "manual");
    assert.match(init.headers["User-Agent"], /^betanyc-checkbook-mcp\/\d+\.\d+\.\d+ \(github\.com\/BetaNYC\/nyc-checkbook-mcp\)$/);
    assert.deepEqual(Object.keys(init.headers), ["User-Agent"], "nothing else, and no cookie");
    const q = init.body ? Object.fromEntries(init.body) : {};
    const step = pathname.startsWith("/sites/") ? "file" : pathname === "/track-data-feed" ? "track" : !init.body ? "start" : q.op === "Next" ? "kind" : q.op === "Submit" ? "summary" : q.op === "Confirm" ? "confirm" : "download";
    calls.push({ step, q, id: last?.id });
    const other = reply(step, last?.id);
    if (other) return other;
    if (step === "start") return html(pageOf(`${["budget", "revenue", "spending", "contracts", "payroll"].map((t) => `<input type="radio" name="type" value="${t}"${t === "spending" ? ' checked="checked"' : ""} />`).join("")}<input type="radio" name="format" value="csv" checked /><input type="radio" name="format" value="xml" />${tag("op", "edit-next", "Next")}`), step);
    if (step === "kind") {
      const k = KINDS[q.type];
      last = { type: q.type };
      const select = (name, options, more = "") => `<select name="${name}"${more}>${options.map((o) => `<option value="${o.replaceAll("&", "&amp;")}">${o}</option>`).join("")}</select>`;
      return html(pageOf([
        ...["checkbook", "checkbook_oge", "checkbook_nycha"].filter((d) => k.columns[d]).map((d) => `<input type="radio" name="datafeeds-${q.type}-domain-filter" value="${d}" ${d === "checkbook" ? "checked" : ""}>`),
        ...Object.entries({ ...k.lists, ...lists }).filter(([name]) => k.lists[name]).map(([name, o]) => select(name, o)),
        ...Object.values(k.columns).map(([table, name]) => select(`${name}[]`, [...REQUESTS[table].columns, ...(k.more ?? [])], " multiple")),
        '<input type="hidden" name="hidden_multiple_value" value="" /><input type="text" name="off" disabled value="1">', tag("prev", "edit-prev", "Previous"), tag("op", `edit-feeds-${q.type}-next`, "Submit"),
      ].join("")), step);
    }
    if (step === "summary") {
      const domain = q[`datafeeds-${last.type}-domain-filter`];
      const [table] = KINDS[last.type].columns[q.df_contract_status === "pending" ? "pending" : domain];
      const year = Number(/\d{4}/.exec({ spending: q.year, "spending-nycha": q.nycha_year, budget: q.fiscal_year, "budget-nycha": q.nycha_fiscal_year, revenue: q.budget_fiscal_year, "revenue-nycha": q.nycha_budget_year }[table] ?? "")?.[0]) || undefined;
      last = { table, year, id: year ? `${table}-${year}` : table };
      const columns = REQUESTS[table].columns;
      assert.equal(q.hidden_multiple_value, columns.map((c) => `|${c}|`).join(""), "as the page's own script writes it");
      assert.ok(!("off" in q));
      const count = rows(ROWS[table](year).length, last.id);
      const late = queued(last.id);
      return html(pageOf(`<h2>Search Criteria</h2><p>Type of Data: ${last.table.split("-")[0].replace(/^./, (c) => c.toUpperCase())}</p> Type of File: csv ${SUMMARY[table](q)} ${late ? `Please note this request has ${count} transactions. It will be queued.` : `There are ${count} records for the selected filter criteria.`} ${tag("op", late ? "edit-confirm" : "edit-download", late ? "Confirm" : "Download Data")}`), step);
    }
    if (step === "confirm") {
      const code = `CODE${String(codes.size).padStart(6, "0")}`;
      codes.set(code, last);
      return html(`<main>Your request was received. Use the tracking number ${code} in this page to follow it.</main>`, step);
    }
    if (step === "download") return csv(last);
    if (step === "track") {
      const code = searchParams.get("code");
      const it = codes.get(code);
      return html(`<main>Tracking Number: ${code} Status: ${ready(it.id) ? `<a href="/sites/default/files/datafeeds/x/2026-12-28/${code}.csv">here</a>` : "in line"}</main>`, step);
    }
    return csv(codes.get(/(CODE\d+)\.csv$/.exec(pathname)[1]));
  }
  return { fetch, calls, steps: () => calls.map((c) => c.step) };
}
const go = async (s, today, ...args) => {
  const waits = [];
  const line = await main(args, { today, fetch: s.fetch, wait: async (ms) => void waits.push(ms), note: () => {} });
  return { line, waits };
};

test("a week: every file is asked for once, slowly, one after the other, and filed", async () => {
  const [saved, work] = dirs();
  const weekly = requestsOn(DAY).filter((r) => r.weekly).map((r) => r.id);
  const s = site({ queued: (id) => /^(spending-20|contracts$|contracts-nycha)/.test(id) });
  const one = await go(s, DAY, saved, work, ...weekly.flatMap((id) => ["--only", id]));
  assert.equal(one.line, "WAITING (13 filed; 4 being made; 0 still to ask for)");
  assert.equal(one.waits.length, s.calls.length - 1);
  assert.ok(one.waits.every((ms) => ms === 5000));
  assert.deepEqual(s.steps().filter((x) => x === "confirm").length, 4);
  // The next hour: they are picked up, and nothing is asked for a second time.
  s.calls.length = 0;
  assert.equal((await go(s, DAY, saved, work, ...weekly.flatMap((id) => ["--only", id]))).line, "OK (4 filed)");
  assert.deepEqual(s.steps(), Array(4).fill(["track", "file"]).flat());
  for (const id of weekly) assert.equal(readJson(saved, id, DAY, "download.json").rows, 1, id);
  assert.deepEqual(readdirSync(work).sort(), ["asked.json", "waiting.json"], "no second copy stays");
  assert.deepEqual(readJson(work, "waiting.json"), []);
});

test("without --only it asks for what is due, --max at a time, and sends nothing when nothing is", async () => {
  const [saved, work] = dirs();
  const s = site();
  const all = requestsOn(DAY).length;
  assert.equal((await go(s, DAY, saved, work, "--max", "2")).line, `WAITING (2 filed; 0 being made; ${all - 2} still to ask for)`);
  assert.equal((await go(s, DAY, saved, work, "--max", "500")).line, `OK (${all - 2} filed)`);
  s.calls.length = 0;
  assert.equal((await go(s, DAY, saved, work)).line, "none due");
  assert.equal(s.calls.length, 0);
});

test("files are made in turn: when the first is not ready the others are not looked for", async () => {
  const [saved, work] = dirs();
  let ready = false;
  const s = site({ queued: () => true, ready: () => ready });
  const args = [saved, work, "--only", "budget-2027", "--only", "budget-2026"];
  assert.match((await go(s, DAY, ...args)).line, /^WAITING \(0 filed; 2 being made/);
  s.calls.length = 0;
  assert.match((await go(s, DAY, ...args)).line, /^WAITING/);
  assert.deepEqual(s.steps(), ["track"]);
  // The day the file counts from is the day it was asked for.
  ready = true;
  assert.equal((await go(s, "2026-12-29", saved, work, "--only", "contracts-nycedc")).line, "WAITING (2 filed; 1 being made; 0 still to ask for)");
  assert.ok(existsSync(join(saved, "budget-2027", DAY)));
});

test("a file that never comes is given up after a week, and said", async () => {
  const [saved, work] = dirs();
  const s = site({ queued: () => true, ready: () => false });
  await go(s, DAY, saved, work, "--only", "budget-2027");
  assert.match((await go(s, "2027-01-04", saved, work, "--only", "budget-2027")).line, /^FAIL \(budget-2027 was asked for on 2026-12-28 and never came\)$/);
  assert.deepEqual(readJson(work, "waiting.json"), []);
});

test("a no stops everything, in this run and the next, until a person moves the note away", async () => {
  const no = {
    403: () => new Response("Request unsuccessful. Incapsula incident ID: 116-19", { status: 403 }),
    429: () => new Response("", { status: 429 }),
    redirect: () => new Response("", { status: 302, headers: { location: "/x" } }),
    "a guard page with another status": () => new Response("<main>Incapsula incident ID: 12345</main>", { status: 503 }),
    "a guard page that looks real": () => new Response("<main>Incapsula incident ID: 12345</main>"),
    "a bot check with another status": () => new Response('<html><script src="/_Incapsula_Resource?a"></script></html>', { status: 503 }),
    "a guard page with another status and a main part": () => new Response('<script src="/_Incapsula_Resource?a"></script><main>Verify you are human</main>', { status: 503 }),
    "a page that is not the site's own": () => new Response("<html><body>Access Denied</body></html>"),
    "bot check": () => new Response('<html><script src="/_Incapsula_Resource?a"></script></html>', { status: 200 }),
  };
  for (const [name, make] of Object.entries(no)) for (const step of ["start", "summary", "confirm", "track", "file"]) {
    const [saved, work] = dirs();
    let on = true;
    const s = site({ queued: () => true, reply: (x) => (on && x === step ? make() : undefined) });
    const args = [saved, work, "--only", "budget-2027", "--only", "budget-2026"];
    const first = await go(s, DAY, ...args);
    const { line } = /^WAITING/.test(first.line) ? await go(s, DAY, ...args) : first;
    assert.match(line, /^STOPPED \([^,()]*nothing more is sent until a person has looked\)$/, `${name} at ${step}: ${line}`);
    if (name === "403") assert.match(line, /HTTP 403 and the incident ID 116-19/);
    assert.equal(s.calls.at(-1).step, step, "that was the last call");
    on = false;
    s.calls.length = 0;
    assert.match((await go(s, "2026-12-29", ...args)).line, /^STOPPED \(since /);
    assert.equal(s.calls.length, 0);
    renameSync(join(work, "stopped.json"), join(work, "seen.json"));
    assert.match((await go(s, "2026-12-29", ...args)).line, /^(OK|WAITING)/);
  }
});

test("when the stop cannot be written down, the next run still sends nothing", async () => {
  const [saved, work] = dirs();
  mkdirSync(join(work, "stopped.json.new"), { recursive: true });
  const s = site({ reply: () => new Response("", { status: 429 }) });
  assert.match((await go(s, DAY, saved, work, "--only", "budget-2027")).line, /^FAIL/);
  assert.match((await go(s, "2026-12-29", saved, work, "--only", "budget-2027")).line, /^FAIL \(another run is going or was killed/);
  assert.equal(s.calls.length, 1);
});

test("a file the site lost holds up no other, and is asked for again the next day", async () => {
  const [saved, work] = dirs();
  const s = site({ queued: () => true, change: (h, step) => (step === "track" ? h.replace("CODE000000", "none") : h) });
  await go(s, DAY, saved, work, "--only", "spending-2027", "--only", "contracts");
  assert.match((await go(s, DAY, saved, work)).line, /^FAIL \(the tracking page is not about spending-2027\)$/);
  assert.ok(existsSync(join(saved, "contracts", DAY)));
  assert.deepEqual(readJson(work, "waiting.json").map((w) => w.id), ["spending-2027"]);
  await go(s, "2026-12-29", saved, work, "--only", "spending-2027");
  assert.deepEqual(readJson(work, "waiting.json"), []);
  s.calls.length = 0;
  assert.match((await go(s, "2026-12-29", saved, work, "--only", "spending-2027")).line, /1 being made/);
});

test("after one file that is not right no other is asked for", async () => {
  for (const wrong of [5, 0]) {
    const [saved, work] = dirs();
    const ids = ["contracts-nycedc", "contracts-pending", "spending-nycedc"].flatMap((id) => ["--only", id]);
    const s = site({ rows: () => wrong });
    assert.match((await go(s, DAY, saved, work, ...ids)).line, /^FAIL/);
    assert.equal(s.steps().filter((x) => x === "start").length, 1);
  }
});

test("a longer tracking number is another one", async () => {
  const [saved, work] = dirs();
  const s = site({ queued: () => true, change: (h, step) => (step === "track" ? h.replace(/Number: CODE(\d+)/, "Number: CODE$15") : h) });
  await go(s, DAY, saved, work, "--only", "contracts");
  assert.match((await go(s, DAY, saved, work, "--only", "contracts")).line, /the tracking page is not about contracts/);
});

test("the file of another request is never taken, and an id named twice is asked for once", async () => {
  const [saved, work] = dirs();
  const s = site({ queued: () => true, change: (h, step) => (step === "track" ? h.replace("Tracking Number: CODE000000", "Search: CODE000000 Tracking Number: OTHER12345") : h) });
  const args = [saved, work, "--only", "contracts", "--only", "contracts"];
  assert.match((await go(s, DAY, ...args)).line, /1 being made/);
  assert.equal(s.steps().filter((x) => x === "confirm").length, 1);
  assert.match((await go(s, DAY, ...args)).line, /^FAIL \(the tracking page is not about contracts\)$/);
  assert.equal(readJson(work, "waiting.json").length, 1, "it is looked for again");
});

test("an older year that is gone from the list is not filed as empty", async () => {
  const [saved, work] = dirs();
  for (const [year, day] of [[["0", "FY2027"], DAY], [["0", "FY2018"], "2026-12-29"]]) assert.match((await go(site({ lists: { year } }), day, saved, work, "--only", "spending-2019")).line, /^FAIL \(spending-2019 - the form for spending-2019 does not offer 2019\)$/);
});

test("a form or a summary this version does not know is not confirmed, and not tried again that day", async () => {
  const spoil = {
    "a lost column": [(h, step) => (step === "kind" ? h.replaceAll('<option value="Modified">Modified</option>', "") : h), /columns of budget-2027 changed\. Lost - Modified\. New - none/],
    "a new column": [(h, step) => (step === "kind" ? h.replaceAll('<option value="Modified">', '<option value="Extra">Extra</option><option value="Modified">') : h), /New - Extra/],
    "another year": [(h, step) => (step === "summary" ? h.replace("Year: 2027", "Year: 2026") : h), /understood something else for budget-2027/],
    "a filter nobody chose": [(h, step) => (step === "summary" ? h.replace("Year: 2027", "Department: X Year: 2027") : h), /understood something else/],
    "no form": [(h, step) => (step === "start" ? h.replaceAll("checkbook_datafeeds_form", "y") : h), /form is not on the page/],
    "no kind": [(h, step) => (step === "start" ? h.replace('value="budget"', 'value="b"') : h), /does not offer budget/],
    "no field for the year": [(h, step) => (step === "kind" ? h.replaceAll('"fiscal_year"', '"fy"') : h), /has no fiscal_year/],
    "no tracking number": [(h, step) => (step === "confirm" ? "<main>Thank you</main>" : h), /no tracking number/],
  };
  for (const [name, [change, why]] of Object.entries(spoil)) {
    const [saved, work] = dirs();
    const s = site({ change, queued: () => true });
    const args = [saved, work, "--only", "budget-2027", "--only", "budget-2026"];
    const { line } = await go(s, DAY, ...args);
    assert.match(line, /^FAIL \([^,()]*\)$/);
    assert.match(line, why, name);
    assert.equal(s.steps().filter((x) => x === "start").length, 1, "not tried for the next file");
    assert.equal(s.steps().includes("confirm"), name === "no tracking number");
    s.calls.length = 0;
    await go(s, DAY, saved, work, "--only", "budget-2027");
    assert.equal(s.calls.length, 0, "once a day");
  }
});

test("a file with another count than the site said is kept aside and not filed", async () => {
  const [saved, work] = dirs();
  const s = site({ rows: (x, id) => (id === "budget-2027" ? 5 : x) });
  assert.match((await go(s, DAY, saved, work, "--only", "budget-2027")).line, /^FAIL \(budget-2027 - FAIL the download has 1 records and the site said 5\)$/);
  assert.equal(readdirSync(join(work, "problems")).length, 1);
  assert.deepEqual(readdirSync(join(saved, "budget-2027")), []);
});

test("a year the site does not have yet is filed as empty, and one it had before is a failure", async () => {
  const day = "2027-01-05";
  for (const s of [site(), site({ lists: { nycha_fiscal_year: years(2018, 2027) }, rows: () => 0 })]) {
    const [saved, work] = dirs();
    assert.equal((await go(s, day, saved, work, "--only", "budget-nycha-2027")).line, "OK (1 filed)");
    assert.equal(readJson(saved, "budget-nycha-2027", day, "download.json").rows, 0);
  }
  const [saved, work] = dirs();
  assert.equal((await go(site(), DAY, saved, work, "--only", "budget-2027")).line, "OK (1 filed)");
  assert.match((await go(site({ rows: () => 0 }), day, saved, work, "--only", "budget-2027")).line, /has nothing for budget-2027 and had before/);
  assert.match((await go(site({ rows: () => 0 }), day, saved, work, "--only", "contracts")).line, /has nothing for contracts/);
});

test("an answer that breaks off, or an error of the site, fails and is not a stop", async () => {
  const [saved, work] = dirs();
  assert.match((await go(site({ reply: () => new Response("", { status: 503 }) }), DAY, saved, work, "--only", "budget-2027")).line, /^FAIL \(budget-2027 - GET \/data-feeds was answered with HTTP 503\)$/);
  assert.match((await go({ fetch: async () => { throw new TypeError("x"); } }, DAY, saved, work, "--only", "budget-2026")).line, /got no answer TypeError/);
  assert.ok(!existsSync(join(work, "stopped.json")));
  const short = site({ reply: (step) => (step === "download" ? new Response("a", { headers: { "content-type": "text/csv", "content-length": "9" } }) : undefined) });
  const page = site({ reply: (step) => (step === "download" ? new Response("\n<html><main>Sorry</main></html>") : undefined) });
  assert.match((await go(page, DAY, saved, work, "--only", "budget-nycha-2025")).line, /gave a page and not a file/);
  assert.match((await go(short, DAY, saved, work, "--only", "budget-nycha-2026")).line, /gave 1 bytes of 9/);
});

test("one run at a time, and one that was killed is seen", async () => {
  const [saved, work] = dirs();
  mkdirSync(join(work, ".running"), { recursive: true });
  const s = site();
  assert.match((await go(s, DAY, saved, work)).line, /^FAIL \(another run is going or was killed/);
  assert.equal(s.calls.length, 0);
  assert.ok(existsSync(join(work, ".running")), "it is not this run's to remove");
  assert.match((await go(s, DAY, saved)).line, /^FAIL \(use it as/);
});

test("the form is read as a browser sends it, and words leave out scripts", () => {
  const f = readForm(pageOf('<select name="a"><option value="1">x<option value="2" selected>y</select><select name="b"><option>P &amp; Q</option></select><select name="c" multiple><option value="z"></select><input type="checkbox" name="d" value="1"><input type="text" name="e" />'));
  assert.deepEqual({ ...f.fields, form_build_id: 0 }, { a: "2", b: "P & Q", e: "", form_build_id: 0, form_id: "checkbook_datafeeds_form" });
  assert.deepEqual(f.options.c, ["z"]);
  assert.equal(words("<main>a<script>b</script>&nbsp;<b>c</b></main>"), "a c");
});
