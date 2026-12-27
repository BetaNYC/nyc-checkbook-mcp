// #80: budget and revenue from BetaNYC's local copies, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { newDir, removeDir } from "./helpers/local-data.mjs";
import { buildBudgets, buildTable, nycha, nychaBudget, nychaCheck, nychaRevenue, withCopies } from "./helpers/local-tables.mjs";

let dir;
before(() => buildBudgets((dir = newDir())));
after(() => removeDir(dir));

test("City budget: groups page by page are the whole list, ties by name, and a page past the end or no match has none", async () => {
  await withCopies(dir, async ({ ask }) => {
    for (const group_by of ["agency", "expense_category", "fiscal_year"]) {
      const get = async (args) => (await ask("search_budget", { group_by, ...args })).json;
      const all = await get({ page_size: 100 });
      assert.equal(all.groups.length, all.total_groups, group_by);
      const paged = [];
      for (let page = 1; page <= all.total_groups; page++) {
        const one = await get({ page, page_size: 1 });
        assert.deepEqual([one.totals, one.total_groups], [all.totals, all.total_groups], "the totals are of every group, on any page");
        paged.push(...one.groups);
      }
      assert.deepEqual(paged, all.groups, group_by);
      if (group_by !== "fiscal_year") {
        const cents = (g) => Number(g.modified.replace(".", ""));
        assert.deepEqual(all.groups, [...all.groups].sort((a, b) => cents(b) - cents(a) || b.records - a.records || (a[group_by].toUpperCase() < b[group_by].toUpperCase() ? -1 : 1)), group_by);
      }
      assert.deepEqual((await get({ page: 50, page_size: 100 })).groups ?? [], []);
      const none = await get({ keyword: "no such words" });
      assert.deepEqual([none.groups ?? [], none.total_groups ?? 0], [[], 0]);
    }
  });
});

test("City budget: every filter, totals to the cent, and groups", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const all = (await ask("search_budget", {})).json;
    assert.deepEqual(all.totals, { records: 8, adopted: "607.00", modified: "880.00", committed: "630.00", encumbered: "69.30", cash_expense: "480.50" });
    assert.match(all.answered_by, /It has fiscal years 2024 to 2025, one or more records per budget line/);
    assert.deepEqual([all.records[0].agency, all.records[0].modified, all.records[0].year], ["Department of Education", "500.00", "2025"], "the API's own field names");
    for (const [args, n] of [
      [{ fiscal_year: "2024" }, 2], [{ agency_code: "056" }, 2], [{ agency_code: "police department", fiscal_year: "2025" }, 1], [{ budget_code: "0020" }, 5], [{ budget_code: "m511" }, 1], [{ agency_code: "Bronx Community Board #1" }, 2], [{ agency_code: "381" }, 2], [{ department_code: "reserve" }, 1],
      [{ keyword: "library" }, 1], [{ keyword: "100%" }, 0], [{ keyword: "books", agency_code: "040" }, 1], [{ department_code: "rent" }, 1],
    ]) assert.equal((await ask("search_budget", args)).json.total_records, n, JSON.stringify(args));
    const g = (await ask("search_budget", { group_by: "agency", fiscal_year: "2025", page_size: 1 })).json;
    assert.deepEqual([g.total_groups, g.groups], [5, [{ agency: "Department of Education", records: 1, adopted: "100.00", modified: "500.00", committed: "90.00", encumbered: "9.90", cash_expense: "80.10" }]]);
    assert.deepEqual((await ask("search_budget", { group_by: "fiscal_year" })).json.groups.map((x) => x.fiscal_year), ["2024", "2025"]);
    assert.deepEqual((await ask("search_budget", { group_by: "agency", agency_code: "381" })).json.groups.map((x) => [x.agency, x.modified]), [["Bronx Community Board # 1", "7.00"]], "two spellings, one agency");
    // The name a group shows can be searched, though no record spells it that way.
    const oath = (await ask("search_budget", { group_by: "agency", agency_code: "820" })).json.groups[0].agency;
    assert.deepEqual([oath, (await ask("search_budget", { agency_code: oath })).json.total_records], ["Office of Administrative Trials and Hearings", 1]);
    const books = (await ask("search_budget", { group_by: "expense_category", keyword: "books" })).json.groups;
    assert.deepEqual(books.map((x) => [x.expense_category, x.records]), [["Books", 2]], "BOOKS and Books are one group");
    const none = (await ask("search_budget", { keyword: "zzz" })).json;
    assert.deepEqual([none.totals.records, none.totals.modified, none.showing], [0, "0.00", "No records match."]);
    assert.equal(calls.length, 0);
    // An agency whose code a second name may share has no code here: the live API is asked.
    for (const [args, why] of [[{ agency_code: "128" }, /no agency "128"/], [{ fiscal_year: "2010" }, /does not cover year 2010/], [{ department_code: "001" }, /no department "001"/], [{ budget_code: "9999" }, /no budget code "9999"/]]) {
      const n = calls.length;
      assert.match((await ask("search_budget", args)).json.answered_by, why);
      assert.equal(calls.length, n + 1);
    }
    const n = calls.length;
    assert.match((await ask("search_budget", { agency_code: "Police Department", department_code: "001" })).text, /no department "001", and the live API takes agency_code only as a code/);
    assert.match((await ask("search_budget", { group_by: "agency", page_size: 5000 })).text, /page through\.$/);
    // A department called RENT looks like a code. The copy knows it is a name, and does not suggest what would be refused.
    assert.match((await ask("search_budget", { department_code: "RENT", live: true })).text, /takes department_code only as a code/);
    assert.doesNotMatch((await ask("search_budget", { department_code: "RENT" })).json.answered_by, /live=true/);
    assert.match((await ask("search_budget", { department_code: "RENT", page_size: 5000 })).text, /page through\.$/);
    assert.match((await ask("search_budget", { budget_code: "9999", group_by: "agency" })).text, /or leave it out\.$/);
    assert.equal(calls.length, n);
    assert.ok(!("answered_by" in (await ask("search_budget", { live: true })).json));
  });
});

