// #80: budget and revenue from BetaNYC's local copies, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { newDir, removeDir } from "./helpers/local-data.mjs";
import { buildBudgets, buildTable, withCopies } from "./helpers/local-tables.mjs";

let dir;
before(() => buildBudgets((dir = newDir())));
after(() => removeDir(dir));

test("City budget: every filter, totals to the cent, and groups", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const all = (await ask("search_budget", {})).json;
    assert.deepEqual(all.totals, { records: 5, adopted: "407.00", modified: "867.00", committed: "450.00", encumbered: "49.50", cash_expense: "320.30" });
    assert.match(all.answered_by, /It has fiscal years 2024 to 2025, one record per budget line/);
    assert.deepEqual([all.records[0].agency, all.records[0].modified, all.records[0].year], ["Department of Education", "500.00", "2025"], "the API's own field names");
    for (const [args, n] of [
      [{ fiscal_year: "2024" }, 1], [{ agency_code: "056" }, 2], [{ agency_code: "police department", fiscal_year: "2025" }, 1], [{ budget_code: "0020" }, 5], [{ department_code: "reserve" }, 1],
      [{ keyword: "library" }, 1], [{ keyword: "100%" }, 0], [{ keyword: "books", agency_code: "040" }, 1],
    ]) assert.equal((await ask("search_budget", args)).json.total_records, n, JSON.stringify(args));
    const g = (await ask("search_budget", { group_by: "agency", fiscal_year: "2025", page_size: 1 })).json;
    assert.deepEqual([g.total_groups, g.groups], [4, [{ agency: "Department of Education", records: 1, adopted: "100.00", modified: "500.00", committed: "90.00", encumbered: "9.90", cash_expense: "80.10" }]]);
    assert.deepEqual((await ask("search_budget", { group_by: "fiscal_year" })).json.groups.map((x) => x.fiscal_year), ["2024", "2025"]);
    assert.equal(calls.length, 0);
    // An agency whose code a second name may share has no code here: the live API is asked.
    for (const [args, why] of [[{ agency_code: "128" }, /no agency "128"/], [{ fiscal_year: "2010" }, /does not cover year 2010/], [{ department_code: "001" }, /no department "001"/]]) {
      const n = calls.length;
      assert.match((await ask("search_budget", args)).json.answered_by, why);
      assert.equal(calls.length, n + 1);
    }
    assert.ok(!("answered_by" in (await ask("search_budget", { live: true })).json));
  });
});

test("City revenue: only recognized is added up, because each record repeats its line's budget", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const all = (await ask("search_revenue", {})).json;
    assert.deepEqual(all.totals, { records: 4, recognized: "40.00" });
    assert.match(all.answered_by, /only recognized can be added up/);
    const g = (await ask("search_revenue", { group_by: "budget_fiscal_year" })).json;
    assert.deepEqual(g.groups, [{ budget_fiscal_year: "2024", records: 3, recognized: "30.00" }, { budget_fiscal_year: "2025", records: 1, recognized: "10.00" }]);
    assert.deepEqual((await ask("search_revenue", { group_by: "fiscal_year" })).json.groups.map((x) => x.recognized), ["9.50", "30.50"]);
    for (const [args, n] of [
      [{ fiscal_year: "2025" }, 2], [{ budget_fiscal_year: "2024" }, 3], [{ agency_code: "866" }, 1], [{ revenue_category: "taxes" }, 3], [{ revenue_source: "PARKING METERS" }, 1], [{ keyword: "parking" }, 1], [{ funding_class: "CITY FUNDS" }, 4],
    ]) assert.equal((await ask("search_revenue", args)).json.total_records, n, JSON.stringify(args));
    assert.deepEqual((await ask("search_revenue", { keyword: "parking" })).json.records.map((x) => [x.adopted, x.recognized]), [["", "-0.50"]]);
    assert.equal(calls.length, 0);
    assert.match((await ask("search_revenue", { revenue_category: "10" })).json.answered_by, /no revenue category "10"/);
    assert.equal(calls.length, 1);
  });
});

test("NYCHA budget and revenue, which only the copy has here", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const b = (await ask("search_budget", { entity: "nycha", group_by: "fiscal_year" })).json;
    assert.deepEqual(b.groups.map((x) => [x.fiscal_year, x.adopted, x.actual_amount]), [["2023", "50.00", "40.00"], ["2024", "0.00", "40.00"]]);
    assert.match(b.note, /0 for every adopted and modified amount from 2024 on/);
    assert.doesNotMatch(b.answered_by, /live=true/);
    assert.equal((await ask("search_budget", { entity: "nycha", keyword: "clinton", fiscal_year: "2023" })).json.total_records, 1);
    const r = (await ask("search_revenue", { entity: "nycha", fiscal_year: "2025" })).json;
    assert.deepEqual(r.totals, { records: 1, adopted: "70.00", modified: "70.00", recognized: "65.00" });
    for (const [args, says] of [
      [{ entity: "nycha", live: true }, /entity="nycha" works only with BetaNYC's copy/], [{ entity: "nycha", agency_code: "056" }, /cannot filter by agency_code\. Leave that filter out/],
      [{ entity: "nycha", fiscal_year: "2010" }, /does not cover year 2010\. It has 2023 to 2024/], [{ entity: "nycha", group_by: "agency" }, /The NYCHA budget can be grouped by/], [{ group_by: "responsibility_center" }, /The City budget can be grouped by/],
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
