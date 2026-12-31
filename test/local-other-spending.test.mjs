// #81: spending by NYCEDC and NYCHA from BetaNYC's local copies, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DuckDBInstance } from "@duckdb/node-api";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build, newDir, removeDir, row } from "./helpers/local-data.mjs";
import { NYCHA_SPENDING } from "../dist/local-other-spending.js";
import { buildContracts, buildOtherSpending, buildTable, nycedcCheck, nychaCheck, PEOPLE, withCopies } from "./helpers/local-tables.mjs";

let dir;
before(() => {
  dir = newDir();
  build(dir);
  buildOtherSpending(dir);
});
after(() => removeDir(dir));

/** How many of the made-up people are paid by Section 8; each is one check of $1. */
const landlords = PEOPLE.filter(([, o]) => o["Spending Category"] === "Section 8").length;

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
      [{ payee_name: "skanska" }, 3], [{ payee_name: "skanska usa", payee_match: "exact" }, 2], [{ spending_category: "c" }, 1], [{ spending_category: "cc" }, 2], [{ keyword: "pier" }, 1], [{ expense_category: "2200" }, 2], [{ expense_category: "equipment" }, 3],
      [{ contract_id: "CTA180120250000001", fiscal_year: "2024" }, 1], [{ amount_max: 200 }, 3], [{ amount_max: 0 }, 1], [{ amount_min: 0 }, 2], [{ amount_min: -10, amount_max: 0 }, 1],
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
    assert.deepEqual(all.totals, { records: PEOPLE.length + 7, amount_spent: `${PEOPLE.length + 118}.00` }); // 10 + 20 + 70 + the people + 3 + 4 + 5 + 6
    assert.deepEqual(Object.fromEntries((await ask("sum_spending", { entity: "nycha", group_by: "spending_category" })).json.groups.map((g) => [g.spending_category, g.amount_spent])),
      { Payroll: "70.00", Contracts: "36.00", "Section 8": `${landlords + 9}.00`, Other: `${PEOPLE.length - landlords + 3}.00` });
    assert.deepEqual((await ask("sum_spending", { entity: "nycha", group_by: "issue_month" })).json.groups.map((g) => g.issue_month), ["2024-01", "2025-03"]);
    for (const [args, n] of [
      [{ fiscal_year: "2025" }, PEOPLE.length + 6], [{ issue_date_from: "2024-01-01", issue_date_to: "2024-12-31" }, 1], [{ spending_category: "s8" }, landlords + 2], [{ spending_category: "p" }, 1], [{ payee_name: "edison" }, 1], [{ contract_id: "PO1000002" }, 3], [{ keyword: "red hook", amount_min: 20 }, 2], [{ issue_date_from: "2025-01-01" }, PEOPLE.length + 6],
    ]) assert.equal((await ask("search_spending", { entity: "nycha", ...args })).json.total_records, n, JSON.stringify(args));
    assert.equal(calls.length, 0);
  });
});