test("City revenue: only recognized is added up, because each record repeats its line's budget", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const all = (await ask("search_revenue", {})).json;
    assert.deepEqual(all.totals, { records: 5, recognized: "40.00" });
    assert.match(all.answered_by, /only recognized can be added up/);
    const g = (await ask("search_revenue", { group_by: "budget_fiscal_year" })).json;
    assert.deepEqual(g.groups, [{ budget_fiscal_year: "2024", records: 4, recognized: "30.00" }, { budget_fiscal_year: "2025", records: 1, recognized: "10.00" }]);
    assert.deepEqual((await ask("search_revenue", { group_by: "fiscal_year" })).json.groups.map((x) => x.recognized), ["0.00", "9.50", "30.50"]);
    for (const [args, n] of [
      [{ fiscal_year: "2025" }, 2], [{ budget_fiscal_year: "2024" }, 4], [{ agency_code: "866" }, 1], [{ revenue_category: "taxes" }, 4], [{ revenue_source: "PARKING METERS" }, 1], [{ keyword: "parking" }, 1], [{ funding_class: "city funds" }, 4], [{ funding_class: "STATE" }, 1], [{ revenue_class: "FEES" }, 1], [{ fund_class: "Capital Fund" }, 1],
    ]) assert.equal((await ask("search_revenue", args)).json.total_records, n, JSON.stringify(args));
    assert.deepEqual((await ask("search_revenue", { keyword: "parking" })).json.records.map((x) => [x.adopted, x.recognized]), [["", "-0.50"]]);
    assert.equal(calls.length, 0);
    assert.match(all.note, /starts with budget year 2024.*changes 2024 the most/);
    assert.match((await ask("search_revenue", { agency_code: "128", revenue_category: "TAXES" })).text, /no agency "128", and the live API takes revenue_category only as a code/);
    assert.equal(calls.length, 0);
    assert.match((await ask("search_revenue", { revenue_category: "10" })).json.answered_by, /no revenue category "10"/);
    // Recorded before the first budget year: a stray record, not the year.
    assert.match((await ask("search_revenue", { fiscal_year: "2023" })).json.answered_by, /does not cover year 2023/);
    assert.equal(calls.length, 2);
  });
});

