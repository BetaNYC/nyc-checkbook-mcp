// #99: the City's yearly payroll from BetaNYC's copy, names included, through the real tools. Every name here is made up. No network.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { agenciesFor, nameWords } from "../dist/local-payroll.js";
import { registerTools } from "../dist/tools.js";
import { TABLES } from "../scripts/local-data/tables.mjs";
import { newDir, removeDir } from "./helpers/local-data.mjs";
import { buildBudgets, buildPayroll, buildTable, pay, PAYROLL, withCopies } from "./helpers/local-tables.mjs";

const TOOL = "search_annual_payroll";
let dir;
before(() => buildPayroll((dir = newDir())));
after(() => removeDir(dir));
const asking = (fn, d = dir) => withCopies(d, ({ ask, ...rest }) => fn({ ...rest, ask: (args = {}) => ask(TOOL, args), other: ask }));
const total = async (ask, args) => (await ask(args)).json?.totals.records;

test("a name: any case, either order, any spaces and signs; whole words unless starts_with", () =>
  asking(async ({ ask, calls }) => {
    for (const [name, n] of [
      ["Pat Sample", 3], ["sample pat", 3], ["SAMPLE,  PAT", 3], ["  pat   q  sample ", 3], ["pat", 3], ["o'test", 3], ["OTEST MADEUP", 3], ["ana maria o’test-madeup", 3], ["Áná madeup", 3], ["maria o test", 0], ["samp", 0], ["XXX", 1], ["nobody", 0],
    ]) assert.equal(await total(ask, { name }), n, name);
    assert.equal(await total(ask, { name: "samp pat", name_match: "starts_with" }), 4, "PAT SAMPLE and PATRICIA SAMPLESON");
    assert.ok((await ask({ name: "samp" })).json.notes.some((x) => /name_match="starts_with"/.test(x)));
    assert.match((await ask({ name: " - " })).text, /at least one letter/);
    assert.match((await ask({ name_match: "words" })).text, /needs a name/);
    assert.equal(calls.length, 0);
  }));

test("each word of a name needs its own word in the record", async () => {
  const d = newDir();
  const named = (last_name, first_name, mid_init = "") => pay({ last_name, first_name, mid_init });
  try {
    buildTable(d, "payroll-annual", [named("LEE", "PAT"), named("LEE", "LEE"), named("LEE-LEE", "PAT"), named("LIN", "PAT"), named("LIN", "LI"), named("LINDEN", "LIAM"), named("LI", "LINUS", "L"), named("LINDEN", "PAT", "L")]);
    await asking(async ({ ask }) => {
      for (const [name, words, starts] of [
        ["Lee", 3, 3], ["Lee Lee", 2, 2], ["lee LEE lee", 0, 0], ["Lee Pat Lee", 1, 1],
        ["Li Lin", 1, 3], ["Lin Li", 1, 3], ["Li Li", 0, 3], ["L Lin", 0, 4], ["L Li Lin", 0, 1], ["Lin Lin", 0, 0], ["Le Lee", 0, 2],
      ]) {
        assert.equal(await total(ask, { name }), words, `${name}: words`);
        assert.equal(await total(ask, { name, name_match: "starts_with" }), starts, `${name}: starts`);
      }
    }, d);
  } finally {
    removeDir(d);
  }
});

test("the server and the build script write a name the same way", async () => {
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const sql = TABLES["payroll-annual"].select.name_key;
  for (const last of ["O'TEST", "O’TEST-MADEUP", "ST. SAMPLE JR.", "  DE  LA  X", "ÉXAMPLE ñ", "A/B,C", "-", ""]) {
    const [r] = (await c.runAndReadAll(`select ${sql} k from (select $1 last_name, 'Pat' first_name, 'Q' mid_init)`, [last])).getRowObjectsJson();
    assert.equal(r.k, ` ${nameWords(`${last} Pat Q`).join(" ")} `, last);
  }
  c.closeSync();
  db.closeSync();
});