test("NYCHA: every total, group and amount filter uses the line's share, never the whole check it repeats", async () => {
  const d = newDir();
  try {
    build(d);
    // One check of $1,000 in three lines, one of them negative, and a voided check of $500.
    const line = (n, spent, o) => nychaCheck({ "Line Number": n, "Check Amount": "1000.00", "Amount Spent": spent, ...o });
    buildTable(d, "spending-nycha", [line("1", "1009.00"), line("2", "1.00"), line("3", "-10.00"), line("1", "500.00", { "Document ID": "V", "Check Amount": "500.00", "Check Status": "VOIDED" })]);
    await withCopies(d, async ({ ask }) => {
      const sum = async (args) => (await ask("sum_spending", { entity: "nycha", ...args })).json;
      const all = { records: 3, amount_spent: "1000.00" };
      const bys = Object.keys(NYCHA_SPENDING.groups);
      assert.ok(bys.length > 5);
      for (const group_by of bys) {
        const r = await sum({ group_by });
        assert.deepEqual(r.totals, all, group_by);
        assert.deepEqual(r.groups.map(({ [group_by]: _, ...rest }) => rest), [all], group_by);
      }
      assert.deepEqual((await ask("search_spending", { entity: "nycha" })).json.totals, all);
      assert.deepEqual((await sum({ amount_min: 1000, amount_max: 1000 })).totals, { records: 0, amount_spent: "0.00" }, "no line has a share of $1,000, though the check does");
      assert.deepEqual((await sum({ amount_max: 1 })).totals, { records: 2, amount_spent: "-9.00" }, "amount_max alone keeps the negative lines");
      assert.deepEqual((await sum({ amount_max: 5000 })).totals, all);
      assert.match((await sum({ amount_min: 1 })).note, /amount_min and amount_max look at amount_spent, the line's share, not the whole check/);
    });
  } finally {
    removeDir(d);
  }
});

test("NYCHA: dates outside the years in the file are refused, never answered with $0", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    for (const args of [{ issue_date_from: "2020-01-01", issue_date_to: "2020-12-31" }, { issue_date_from: "2023-06-01" }, { issue_date_to: "2027-01-01" }, { issue_date_to: "2024-12-31" }, { issue_date_from: "2026-02-01" }, { fiscal_year: "2020" }]) {
      const r = await ask("sum_spending", { entity: "nycha", ...args });
      assert.equal(r.error, true, JSON.stringify(args));
      assert.match(r.text, /2024/);
    }
    const half = (more) => ask("sum_spending", { entity: "nycha", fiscal_year: "2025", issue_date_to: "2025-06-30", ...more }).then((r) => r.json.totals ?? r.json);
    assert.deepEqual(await half({}), await half({ issue_date_from: "2025-01-01" }), "a year closes an open start");
    assert.match((await ask("sum_spending", { entity: "nycha", issue_date_from: "2020-01-01", issue_date_to: "2019-01-01" })).text, /issue_date_from is after issue_date_to\. Swap them/);
    assert.equal(calls.length, 0);
  });
});