test("NYCHA budget and revenue, which only the copy has here", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const b = (await ask("search_budget", { entity: "nycha", group_by: "fiscal_year" })).json;
    assert.deepEqual(b.groups.map((x) => [x.fiscal_year, x.adopted, x.actual_amount]), [["2023", "50.00", "40.00"], ["2024", "0.00", "40.00"]]);
    assert.match(b.note, /0 for every adopted and modified amount of 2024: /);
    assert.doesNotMatch(b.answered_by, /live=true/);
    assert.equal((await ask("search_budget", { entity: "nycha", keyword: "clinton", fiscal_year: "2023" })).json.total_records, 1);
    assert.match((await ask("search_revenue", { entity: "nycha", fiscal_year: "2025" })).text, /only the year the money was budgeted for.*Use budget_fiscal_year/);
    assert.equal((await ask("search_revenue", { entity: "nycha", revenue_class: "federal fund sec 8", keyword: "leased" })).json.total_records, 2);
    assert.deepEqual((await ask("search_revenue", { entity: "nycha", group_by: "budget_fiscal_year" })).json.groups.map((x) => x.recognized), ["1.00", "65.00"]);
    const r = (await ask("search_revenue", { entity: "nycha", budget_fiscal_year: "2025" })).json;
    assert.deepEqual(r.totals, { records: 1, adopted: "70.00", modified: "70.00", recognized: "65.00" });
    for (const [args, says] of [
      [{ entity: "nycha", live: true }, /entity="nycha" works only with BetaNYC's copy/], [{ entity: "nycha", agency_code: "056" }, /cannot filter by agency_code\. Leave that filter out/],
      [{ entity: "nycha", fiscal_year: "2010" }, /does not cover year 2010\. It has 2023 to 2024/], [{ entity: "nycha", group_by: "agency" }, /NYCHA budget can be grouped by/], [{ group_by: "responsibility_center" }, /City budget can be grouped by/],
      [{ group_by: "agency", live: true }, /group_by works only/], [{ fiscal_year: "25" }, /4-digit year/],
    ]) {
      const e = await ask("search_budget", args);
      assert.equal(e.error, true, JSON.stringify(args));
      assert.match(e.text, says);
    }
    assert.equal(calls.length, 0);
  });
});

test("a missing table hurts no other, and the answer says where it came from", async () => {
  const d = newDir();
  try {
    buildTable(d, "budget-nycha", [{ Year: "2023", Adopted: "1.00", Modified: "1.00", Encumbered: "0.00", "Actual Amount": "1.00", Committed: "1.00", Remaining: "-" }]);
    await withCopies(d, async ({ ask, calls }) => {
      assert.equal((await ask("search_budget", { entity: "nycha" })).json.totals.records, 1);
      assert.match((await ask("search_budget", {})).json.answered_by, /copy of Checkbook NYC's City budget is not available on this server right now/);
      assert.equal(calls.length, 1);
      assert.match((await ask("search_revenue", { entity: "nycha" })).text, /not available on this server right now, and this server cannot ask Checkbook NYC's API for entity="nycha"/);
      assert.equal(calls.length, 1);
    });
  } finally {
    removeDir(d);
  }
});

test("the build stops at an agency name it does not know, however it is spelled", () => {
  const d = newDir();
  try {
    const row = { "Accrued Expense": "0.00", Adopted: "1.00", "Cash Expense": "0.00", Committed: "0.00", Encumbered: "0.00", Modified: "1.00", "Post Adjustments": "0.00", "Pre-Encumbered": "0.00", Year: "2025" };
    for (const Agency of ["POLICE DEPARTMENT", "-"]) assert.throws(() => buildTable(d, "budget", [{ ...row, Agency }]), (e) => /Agency: 1 records/.test(String(e.stderr)));
  } finally {
    removeDir(d);
  }
});

test("a canceled budget question sends nothing", async () => {
  await withCopies(dir, async ({ client, calls }) => {
    const c = new AbortController();
    const p = client.callTool({ name: "search_revenue", arguments: { fiscal_year: "2010" } }, undefined, { signal: c.signal });
    c.abort();
    await assert.rejects(p);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls.length, 0);
  });
});

test("a yearly table must have one year for each download, and no file twice", () => {
  const d = newDir();
  try {
    const row = { Year: "2023", Adopted: "1.00", Modified: "1.00", Encumbered: "0.00", "Actual Amount": "1.00", Committed: "1.00", Remaining: "-" };
    assert.throws(() => buildTable(d, "budget-nycha", [row, row], { downloads: 2 }), (e) => /1 different years in "Year", and --downloads says 2/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "budget-nycha", [row], { again: true }), (e) => /named by more than one --input/.test(String(e.stderr)));
  } finally {
    removeDir(d);
  }
});