test("an agency: its number, any of its names, or words that several have; in years without a number or a name too", () =>
  asking(async ({ ask }) => {
    for (const [agency, n] of [
      ["056", 3], ["56", 3], ["police department", 3], ["NYPD", 3], ["Police", 4], ["CONSUMER AFFAIRS", 3], ["Department of Consumer and Worker Protection", 3], ["consumer and worker protection", 3],
      ["Department of Education", 3], ["040", 3], ["DOE", 3], ["DEPARTMENT OF EDUCATION ADMIN", 1], ["Queens District Attorney", 2], ["904", 2],
    ]) assert.equal(await total(ask, { agency }), n, agency);
    const ed = (await ask({ agency: "Department of Education" })).json;
    assert.deepEqual(ed.agencies_counted.map((a) => a.agency_number).sort(), ["740", "742", "747"]);
    assert.ok(ed.notes.some((x) => /more than one payroll/.test(x)));
    assert.equal((await ask({ agency: "056" })).json.agencies_counted, undefined);
    const r = await ask({ agency: "Ministry of Tests" });
    assert.ok(r.error);
    assert.match(r.text, /no agency "Ministry of Tests"\. Write its name in full or its payroll number/);
  }));

test("the City's short words in agency names: STATEN IS is Staten Island, in any order", () => {
  const facts = [["BOROUGH PRESIDENT-STATEN IS", "14"], ["STATEN ISLAND COMMUNITY BD #1", "491"], ["BOROUGH PRESIDENT-QUEENS", "13"], ["DEPT OF HEALTH/MENTAL HYGIENE", "816"], ["HOUSING PRESERVATION & DVLPMNT", "806"], ["PRESIDENT BOROUGH OF MANHATTAN", "10"]].map(([n, c]) => ({ k: "agency", n, c }));
  const numbers = (asked) => agenciesFor({ facts: [facts] }, asked).map((a) => a.number);
  for (const [asked, want] of [
    ["Staten Island", ["14", "491"]], ["Staten Island Borough President", ["14"]], ["Borough President", ["14", "13", "10"]], ["Manhattan Borough President", ["10"]], ["Staten Island Community Board 1", ["491"]],
    ["Department of Health and Mental Hygiene", ["816"]], ["Department of Housing Preservation and Development", ["806"]], ["New York City Department of Fun", []], ["Department", ["816"]], ["Housing Preservation and Development", ["806"]],
  ]) assert.deepEqual(numbers(asked), want, asked);
});

test("the full name of every agency in the City's file finds that agency, with and without New York City, and no other", () => {
  const { agencies, full_names } = JSON.parse(readFileSync(new URL("./fixtures/payroll-agencies.json", import.meta.url), "utf8"));
  const table = { facts: [agencies.map(([k, n, c]) => ({ k, n, c }))] };
  const numbers = (asked) => agenciesFor(table, asked).map((a) => a.number).sort();
  for (const [borough, base, n] of [["Manhattan", 340, 12], ["Bronx", 380, 12], ["Queens", 430, 14], ["Brooklyn", 470, 18], ["Staten Island", 490, 3]]) for (let i = 1; i <= n; i++) full_names[base + i] = `${borough} Community Board ${i}`;
  // Its poll workers have a payroll of their own, and are the Board's.
  const parts = { 3: ["3", "300"] };
  for (const [number, name] of Object.entries(full_names)) for (const before of ["", "New York City ", "NYC ", "City of New York ", "The City of New York, "]) assert.deepEqual(numbers(before + name), parts[number] ?? [number], before + name);
  for (const { n, c } of table.facts[0]) if (n !== null) assert.deepEqual(numbers(n), [c], n); // every name the file has
  const education = ["202", "740", "742", "744", "745", "746", "747"];
  for (const name of ["Department of Education", "New York City Department of Education", "NYC DOE", "040"]) assert.deepEqual(numbers(name), education, name);
  for (const [name, want] of [["Brooklyn DA", ["903"]], ["New York County District Attorney", ["901"]], ["NYC Department of Magic", []], ["New York City", []], ["District Attorney", ["901", "902", "903", "904", "905", "906"]]]) assert.deepEqual(numbers(name), want, name);
});