test("NYCHA: payees and what each purchase was for are as Checkbook NYC publishes them, and a search finds them", async () => {
  await withCopies(dir, async ({ ask }) => {
    const r = await ask("search_spending", { entity: "nycha", page_size: 1000 });
    for (const [name] of PEOPLE) {
      assert.equal(r.json.records.filter((x) => x.payee_name === name).length, 1, name);
      assert.equal((await ask("search_spending", { entity: "nycha", payee_name: name, payee_match: "exact" })).json.total_records, 1, name);
      assert.equal((await ask("sum_spending", { entity: "nycha", payee_name: name, payee_match: "exact" })).json.totals.records, 1, name);
    }
    assert.equal((await ask("search_spending", { entity: "nycha", payee_name: "pat smith" })).json.total_records, 2);
    const note = "ROOFS call 212-555-0100 or lee.worker@nycha.example.gov";
    assert.equal(r.json.records.find((x) => x.payee_name === "ROOFCO").purpose, note);
    for (const tool of ["search_spending", "sum_spending"]) for (const keyword of ["roofs call", "lee.worker"]) assert.equal((({ total_records, totals }) => total_records ?? totals.records)((await ask(tool, { entity: "nycha", keyword })).json), 1);
    assert.doesNotMatch(r.text, /name left out|left out (by BetaNYC|names|payee)|may be a person/i);
    assert.match(r.json.note, /The payees "N\/A" and "N\/A\(Privacy\/Security\)" are Checkbook NYC's own words/);
    const g = (await ask("sum_spending", { entity: "nycha", group_by: "payee_name", spending_category: "s8" })).json.groups;
    assert.deepEqual(g.map((x) => x.payee_name).sort(), ["ESTATE OF PAT ROE", "N/A(Privacy/Security)", "PAT ROE REALTY LLC", "Sam Landlord", "TWSP HOUSING AUTHORITY"]);
  });
  const current = JSON.parse(readFileSync(join(dir, "spending-nycha", "current.json"), "utf8"));
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const rows = (await c.runAndReadAll(`select * from read_parquet('${join(dir, "spending-nycha", current.file)}')`)).getRowObjectsJson();
  assert.equal(rows.length, 9 + PEOPLE.length);
  assert.ok(!("name_left_out" in rows[0]));
  assert.deepEqual(rows.filter((r) => r.document_id === "D1").map((r) => [r.invoice_number, r.line_number, r.distribution_line_number, r.section_8]), [["I1", "1", "1", "N"], ["I1", "2", "1", "N"]]);
  c.closeSync();
  db.closeSync();
});

test("a note with a phone number and an email is kept on a purchase order too", async () => {
  const d = newDir();
  try {
    const Purpose = "PAINT call 212-555-0100 or lee.worker@nycha.example.gov";
    buildTable(d, "spending-nycha", [nychaCheck({ Purpose, "Amount Spent": "30.00" })]);
    await withCopies(d, async ({ ask }) => {
      const r = (await ask("search_spending", { entity: "nycha", keyword: "lee.worker" })).json;
      assert.deepEqual(r.records.map((x) => [x.purchase_order_type, x.purpose]), [["PURCHASE ORDER", Purpose]]);
    });
  } finally {
    removeDir(d);
  }
});

test("a list has the main fields and says how to get the rest; one record, or all_fields, has them all", async () => {
  const d = newDir();
  try {
    build(d, { rows: [row({ Agency: "Department of Education", "Fiscal year": "2024", "Issue Date": "2024-01-05" }), row({ "Capital Project": "P9", "Woman Owned Business": "No ", "Emerging Business": "Yes", "MOCS Registered": "Yes", "Sub Contract Reference ID": "001" }), row({ "Payee Name": "TWO INC" }), row({ "Payee Name": "TWO INC" })] });
    buildOtherSpending(d);
    await withCopies(d, async ({ ask, calls }) => {
      const REST = {
        city: { agency_code: "056", department: "OTPS", expense_category_code: "1000", industry: "Goods", associated_prime_vendor: "N/A", sub_contract_reference_id: "001", capital_project: "P9", woman_owned_business: "No", emerging_business: "Yes", mocs_registered: "Yes" },
        nycedc: { department: "NYCEDC", other_government_entities: "NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION", expense_category_code: "2201" },
        nycha: { invoice_number: "I1", line_number: "1", distribution_line_number: "1", section_8: "N", expense_category_code: "1" },
      };
      const one = { city: { fiscal_year: "2025", payee_name: "acme" }, nycedc: { entity: "nycedc", keyword: "pier" }, nycha: { entity: "nycha", payee_name: "roofco" } };
      const many = { city: { fiscal_year: "2025" }, nycedc: { entity: "nycedc" }, nycha: { entity: "nycha" } };
      for (const [who, rest] of Object.entries(REST)) {
        const keys = Object.keys(rest);
        const has = (r) => keys.filter((k) => k in r).length;
        const single = (await ask("search_spending", one[who])).json;
        assert.equal(single.records.length, 1);
        assert.deepEqual(Object.fromEntries(keys.map((k) => [k, single.records[0][k]])), rest, who);
        assert.ok(!("more_fields" in single));
        const list = (await ask("search_spending", many[who])).json;
        assert.ok(list.records.length > 1 && list.records.every((r) => has(r) === 0), who);
        assert.equal(list.more_fields, `Each record also has ${keys.join(", ")}. Add all_fields=true to see them.`);
        const all = (await ask("search_spending", { ...many[who], all_fields: true })).json;
        assert.ok(all.records.length === list.records.length && all.records.every((r) => has(r) === keys.length) && !("more_fields" in all), who);
        // The last page of a longer list can hold one record, and is still a list.
        assert.equal(has((await ask("search_spending", { ...many[who], page_size: 1 })).json.records[0]), 0);
        assert.equal(has((await ask("search_spending", { ...one[who], all_fields: false })).json.records[0]), 0);
        // No field of the file is missing from an answer with them all, but BetaNYC's own marks.
        const table = { city: "spending", nycedc: "spending-nycedc", nycha: "spending-nycha" }[who];
        const { file } = JSON.parse(readFileSync(join(d, table, "current.json"), "utf8"));
        const c = await (await DuckDBInstance.create(":memory:")).connect();
        const columns = (await c.runAndReadAll(`describe select * from read_parquet('${join(d, table, file)}')`)).getRowObjectsJson().map((r) => r.column_name);
        c.closeSync();
        assert.deepEqual(columns.filter((k) => !(k in all.records[0])).sort(), { city: ["is_sub_vendor", "mwbe_category_code"], nycedc: [], nycha: ["is_void"] }[who]);
      }
      assert.ok("department" in (await ask("get_agency_spending", { agency_code: "056", fiscal_year: "2025", all_fields: true })).json.records[0]);
      const only = (await ask("get_agency_spending", { agency_code: "040", fiscal_year: "2024" })).json;
      assert.ok(only.records.length === 1 && "department" in only.records[0] && !("more_fields" in only), "one record has every field without asking");
      for (const k of ["sum_spending"]) assert.equal((await ask(k, { fiscal_year: "2025", all_fields: true })).error, true, "a sum has no records to add fields to");
      assert.equal(calls.length, 0);
      assert.match((await ask("search_spending", { fiscal_year: "2025", all_fields: true, live: true })).text, /all_fields works only with BetaNYC's copy\. Leave out live=true/);
      assert.match((await ask("get_agency_spending", { agency_code: "056", fiscal_year: "2025", all_fields: true, live: true })).text, /all_fields works only with BetaNYC's copy\. Leave out live=true/);
      assert.equal(calls.length, 0);
      assert.match((await ask("search_spending", { fiscal_year: "1999", all_fields: true })).json.fields_note, /all_fields works only with BetaNYC's copy/);
      assert.equal(calls.length, 1);
    });
  } finally {
    removeDir(d);
  }
});

test("downloads made on two days: the file and every answer give both", async () => {
  const d = newDir();
  try {
    buildTable(d, "spending-nycha", [nychaCheck({ "Amount Spent": "30.00", Year: "2026", "Issue Date": "2026-12-21" })], { args: ["--data-date-to", "2026-12-21"] });
    assert.equal(JSON.parse(readFileSync(join(d, "spending-nycha", "current.json"), "utf8")).data_date_to, "2026-12-21");
    await withCopies(d, async ({ ask }) => assert.match((await ask("sum_spending", { entity: "nycha" })).json.answered_by, /downloaded (.* on )?2026-12-20 to 2026-12-21[.,]/));
    // A day after the first download and up to the last can be asked for, alone too; a later one cannot.
    await withCopies(d, async ({ ask }) => {
      const on = (from, to) => ask("search_spending", { entity: "nycha", issue_date_from: from, issue_date_to: to });
      assert.equal((await on("2026-12-21", "2026-12-21")).json.total_records, 1);
      assert.equal((await on("2026-12-20", "2026-12-21")).json.total_records, 1);
      assert.match((await on("2026-12-22", "2026-12-22")).text, /was downloaded on 2026-12-20 to 2026-12-21, before those dates/);
      assert.match((await on("2025-12-21", "2026-12-21")).text, /has 2026-01-01 to 2026-12-21, and those dates go beyond it/);
    });
    for (const to of ["2026-12-20", "2026-12-19", "2026-02-30", "2099-01-01"]) assert.throws(() => buildTable(d, "spending-nycha", [nychaCheck({ "Amount Spent": "30.00" })], { args: ["--data-date-to", to] }), /--data-date-to/);
  } finally {
    removeDir(d);
  }
});

test("the City's spending: a whole payee name, and guidance for what only the others have", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    assert.equal((await ask("sum_spending", { payee_name: "acme" })).json.checks > (await ask("sum_spending", { payee_name: "acme inc", payee_match: "exact" })).json.checks, true);
    assert.equal((await ask("search_spending", { entity: "city", fiscal_year: "2025", payee_name: "ACME HOLDINGS", payee_match: "exact" })).json.total_records, 1);
    for (const tool of ["search_spending", "sum_spending"]) assert.doesNotMatch((await ask(tool, { fiscal_year: "2025", payee_name: "acme inc", payee_match: "exact" })).json.answered_by, /live=true/);
    assert.doesNotMatch((await ask("search_spending", { fiscal_year: "2025", payee_name: "acme inc", payee_match: "exact", page_size: 1001 })).text, /live=true/);
    for (const [tool, args, says] of [
      ["search_spending", { fiscal_year: "2025", payee_name: "acme", payee_match: "exact", live: true }, /cannot match a whole payee name/],
      ["search_spending", { fiscal_year: "2025", payee_name: "acme", payee_match: "exact", agency_code: "826" }, /agency code 826, and Checkbook NYC's live API cannot match a whole payee name/],
      ["search_spending", { fiscal_year: "2025", keyword: "x" }, /keyword works only with entity/], ["search_spending", { fiscal_year: "2025", spending_category: "s8" }, /Add entity="nycha"/],
      ["sum_spending", { group_by: "funding_source" }, /works only with entity="nycha"\. /], ["sum_spending", { group_by: "budget_name" }, /works only with entity="nycedc"\. /],
    ]) assert.match((await ask(tool, args)).text, says);
    assert.equal(calls.length, 0);
  });
});

test("the build stops at a check status or category it does not know", () => {
  const d = newDir();
  try {
    const refuses = (rows, re) => assert.throws(() => buildTable(d, "spending-nycha", rows), (e) => re.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "spending-nycedc", [], { downloads: 1 }), (e) => /--expect-rows must be a number, 1 or more/.test(String(e.stderr)));
    refuses([nychaCheck()], /a check is not the sum of its lines/); // $30 check, one line of $10
    refuses([nychaCheck({ Year: "2013", "Issue Date": "2013-05-06", "Check Amount": "10.00", "Check Status": "RECONCILED UNACCOUNTED" })], /RECONCILED UNACCOUNTED is not in 2010 to 2012/);
    refuses([nychaCheck({ Year: "2009", "Issue Date": "2009-05-06", "Check Amount": "10.00", "Check Status": "RECONCILED UNACCOUNTED" })], /RECONCILED UNACCOUNTED is not in 2010 to 2012/);
    for (const none of ["N/A", "-", ""]) refuses([nychaCheck({ "Document ID": none })], /every line but payroll's has its check's number/);
    refuses([nychaCheck({ "Amount Spent": "30.00" }), nychaCheck({ "Document ID": "D9", "Amount Spent": "30.00", Year: "2023", "Issue Date": "2023-01-02" })], /a year is missing in "Year"/);
    refuses([nychaCheck({ "Spending Category": "Payroll", "Document ID": "N/A", "Check Amount": "100.00", "Amount Spent": "60.00" })], /a payroll line has only its check's amount/);
    refuses([nychaCheck({ "Amount Spent": "30.00", "Issue Date": "2023-01-02" })], /a check is dated in another year than its file's/);
    // One check number on two payments that nothing tells apart.
    for (const o of [{ Vendor: "OTHER INC" }, { "Issue Date": "2025-03-05" }]) refuses([nychaCheck({ "Amount Spent": "20.00", "Check Amount": "30" }), nychaCheck(o)], /two payees or two dates/);
    // A void of another day has the amount below zero.
    refuses([nychaCheck({}), nychaCheck({ "Check Amount": "-30.00", "Amount Spent": "-30.00", "Check Status": "VOIDED", "Issue Date": "2025-03-05" })], /two payees or two dates/);
    assert.throws(() => buildTable(d, "spending-nycedc", [nycedcCheck({ "Other Government Entities": "TRUST FOR GOVERNORS ISLAND" })]), (e) => /does not know how to read/.test(String(e.stderr)));
    for (const o of [{ "Check Status": "LOST" }, { "Spending Category": "Gifts" }, { "Amount Spent": "1.005" }]) assert.throws(() => buildTable(d, "spending-nycha", [nychaCheck(o)]), (e) => /does not know how to read/.test(String(e.stderr)));
  } finally {
    removeDir(d);
  }
});

test("NYCHA: lines whose amount Checkbook NYC left blank are counted, and the answer says so", async () => {
  const d = newDir();
  try {
    build(d);
    buildTable(d, "spending-nycha", [nychaCheck({ "Amount Spent": "30.00" }), nychaCheck({ "Line Number": "2", "Amount Spent": "-", "Contract ID": "PO9" })]);
    await withCopies(d, async ({ ask }) => {
      const sum = (args) => ask("sum_spending", { entity: "nycha", ...args }).then((r) => r.json);
      assert.deepEqual((await sum({ contract_id: "PO9" })).totals, { records: 1, amount_spent: "0.00", records_without_an_amount: 1 });
      assert.deepEqual((await sum({ contract_id: "PO1000002" })).totals, { records: 1, amount_spent: "30.00" });
      assert.deepEqual((await sum({ group_by: "contract_id" })).groups, [{ contract_id: "PO1000002", records: 1, amount_spent: "30.00" }, { contract_id: "PO9", records: 1, amount_spent: "0.00", records_without_an_amount: 1 }]);
    });
  } finally {
    removeDir(d);
  }
});

test("a way to match without a name is refused, never answered for every payee or vendor", async () => {
  const both = newDir();
  try {
    build(both);
    buildContracts(both);
    await withCopies(both, async ({ ask, calls }) => {
      for (const [tool, args] of [["sum_spending", { payee_match: "exact" }], ["search_spending", { fiscal_year: "2025", payee_match: "exact", payee_name: "" }], ["search_contracts", { vendor_match: "exact" }], ["search_nycha_contracts", { vendor_match: "exact", vendor_name: "" }]]) {
        const r = await ask(tool, args);
        assert.equal(r.error, true, tool);
        assert.match(r.text, /_match needs a (payee|vendor)_name/);
      }
      assert.equal(calls.length, 0);
    });
  } finally {
    removeDir(both);
  }
});

test("a filter by payee name says which names it met, and an exact one which it left out: City, NYCEDC and NYCHA", async () => {
  await withCopies(dir, async ({ ask, calls }) => {
    for (const [args, exact, others, joined] of [
      [{ fiscal_year: "2025" }, "acme", ["ACME INC", "Acme Holdings"], 2],
      [{ entity: "nycedc" }, "Skanska USA", ["SKANSKA USA BUILDING"], 2],
      [{ entity: "nycha", spending_category: "s8" }, "housing", ["TWSP HOUSING AUTHORITY"], 1],
    ]) {
      for (const tool of ["search_spending", "sum_spending"]) {
        for (const more of tool === "sum_spending" ? [{}, { group_by: "fiscal_year" }] : [{}]) {
          const r = (await ask(tool, { ...args, ...more, payee_name: exact, payee_match: "exact" })).json;
          assert.deepEqual(r.other_payee_names_not_counted.names.map((x) => x.name), others, `${tool} ${JSON.stringify(args)}`);
          assert.match(r.other_payee_names_not_counted.note, /NOT in the counts and sums here\. To include (it|them), leave out payee_match/);
          const all = (await ask(tool, { ...args, ...more, payee_name: exact })).json;
          assert.equal(all.payee_names_counted?.names.length ?? 1, joined);
        }
      }
    }
    // Sub-vendor records are not in a sum, so their names are not in its list.
    assert.ok(!("payee_names_counted" in (await ask("sum_spending", { fiscal_year: "2025", payee_name: "SMALL SUB" })).json));
    // People are in NYCHA's list, as everybody else.
    assert.ok((await ask("sum_spending", { entity: "nycha", payee_name: "pat roe" })).json.payee_names_counted.names.some((x) => x.name === "PAT ROE, CITY MARSHAL"));
    assert.equal(calls.length, 0);
  });
});

test("the same records in another order make the same file, and a new range of years needs no change", async () => {
  const d = newDir();
  try {
    // Alike in every column the file is sorted by first.
    const rows = ["1", "2", "3", "4"].map((n) => nychaCheck({ Year: "2010", "Issue Date": "2010-05-06", "Check Status": "RECONCILED UNACCOUNTED", "Amount Spent": `${n}.00`, "Check Amount": "10.00", "Expense Category": `CATEGORY ${n}` }));
    const next = nychaCheck({ "Document ID": "D9", Year: "2011", "Issue Date": "2011-05-06", "Amount Spent": "30.00" });
    const hash = (list) => (buildTable(d, "spending-nycha", list), JSON.parse(readFileSync(join(d, "spending-nycha", "current.json"), "utf8")).sha256);
    assert.equal(hash([...rows, next]), hash([next, ...[...rows].reverse()]));
    await withCopies(d, async ({ ask }) => {
      const r = (await ask("sum_spending", { entity: "nycha" })).json;
      assert.deepEqual(r.totals, { records: 5, amount_spent: "40.00" });
      assert.match(r.answered_by, /2010 to 2011/);
      assert.match(r.note, /marks almost no check as voided before July 2019.*RECONCILED UNACCOUNTED is on most checks of 2010 to 2012/);
      // Only a question that can reach those years needs the notes.
      for (const [args, voids, status] of [
        [{ issue_date_from: "2011-01-01" }, true, true], [{ fiscal_year: "2011" }, true, true],
        [{ group_by: "fiscal_year" }, true, true],
      ]) {
        const { text } = await ask("sum_spending", { entity: "nycha", ...args });
        assert.deepEqual([/before July 2019/.test(text), /UNACCOUNTED/.test(text)], [voids, status], JSON.stringify(args));
      }
      const table = { facts: [[{ k: "fiscal_year", n: "2010" }, { k: "fiscal_year", n: "2026" }]] };
      const about = (...criteria) => { const note = NYCHA_SPENDING.adding(table, criteria); return [/before July 2019/.test(note), /UNACCOUNTED/.test(note)]; };
      assert.deepEqual(about({ name: "fiscal_year", value: "2019" }), [true, false]);
      assert.deepEqual(about({ name: "fiscal_year", value: "2020" }), [false, false]);
      assert.deepEqual(about({ name: "issue_date", start: "2019-06-30" }), [true, false]);
      assert.deepEqual(about({ name: "issue_date", start: "2019-07-01" }), [false, false]);
      assert.deepEqual(about({ name: "fiscal_year", value: "2019" }, { name: "issue_date", start: "2019-08-01" }), [false, false]);
    });
    await withCopies(dir, async ({ ask }) => assert.doesNotMatch((await ask("sum_spending", { entity: "nycha" })).json.note, /July 2019|UNACCOUNTED/));
    // The answer itself follows the question: this copy has 2019 and 2020.
    buildTable(d, "spending-nycha", ["2019", "2020"].map((y) => nychaCheck({ "Document ID": `Y${y}`, Year: y, "Issue Date": `${y}-02-03`, "Check Amount": "10.00" })));
    await withCopies(d, async ({ ask }) => {
      for (const [args, voids] of [[{}, true], [{ fiscal_year: "2019" }, true], [{ fiscal_year: "2020" }, false]]) assert.equal(/before July 2019/.test((await ask("sum_spending", { entity: "nycha", ...args })).json.note), voids, JSON.stringify(args));
    });
    // One check number on two payments of two amounts, each the sum of its lines.
    const two = [["1", "4.00", "4.00"], ["1", "6.00", "9.00"], ["2", "3.00", "9.00"]].map(([line, spent, check]) => nychaCheck({ "Line Number": line, "Amount Spent": spent, "Check Amount": check }));
    buildTable(d, "spending-nycha", two);
    assert.throws(() => buildTable(d, "spending-nycha", two.slice(0, 2)), (e) => /a check is not the sum of its lines/.test(String(e.stderr)));
    // And one of them voided: the other still counts.
    const voided = [["10.00", "10.00", "RECONCILED"], ["4.00", "4.00", "RECONCILED"], ["-", "-4.00", "VOIDED"]].map(([spent, check, status]) => nychaCheck({ "Amount Spent": spent, "Check Amount": check, "Check Status": status }));
    buildTable(d, "spending-nycha", voided);
    await withCopies(d, async ({ ask }) => assert.deepEqual((await ask("sum_spending", { entity: "nycha" })).json.totals, { records: 1, amount_spent: "10.00" }));
  } finally {
    removeDir(d);
  }
});

test("NYCHA: a page far down has the records a plain sort has there", async () => {
  const d = newDir();
  try {
    const rows = Array.from({ length: 20_300 }, (_, i) => {
      const spent = `${(i * 7919) % 1000}.00`;
      return nychaCheck({ "Document ID": `D${i}`, "Issue Date": new Date(Date.UTC(2025, 0, 1 + (i % 90))).toISOString().slice(0, 10), "Amount Spent": spent, "Check Amount": spent });
    });
    buildTable(d, "spending-nycha", rows);
    // Newest first, then largest, then as in the file: by document.
    const id = (r) => r["Document ID"];
    const want = rows.map((r) => ({ id: id(r), day: r["Issue Date"], spent: Number(r["Amount Spent"]) })).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.spent - a.spent || (a.id < b.id ? -1 : 1)));
    await withCopies(d, async ({ ask }) => {
      let twoDays = 0;
      // 20,000 records down is where the other way of finding a page starts.
      for (const [page, page_size] of [[199, 100], [200, 100], [201, 100], [202, 100], [203, 100], [204, 100], [40, 500], [41, 500]]) {
        const { records } = (await ask("search_spending", { entity: "nycha", page, page_size })).json;
        assert.deepEqual(records.map((r) => ({ id: r.document_id, day: r.issue_date, spent: Number(r.amount_spent) })), want.slice((page - 1) * page_size, page * page_size), `page ${page} of ${page_size}`);
        if (page > 200 && new Set(records.map((r) => r.issue_date)).size > 1) twoDays++;
      }
      assert.ok(twoDays > 0, "a far page has records of two days");
    });
  } finally {
    removeDir(d);
  }
});