test("the first question after a start: a short name is still not sent as a code", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    assert.match((await ask("search_budget", { department_code: "RENT", fiscal_year: "2010" })).text, /takes department_code only as a code/);
    assert.equal(calls.length, 0);
  });
});

test("NYCHA: a borough office keeps its place and loses its manager's name, in all four tables and from the API", async () => {
  const [file, live] = [await import("../scripts/local-data/tables.mjs"), await import("../dist/requests.js")];
  assert.equal(live.CENTER_MANAGER, file.CENTER_MANAGER);
  const cases = [["QUEENS EAST (PAT ROE)", "QUEENS EAST"], ["Bronx (Pat Q. Roe-Doe)", "Bronx"], ["STATEN ISLAND(ROE, PAT)", "STATEN ISLAND"], ["BROOKLYN WEST (PAT ROE", "BROOKLYN WEST"],
    ...["QUEENS EAST CCOP (CITY WIDE COUNCIL OF PRESIDENTS)", "BUSHWICK II (GROUPS A&C)", "BETANCES II (MANAGED BY MITCHEL)", "SOUTH BRONX AREA (SITE 402)", "MANHATTANVILLE REHAB (GROUP 2)", "QUEENS BOROUGH OFFICE", "SAMUEL, FREDERICK (CITY)"].map((c) => [c, c])];
  const want = cases.map((c) => c[1]).sort();
  const d = newDir();
  const rc = (i) => ({ "Responsibility Center": cases[i][0] });
  try {
    buildTable(d, "budget-nycha", cases.map((_, i) => nychaBudget(rc(i))));
    buildTable(d, "revenue-nycha", cases.map((_, i) => nychaRevenue(rc(i))));
    buildTable(d, "spending-nycha", cases.map((_, i) => nychaCheck({ "Document ID": `C${i}`, "Check Amount": "10.00", ...rc(i) })));
    buildTable(d, "contracts-nycha", [nycha("Agreement"), nycha("Release"), ...cases.map((_, i) => nycha("Line", { "Line Number": String(i + 1), ...rc(i) }))]);
    await withCopies(d, async ({ ask }) => {
      for (const [tool, args] of [["search_budget", {}], ["search_revenue", {}], ["search_spending", {}], ["search_nycha_contracts", { records: "lines" }]]) {
        const all = tool === "search_nycha_contracts" ? args : { entity: "nycha", ...args };
        const grouped = await ask(tool === "search_spending" ? "sum_spending" : tool, { ...all, group_by: "responsibility_center" });
        assert.deepEqual(grouped.json.groups.map((g) => g.responsibility_center).sort(), want, tool);
        const r = await ask(tool, { ...all, page_size: 50 });
        assert.equal(r.json.total_records, cases.length, tool);
        assert.doesNotMatch(r.text + grouped.text, /\broe\b|\bpat\b/i, tool);
        const search = await ask(tool, { ...all, ...(tool === "search_nycha_contracts" ? { responsibility_center: "roe" } : { keyword: "pat roe" }) });
        if (tool === "search_nycha_contracts") assert.match(search.text, /has no responsibility center "roe"/);
        else assert.equal(search.json.total_records, 0, tool);
      }
    });
    // A file with such a name is refused, if the rule that takes it out ever misses it.
    assert.throws(() => buildTable(d, "budget-nycha", [nychaBudget({ "Responsibility Center": "QUEENS OFFICE (PAT ROE)" })]), (e) => /borough office's manager got through/.test(String(e.stderr)));
  } finally {
    removeDir(d);
  }
  assert.deepEqual(cases.map(([c]) => live.withoutPrivateNotes({ responsibility_center: c }).responsibility_center).sort(), want);
});
