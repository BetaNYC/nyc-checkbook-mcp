// #81: spending by NYCEDC and NYCHA from BetaNYC's local copies, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DuckDBInstance } from "@duckdb/node-api";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build, newDir, removeDir } from "./helpers/local-data.mjs";
import { buildOtherSpending, buildTable, nychaCheck, withCopies } from "./helpers/local-tables.mjs";

let dir;
before(() => {
  dir = newDir();
  build(dir);
  buildOtherSpending(dir);
});
after(() => removeDir(dir));

test("NYCEDC: totals, groups and records, and a warning that the City's spending has them too", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const all = (await ask("sum_spending", { entity: "nycedc" })).json;
    assert.deepEqual(all.totals, { records: 3, check_amount: "195.00" }, "an exact repeat is a real payment, kept");
    assert.match(all.note, /in the City's own spending too, so never add/);
    assert.ok(!("records" in all) && !("page" in all));
    assert.deepEqual((await ask("sum_spending", { entity: "nycedc", group_by: "fiscal_year" })).json.groups, [{ fiscal_year: "2024", records: 1, check_amount: "-5.00" }, { fiscal_year: "2025", records: 2, check_amount: "200.00" }]);
    const one = (await ask("sum_spending", { entity: "nycedc", group_by: "payee_name", limit: 1 })).json;
    assert.match(one.showing, /^Showing 1 of 2 groups, largest first\. For more, raise limit/);
    for (const [args, n] of [
      [{ payee_name: "skanska" }, 3], [{ payee_name: "skanska usa", payee_match: "exact" }, 2], [{ spending_category: "c" }, 1], [{ spending_category: "cc" }, 2], [{ keyword: "pier" }, 1], [{ expense_category: "2200" }, 3],
      [{ contract_id: "CTA180120250000001", fiscal_year: "2024" }, 1], [{ amount_max: 0 }, 1], [{ amount_min: 0 }, 2],
    ]) assert.equal((await ask("search_spending", { entity: "nycedc", ...args })).json.total_records, n, JSON.stringify(args));
    for (const [args, says] of [
      [{ issue_date_from: "2025-01-01" }, /no dates in this file\. Use fiscal_year/], [{ agency_code: "801" }, /cannot filter by agency_code/], [{ spending_category: "s8" }, /no spending category "s8" here/], [{ live: true }, /entity="nycedc" works only with BetaNYC's copy/],
    ]) assert.match((await ask("search_spending", { entity: "nycedc", ...args })).text, says);
    assert.match((await ask("sum_spending", { entity: "nycedc", group_by: "funding_source" })).text, /NYCEDC spending can be grouped by/);
    assert.equal(calls.length, 0);
  });
});

test("NYCHA: each line's own share is added up, once, and voided checks are left out", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    const all = (await ask("sum_spending", { entity: "nycha" })).json;
    assert.deepEqual(all.totals, { records: 8, amount_spent: "115.00" }); // 10 + 20 + 70 + 1 + 2 + 3 + 4 + 5
    assert.deepEqual((await ask("sum_spending", { entity: "nycha", group_by: "spending_category" })).json.groups.map((g) => [g.spending_category, g.amount_spent]), [["Payroll", "70.00"], ["Contracts", "30.00"], ["Section 8", "9.00"], ["Other", "6.00"]]);
    assert.deepEqual((await ask("sum_spending", { entity: "nycha", group_by: "issue_month" })).json.groups.map((g) => g.issue_month), ["2024-01", "2025-03"]);
    for (const [args, n] of [
      [{ fiscal_year: "2025" }, 7], [{ issue_date_to: "2024-12-31" }, 1], [{ spending_category: "s8" }, 2], [{ spending_category: "p" }, 1], [{ payee_name: "edison" }, 1], [{ contract_id: "PO1000002" }, 2], [{ keyword: "red hook", amount_min: 20 }, 2],
    ]) assert.equal((await ask("search_spending", { entity: "nycha", ...args })).json.total_records, n, JSON.stringify(args));
    assert.equal(calls.length, 0);
  });
});

test("NYCHA: no person's name is in the file or an answer", async () => {
  await withCopies(dir, async ({ ask }) => {
    for (const name of ["robin", "jones", "doe", "landlord"]) assert.equal((await ask("search_spending", { entity: "nycha", payee_name: name })).json.total_records, 0, name);
    const r = await ask("search_spending", { entity: "nycha", keyword: "stipends" });
    assert.equal(r.json.records[0].payee_name, "Name left out by BetaNYC: may be a person");
    assert.match(r.json.answered_by, /left out payee names that may be a person's/);
    assert.match(r.json.note, /many different payees, not one/);
    // A payee on a contract is named: that is a vendor.
    assert.equal((await ask("search_spending", { entity: "nycha", payee_name: "pat smith" })).json.total_records, 2);
  });
  const current = JSON.parse(readFileSync(join(dir, "spending-nycha", "current.json"), "utf8"));
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const rows = (await c.runAndReadAll(`select * from read_parquet('${join(dir, "spending-nycha", current.file)}')`)).getRowObjectsJson();
  assert.equal(rows.length, 10);
  assert.doesNotMatch(JSON.stringify(rows), /robin|jones|\bdoe\b|landlord|I1/i, "nor in any other column, nor the invoice numbers");
  c.closeSync();
  db.closeSync();
});

test("the City's spending: a whole payee name, and guidance for what only the others have", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    assert.equal((await ask("sum_spending", { payee_name: "acme" })).json.checks > (await ask("sum_spending", { payee_name: "acme inc", payee_match: "exact" })).json.checks, true);
    assert.equal((await ask("search_spending", { entity: "city", fiscal_year: "2025", payee_name: "ACME HOLDINGS", payee_match: "exact" })).json.total_records, 1);
    for (const [tool, args, says] of [
      ["search_spending", { fiscal_year: "2025", payee_name: "acme", payee_match: "exact", live: true }, /cannot match a whole payee name/],
      ["search_spending", { fiscal_year: "2025", payee_name: "acme", payee_match: "exact", agency_code: "826" }, /agency code 826, and Checkbook NYC's live API cannot match a whole payee name/],
      ["search_spending", { fiscal_year: "2025", keyword: "x" }, /keyword works only with entity/], ["search_spending", { fiscal_year: "2025", spending_category: "s8" }, /Add entity="nycha"/],
      ["sum_spending", { group_by: "funding_source" }, /works only with entity/],
    ]) assert.match((await ask(tool, args)).text, says);
    assert.equal(calls.length, 0);
  });
});

test("the build stops at a check status or category it does not know", () => {
  const d = newDir();
  try {
    for (const o of [{ "Check Status": "LOST" }, { "Spending Category": "Gifts" }, { "Amount Spent": "1.005" }]) assert.throws(() => buildTable(d, "spending-nycha", [nychaCheck(o)]), (e) => /does not know how to read/.test(String(e.stderr)));
  } finally {
    removeDir(d);
  }
});