test("a very long question is refused at once, in plain words", () =>
  asking(async ({ ask }) => {
    const words = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(65 + (i % 26))).join(" ");
    assert.equal((await ask({ name: words(10) })).error, false);
    assert.match((await ask({ name: words(11) })).text, /name can have at most 10 words/);
    for (const k of ["name", "agency", "title", "borough", "fiscal_year", "pay_basis", "leave_status"]) {
      const r = await ask({ [k]: words(5_000) });
      assert.ok(r.error, k);
      assert.match(r.text, /at most 200 letters/);
    }
  }));

test("groups say how they are sorted, and never by a rate", () =>
  asking(async ({ ask }) => {
    const order = async (args) => (await ask(args)).json.order;
    assert.equal(await order({ group_by: "agency" }), "largest total_paid first");
    assert.equal(await order({ group_by: "agency", amount_of: "overtime" }), "largest total_ot_paid first");
    assert.match(await order({ group_by: "title", amount_of: "base_salary" }), /^largest total_paid first\. Not by base_salary/);
    assert.equal(await order({ group_by: "fiscal_year" }), "earliest year first");
  }));

test("every other filter, and pay ranges on each kind of pay", () =>
  asking(async ({ ask }) => {
    for (const [args, n] of [
      [{}, 12], [{ fiscal_year: "2026" }, 2], [{ title: "teach" }, 2], [{ borough: "Staten Island" }, 2], [{ borough: "queens" }, 2], [{ pay_basis: "per hour" }, 1], [{ leave_status: "ceased" }, 1],
      [{ amount_min: 100000 }, 1], [{ amount_max: 0 }, 1], [{ amount_of: "overtime", amount_min: 9000.25, amount_max: 9000.25 }, 9], [{ amount_of: "base_salary", amount_max: 50 }, 1], [{ amount_of: "other", amount_max: 0 }, 2], [{ amount_of: "regular", amount_max: -5 }, 1],
      [{ name: "invented lee", agency: "742", fiscal_year: "2025" }, 1],
    ]) assert.equal(await total(ask, args), n, JSON.stringify(args));
    for (const [args, why] of [
      [{ fiscal_year: "2013" }, /does not cover year 2013\. It has 2023 to 2026/], [{ fiscal_year: "25" }, /4-digit year/], [{ borough: "Jersey" }, /no borough "Jersey"\. It has BROOKLYN, MANHATTAN, QUEENS, RICHMOND/],
      [{ pay_basis: "weekly" }, /It has PER ANNUM, PER HOUR/], [{ amount_min: 5, amount_max: 1 }, /Swap them/], [{ page_size: 1001 }, /less than or equal to 1000/], [{ group_by: "name" }, /Invalid enum value/],
    ]) {
      const r = await ask(args);
      assert.ok(r.error, JSON.stringify(args));
      assert.match(r.text, why);
    }
  }));

test("a record has every field of the City's file as published, and BetaNYC's own are named", () =>
  asking(async ({ ask }) => {
    const { json, text } = await ask({ name: "ana maria", fiscal_year: "2024" });
    const [r] = json.records;
    const as = pay(PAYROLL[3]);
    for (const [k, v] of Object.entries(as)) assert.equal(r[k], k === "agency_start_date" ? v.slice(0, 10) : /hours$/.test(k) ? Number(v).toFixed(2) : v, k);
    assert.deepEqual([r.agency, r.agency_number, r.total_paid], ["CONSUMER AND WORKER PROTECTION", "866", "99000.75"]);
    assert.deepEqual(json.fields_added_by_betanyc, ["agency", "agency_number", "total_paid"]);
    assert.ok(!("name_key" in r));
    assert.match(json.answered_by, /downloaded 2026-12-20\. It has fiscal years 2023 to 2026/);
    assert.ok(json.notes.some((x) => /not a count of people/.test(x)) && json.notes.some((x) => /no agency names in 2026/.test(x)));
    assert.deepEqual([json.source.publisher, json.source.source_url, json.source.as_of], ["Office of Payroll Administration", "https://data.cityofnewyork.us/d/k397-673e", "2026-12-20"]);
    assert.match(text, /BetaNYC modified this data: wrote the City's file into a smaller one/);
    assert.doesNotMatch(text, /Comptroller|checkbooknyc/i, "it is not Checkbook NYC's");
    const [filled] = (await ask({ agency: "56", fiscal_year: "2026" })).json.records;
    assert.deepEqual([filled.agency_name, filled.agency], ["", "POLICE DEPARTMENT"]);
  }));

test("groups keep regular, overtime and other pay apart; pages of records and groups are the whole list", () =>
  asking(async ({ ask }) => {
    const g = (await ask({ group_by: "agency" })).json;
    assert.equal(g.total_groups, 7);
    assert.deepEqual(g.groups[0], { agency: "POLICE DEPARTMENT", records: 3, regular_gross_paid: "267001.50", total_ot_paid: "168000.50", total_other_pay: "3000.00", total_paid: "438002.00" });
    assert.deepEqual((await ask({ group_by: "fiscal_year" })).json.groups.map((x) => [x.fiscal_year, x.records]), [["2023", 2], ["2024", 2], ["2025", 6], ["2026", 2]]);
    assert.deepEqual((await ask({ group_by: "title", amount_of: "overtime", page_size: 1 })).json.groups.map((x) => x.title), ["POLICE OFFICER"]);
    assert.deepEqual((await ask({ group_by: "borough" })).json.groups.map((x) => [x.borough.toUpperCase(), x.records]).sort(), [["", 1], ["BROOKLYN", 1], ["MANHATTAN", 6], ["QUEENS", 2], ["RICHMOND", 2]]);
    const all = (await ask({ page_size: 100 })).json;
    const paged = [];
    for (let page = 1; page <= 4; page++) paged.push(...(await ask({ page, page_size: 3 })).json.records);
    assert.deepEqual(paged, all.records);
    assert.deepEqual([all.records[0].fiscal_year, all.records[0].total_ot_paid], ["2026", "150000.00"]);
    assert.deepEqual((await ask({ amount_of: "overtime", page_size: 1 })).json.records.map((x) => x.total_ot_paid), ["150000.00"]);
    const none = (await ask({ name: "nobody" })).json;
    assert.deepEqual([none.totals.total_paid, none.records], ["0.00", []]);
  }));

test("without the copy it says so, asks nobody, and the other tools go on", async () => {
  const d = newDir();
  try {
    buildBudgets(d);
    await asking(async ({ ask, other, calls }) => {
      const r = await ask({ name: "pat sample" });
      assert.ok(r.error);
      assert.match(r.text, /needs BetaNYC's copy of the City's yearly payroll file.*no live source/);
      assert.equal(calls.length, 0);
      assert.equal((await other("search_budget", {})).error, false);
    }, d);
  } finally {
    removeDir(d);
  }
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
  registerTools(server, undefined);
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const r = await client.callTool({ name: TOOL, arguments: {} });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /needs BetaNYC's copy/);
  const { tools } = await client.listTools();
  const says = (n) => tools.find((t) => t.name === n).description;
  assert.match(says(TOOL), /This server has no copy.*$/);
  assert.match(says(TOOL), /use search_payroll/);
  assert.match(says("search_payroll"), /use search_annual_payroll/);
  await client.close();
  await server.close();
});

test("the build stops at a value it cannot read, a missing year, an agency nobody can name, and another count", () => {
  const d = newDir();
  try {
    buildPayroll(d);
    const current = readFileSync(join(d, "payroll-annual", "current.json"), "utf8");
    for (const [rows, o] of [
      [[pay({ regular_gross_paid: "10.005" })]], [[pay({ total_ot_paid: "" })]], [[pay({ agency_start_date: "2010" })]], [[pay({ fiscal_year: "2023" }), pay()]], [[pay({ agency_name: "" })]],
      [[pay({ payroll_number: "" })]], [[pay({ payroll_number: "", agency_name: "" })]], [[pay()], { expect: 2 }],
    ]) assert.throws(() => buildTable(d, "payroll-annual", rows, o), JSON.stringify(rows));
    assert.equal(readFileSync(join(d, "payroll-annual", "current.json"), "utf8"), current, "the copy in use stays");
  } finally {
    removeDir(d);
  }
});
