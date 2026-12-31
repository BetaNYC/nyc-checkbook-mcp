// #77, #38, #8: contracts from BetaNYC's local copies, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TABLES } from "../scripts/local-data/tables.mjs";
import { OTHER_COPIES } from "../dist/tools.js";
import { serverInstructions, SERVER_INSTRUCTIONS } from "../dist/betanyc.js";
import { newDir, removeDir } from "./helpers/local-data.mjs";
import { buildContracts, buildTable, CITY, city, edc, nycha, nychaCheck, pending, sub, withCopies } from "./helpers/local-tables.mjs";
import { freshUpstream } from "./helpers/upstream.mjs";

let dir;
before(() => {
  dir = newDir();
  buildContracts(dir);
});
after(() => removeDir(dir));

const withTools = (fn, d = dir, limits) => withCopies(d, fn, limits);
const ids = (r) => r.json.records.map((x) => x.prime_contract_id ?? x.contract_id).sort();

test("each contract is counted once, apart from delivery orders, sub-vendors and revenue (#38)", async () => {
  await withTools(async ({ ask, calls }) => {
    const r = await ask("search_contracts", {});
    assert.equal(r.json.total_records, 5);
    assert.deepEqual(ids(r), ["CT105620250000001", "CT182620210000006", "CT185020250000002", "CTA105620250000004", "MA104020200000003"]);
    assert.deepEqual(r.json.counts.map((c) => [c.kind, c.count, c.current_amount]), [["contracts", 3, "900200.10"], ["master agreements", 1, "5000.00"], ["orders under a master agreement", 1, "70.00"]]);
    assert.deepEqual(r.json.also_match_but_not_counted, [{ kind: "delivery orders", count: 2 }, { kind: "revenue contracts", count: 1 }, { kind: "sub-vendor records", count: 4 }]);
    assert.ok(r.json.notes.some((n) => /Never add master agreements/.test(n)));
    const four = r.json.records.find((x) => x.prime_contract_id === "CT182620210000006");
    assert.deepEqual([four.prime_contract_version, four.prime_vendor_spent_to_date], ["21", "7.00"]);
    // amount_min lets no $0 record through.
    const big = await ask("search_contracts", { amount_min: 500000 });
    assert.deepEqual([big.json.total_records, ids(big)], [1, ["CT185020250000002"]]);
    assert.equal(calls.length, 0);
    assert.match(r.json.answered_by, /BetaNYC's copy of Checkbook NYC's registered City contracts, downloaded 2026-12-20/);
    assert.equal(r.json.source.as_of, "2026-12-20");
    assert.match(r.text, /BetaNYC modified this data: made a smaller file/);
    assert.equal((await ask("search_contracts", { category: "all" })).json.total_records, 6);
    assert.deepEqual((await ask("search_contracts", { category: "revenue", fiscal_year: "2025" })).json.records.map((x) => x.contract_id), ["RCT184620250000005"], "the search the API cannot answer");
  });
});

test("each filter gives exactly the contracts it should", async () => {
  const prime = CITY.filter((c) => c["Vendor Record Type"] === "Prime Vendor" && !["DO1", "RCT1"].includes(c["Document Code"]) && !(c["Prime Contract ID"] === "CT182620210000006" && !(c["Prime Contract Version"] === "21" && c["Prime Vendor Spend to Date"] === "7.00")));
  const reg = (c) => c["Prime Contract Registration Date"];
  const cases = [
    [{ vendor_name: "acme" }, (c) => /acme/i.test(c["Prime Vendor"])],
    [{ vendor_name: "acme inc", vendor_match: "exact" }, (c) => c["Prime Vendor"] === "ACME INC"],
    [{ vendor_name: "acme", vendor_match: "exact" }, () => false],
    [{ vendor_name: "100%" }, (c) => c["Prime Vendor"].includes("100%")],
    [{ vendor_name: "_CME" }, () => false],
    [{ vendor_name: "') or 1=1 --" }, () => false],
    [{ agency_code: "826" }, (c) => c["Prime Contracting Agency"] === "Department of Environmental Protection"],
    [{ agency_code: "police department" }, (c) => c["Prime Contracting Agency"] === "Police Department"],
    [{ fiscal_year: "2025" }, (c) => reg(c) >= "2024-07-01" && reg(c) <= "2025-06-30"],
    [{ fiscal_year: "2026" }, (c) => reg(c) >= "2025-07-01"], // registered on the first day of the year
    [{ fiscal_year: "2020" }, (c) => reg(c) === "2020-06-30"], // and on the last
    [{ vendor_name: "acme", fiscal_year: "2025" }, (c) => /acme/i.test(c["Prime Vendor"]) && reg(c) === "2024-08-01"],
    [{ registration_date_from: "2024-08-01", registration_date_to: "2025-07-01" }, (c) => reg(c) >= "2024-08-01" && reg(c) <= "2025-07-01"],
    [{ mwbe_category: "Women (Non-Minority)" }, () => false],
    [{ start_date_to: "2020-12-31" }, (c) => c["Prime Contract Start Date"] <= "2020-12-31"],
    [{ mwbe_category: "4~5~10" }, (c) => c["Prime Vendor M/WBE Category"] === "Asian American"],
    [{ mwbe_category: "asian american" }, (c) => c["Prime Vendor M/WBE Category"] === "Asian American"],
    [{ industry: "2" }, (c) => c["Prime Contract Industry"] === "Goods"],
    [{ contract_includes_sub_vendors: 1 }, (c) => c["Contract Includes Sub Vendors"] === "Yes"],
    [{ purpose: "Bridge" }, (c) => c["Prime Contract Purpose"] === "BRIDGE WORK"],
    [{ pin: "PIN" }, () => false],
    [{ pin: "PIN2" }, (c) => c["Prime Contract PIN"] === "PIN2"],
    [{ end_date_from: "2099-01-01" }, (c) => c["Prime Contract End Date"] === "2119-12-31"], // beyond the end the API's range gets
    [{ amount_min: 70, amount_max: 100 }, (c) => +c["Prime Contract Current Amount"] >= 70 && +c["Prime Contract Current Amount"] <= 100],
    [{ parent_contract_id: "MMA185720200000009" }, (c) => c["Parent Contract ID"] === "MMA185720200000009"],
  ];
  await withTools(async ({ ask, calls }) => {
    for (const [args, want] of cases) {
      const r = await ask("search_contracts", args);
      assert.equal(r.error, false, r.text);
      const expect = prime.filter(want).map((c) => c["Prime Contract ID"]).sort();
      assert.deepEqual(ids(r), expect, JSON.stringify(args));
      assert.equal(r.json.total_records, expect.length, JSON.stringify(args));
      if (args.fiscal_year) assert.ok(r.json.notes.some((n) => /BetaNYC's own reading/.test(n)), "the year is labeled as ours");
      if (args.vendor_name) assert.ok(r.json.notes.some((n) => /does not prove/.test(n)));
    }
    assert.equal(calls.length, 0);
  });
});

test("sub-vendors: their own names, categories, amounts and status, and beside their contract (#8)", async () => {
  await withTools(async ({ ask, calls }) => {
    const r = await ask("search_contracts", { records: "sub_vendors", vendor_name: "acme" });
    assert.deepEqual(r.json.records.map((x) => [x.sub_vendor, x.prime_vendor, x.sub_contract_current_amount, x.sub_contract_status]), [["ACME PAINT", "Acme Builders", "60.00", "ACCO Rejected Subcontract"]]);
    const g = await ask("search_contracts", { records: "sub_vendors", group_by: "mwbe_category" });
    assert.deepEqual(g.json.groups, [
      { mwbe_category: "Women (Non-Minority)", records: 1, current_amount: "60.00", spent_to_date: "4.00" }, { mwbe_category: "Black American + Women (Non-Minority)", records: 1, current_amount: "40.00", spent_to_date: "4.00" },
      { mwbe_category: "Non-M/WBE", records: 2, current_amount: "1.00", spent_to_date: "0.00" },
    ]);
    assert.equal(g.json.counts[0].current_amount, "101.00", "a subcontract the download repeats is counted once");
    for (const [mwbe_category, n] of [["2", 1], ["9", 2], ["women (non-minority)", 2], ["7", 2]]) assert.equal((await ask("search_contracts", { records: "sub_vendors", mwbe_category })).json.total_records, n, mwbe_category);
    assert.equal((await ask("search_contracts", { records: "sub_vendors", fiscal_year: "2026" })).json.total_records, 3, "a missing registration date comes from the contract");
    for (const args of [{ award_method: "SOLE SOURCE" }, { contract_type: "PROGRAMS" }]) assert.equal((await ask("search_contracts", { records: "sub_vendors", ...args })).json.total_records, 3, "and so do its award method and type");
    assert.equal((await ask("search_contracts", { records: "sub_vendors", mwbe_category: "Black American + Women (Non-Minority)" })).json.total_records, 1, "a label a group shows can be searched");
    assert.ok(g.json.notes.some((n) => /rejected or canceled/.test(n)));
    assert.equal((await ask("search_contracts", { records: "sub_vendors", group_by: "prime_vendor" })).json.groups[0].prime_vendor, "Acme Builders");
    const w = await ask("search_contracts", { contract_id: "CT185020250000002", include_sub_vendors: true });
    assert.equal(w.json.total_records, 1);
    assert.deepEqual([w.json.records[0].sub_vendor_records, w.json.records[0].sub_vendors.map((s) => s.sub_vendor)], [3, ["ACME PAINT", "SMALL SUB LLC", "NO DATE LLC"]]);
    const one = await ask("get_contract", { contract_id: "CT185020250000002" });
    assert.deepEqual([one.json.sub_vendor_records, one.json.sub_vendors.length], [3, 3]);
    assert.equal(calls.length, 0);
  });
});

test("groups: master agreements apart, time in order, pages of groups", async () => {
  await withTools(async ({ ask }) => {
    const g = (await ask("search_contracts", { group_by: "vendor" })).json;
    assert.deepEqual(g.groups[0].vendor, "Acme Builders");
    const acme = g.groups.find((x) => x.vendor === "ACME INC");
    assert.deepEqual(acme, {
      vendor: "ACME INC", contracts: 1, contract_amount: "100.00", contract_spent: "10.00", orders: 1, order_amount: "70.00", order_spent: "10.00", master_agreements: 1, master_agreement_ceilings: "5000.00",
      contracts_registered_after_start: 1, contracts_median_days_from_start_to_registration: "31.0",
    });
    const both = (await ask("search_contracts", { group_by: "agency", category: "all", agency_code: "846" })).json.groups;
    assert.deepEqual([both[0].contracts, both[0].contract_amount, both[0].revenue_contracts, both[0].revenue_amount], [0, "0.00", 1, "11.00"], "money in is never added to money out");
    assert.deepEqual((await ask("search_contracts", { group_by: "agency", category: "revenue" })).json.groups, [{ agency: "Department of Parks and Recreation", revenue_contracts: 1, revenue_amount: "11.00" }]);
    assert.equal(g.total_groups, 3);
    assert.match(g.showing, /groups 1 to 3 of 3/);
    const page = (await ask("search_contracts", { group_by: "vendor", page_size: 1, page: 2 })).json;
    assert.deepEqual([page.groups.length, page.groups[0].vendor, page.has_more], [1, g.groups[1].vendor, true]);
    const years = (await ask("search_contracts", { group_by: "fiscal_year" })).json;
    assert.deepEqual(years.groups.map((x) => x.fiscal_year), ["2020", "2021", "2025", "2026"]);
    assert.ok(years.notes.some((n) => /own reading/.test(n)));
    const r = (await ask("search_contracts", { contract_id: "CT105620250000001" })).json;
    assert.equal(r.records[0].days_from_start_to_registration, "31");
    assert.deepEqual([r.counts[0].registered_after_start, r.counts[0].median_days_from_start_to_registration], [1, "31.0"]);
  });
});

test("a contract is found by its number whatever kind it is; one the copy lacks goes to the live API", async () => {
  await withTools(async ({ ask, calls }) => {
    assert.deepEqual(ids(await ask("search_contracts", { contract_id: "DO104020250000001" })), ["DO104020250000001"]);
    for (const records of [undefined, "contracts"]) assert.deepEqual(ids(await ask("search_contracts", { contract_id: "RCT184620250000005", ...(records ? { records } : {}) })), ["RCT184620250000005"]);
    assert.equal((await ask("search_contracts", { contract_id: "CT185820140000099", records: "sub_vendors" })).json.total_records, 1);
    const m = (await ask("get_contract", { contract_id: "MA104020200000003" })).json;
    // A contract that is there, but not under the other filters, is "no records", with nothing sent.
    for (const args of [{ agency_code: "040" }, { vendor_name: "nobody" }, { parent_contract_id: "MA1" }, { group_by: "vendor", fiscal_year: "2020" }]) {
      const r = await ask("search_contracts", { contract_id: "CT105620250000001", ...args });
      assert.match(r.json.showing, /No records match/, JSON.stringify(args));
    }
    assert.deepEqual(m.orders_under_it, [{ kind: "delivery orders", count: 2, spent_to_date: "4.00" }]);
    assert.equal((await ask("get_contract", { contract_id: "RCT184620250000005" })).json.records[0].contract_id, "RCT184620250000005");
    assert.equal((await ask("search_contracts", { records: "delivery_orders", parent_contract_id: "MA104020200000003" })).json.total_records, 2);
    for (const [args, says] of [
      [{ contract_id: "CT105620279999999", group_by: "vendor" }, /no such contract\. It may be newer than the copy: leave out group_by/], [{ contract_id: "CT105620250000001", category: "revenue" }, /not a revenue contract/],
      [{ records: "delivery_orders", category: "revenue" }, /Revenue contracts have no delivery orders/], [{ records: "delivery_orders", fiscal_year: "2025", amount_min: 1 }, /fiscal_year and amount_min cannot be used/],
      [{ records: "delivery_orders", group_by: "fiscal_year" }, /group_by="fiscal_year" cannot be used/], [{ records: "delivery_orders", group_by: "sub_contract_status" }, /Only sub-vendor records have/],
      [{ status: "pending", registration_date_from: "2026-01-01", live: true }, /only for registered/], [{ received_date_to: "2026-01-01", live: true }, /only for pending/], [{ status: "pending", registration_date_from: "2026-01-01", contract_includes_sub_vendors: 1 }, /registration_date_from and contract_includes_sub_vendors are only for registered/],
      [{ received_date_from: "2026-01-01" }, /received_date_from is only for pending/],
    ]) assert.match((await ask("search_contracts", args)).text, says);
    assert.match((await ask("get_contract", { contract_id: "CT105620250000001", category: "revenue" })).text, /not a revenue contract/);
    assert.equal(calls.length, 0);
    for (const tool of ["search_nycha_contracts", "search_nycedc_contracts"]) assert.match((await ask(tool, { contract_id: "PO9999999999" })).json.answered_by, /no such contract/);
    assert.match((await ask("search_nycedc_contracts", { entity_contract_number: "E99" })).json.answered_by, /no such contract/);
    assert.equal(calls.length, 3);
    // A revenue contract's number asks the API's revenue list, whatever the category says.
    for (const tool of ["get_contract", "search_contracts"]) await ask(tool, { contract_id: "RCT199999999999999" });
    assert.equal(calls.length, 5);
    assert.ok(calls.slice(3).every((body) => body.includes("<value>revenue</value>")));
    // The copy has only a sub-vendor's record of this one.
    for (const tool of ["get_contract", "search_contracts"]) assert.match((await ask(tool, { contract_id: "CT185820140000099" })).json.answered_by, /no such contract/);
    assert.equal(calls.length, 7);
    calls.length = 0;
    for (const tool of ["get_contract", "search_contracts"]) {
      const r = await ask(tool, { contract_id: "CT105620279999999" });
      assert.match(r.json.answered_by, /^Checkbook NYC's live API: BetaNYC's copy has no such contract\.$/);
      assert.equal(r.json.source.as_of_kind, "retrieved");
    }
    assert.equal(calls.length, 2);
  });
});

test("what only the live API can answer goes there and says so; what only the copy can answer never does", async () => {
  await withTools(async ({ ask, calls }) => {
    for (const [tool, args, why] of [
      ["search_contracts", { vendor_code: "0001" }, /cannot filter by vendor_code/],
      ["search_contracts", { award_method: "z9" }, /no award method "z9"/],
      ["search_contracts", { contract_includes_sub_vendors: 0 }, /knows only contract_includes_sub_vendors=1/],
      ["search_contracts", { registration_date_from: "2026-12-21" }, /downloaded on 2026-12-20/],
      ["search_contracts", { fiscal_year: "2028" }, /has nothing for year 2028: its last is 2026/],
      ["search_nycha_contracts", { fiscal_year: "2028", pin: "1" }, /has nothing for year 2028: its last is 2027/],
      ["search_nycha_contracts", { vendor_code: "9", fiscal_year: "2025" }, /cannot filter by vendor_code/],
      ["search_nycedc_contracts", { expense_category: "1" }, /cannot filter by expense_category/],
      ["search_nycha_contracts", { responsibility_center: "001" }, /no responsibility center "001"/],
    ]) {
      const n = calls.length;
      const r = await ask(tool, args);
      assert.equal(calls.length, n + 1, JSON.stringify(args));
      assert.match(r.json.answered_by, why);
    }
    const n = calls.length;
    for (const [args, says] of [
      [{ vendor_name: "acme", vendor_code: "0001" }, /cannot filter by vendor_code\. Leave that filter out/],
      [{ vendor_code: "0001", agency_code: "Police Department" }, /cannot filter by vendor_code, and the live API takes agency_code only as a code, not a name/],
      [{ live: true, agency_code: "police department" }, /only as a code/],
      [{ live: true, award_method: "SOLE SOURCE" }, /^Error: The live API takes award_method only as a code/],
      [{ vendor_name: "acme", live: true }, /vendor_name works only with BetaNYC's copy/],
      [{ vendor_name: "acme", group_by: "agency", live: true }, /vendor_name and group_by work only/],
      [{ status: "pending", records: "sub_vendors" }, /Pending contracts have no sub-vendor records here/],
      [{ status: "pending", group_by: "fiscal_year" }, /Pending contracts can be grouped by vendor/], [{ status: "pending", group_by: "sub_contract_status" }, /Pending contracts can be grouped by vendor/],
      [{ registration_date_from: "2025-02-30" }, /not a real date/],
      [{ amount_min: 5, amount_max: 1 }, /more than amount_max/],
      [{ page_size: 5000 }, /at most 1,000 from BetaNYC's copy/],
      [{ vendor: "acme" }, /use 'vendor_name'/],
    ]) {
      const r = await ask("search_contracts", args);
      assert.equal(r.error, true, JSON.stringify(args));
      assert.match(r.text, says);
    }
    for (const args of [{ industry: "Repair", vendor_code: "9" }, { industry: "repair", live: true }]) assert.match((await ask("search_nycha_contracts", args)).text, /live API takes industry only as a code/, "a short name the copy knows");
    assert.equal(calls.length, n);
    const live = await ask("search_contracts", { fiscal_year: "2025", live: true });
    assert.equal(calls.length, n + 1);
    assert.ok(!("answered_by" in live.json));
  });
});

test("a pending contract whose versions differ is in the group of the latest one only", async () => {
  const d = newDir();
  try {
    buildTable(d, "contracts-pending", [pending(), pending({ Version: "3", "Received Date": "2026-12-10", Industry: "Professional Services", "Current Amount": "34.00" })]);
    await withTools(async ({ ask }) => {
      const groups = async (args = {}) => { const { json } = await ask("search_contracts", { status: "pending", group_by: "industry", ...args }); return [json.total_groups, json.groups.map((g) => [g.industry, g.contracts, g.contract_amount])]; };
      assert.deepEqual(await groups(), [1, [["Professional Services", 1, "34.00"]]]);
      assert.deepEqual(await groups({ received_date_to: "2026-12-05" }), [1, [["Goods", 1, "12.00"]]], "the latest that matches");
    }, d);
  } finally {
    removeDir(d);
  }
});

test("pending contracts", async () => {
  await withTools(async ({ ask, calls }) => {
    const r = (await ask("search_contracts", { status: "pending" })).json;
    assert.equal(r.total_records, 3);
    assert.deepEqual(r.records.map((x) => [x.contract_id, x.version, x.received_date]), [["CTR10220270000001", "3", "2026-12-10"], ["CTR10220270000001", "2", "2026-12-01"], ["CT110220270000003", "2", "2026-12-01"]]);
    // Two versions of one contract: counted once, and only the latest that matches is added up.
    assert.deepEqual(r.counts, [{ kind: "contracts", count: 2, pending_versions: 3, current_amount: "17.00" }]);
    assert.deepEqual((await ask("search_contracts", { status: "pending", group_by: "vendor" })).json.groups[0], { vendor: "ACME INC", contracts: 2, contract_amount: "17.00", orders: 0, order_amount: "0.00", master_agreements: 0, master_agreement_ceilings: "0.00" });
    assert.equal((await ask("search_contracts", { status: "pending", received_date_to: "2026-12-05", purpose: "tea" })).json.counts[0].current_amount, "12.00");
    assert.equal((await ask("search_contracts", { status: "pending", parent_contract_id: "MA1X" })).json.total_records, 1);
    assert.equal((await ask("search_contracts", { status: "pending", agency_code: "102", award_method: "competitive bid", received_date_from: "2026-12-05" })).json.total_records, 1);
    for (const args of [{}, { category: "revenue" }]) assert.equal((await ask("search_contracts", { status: "pending", contract_id: "MAR06820238200436", ...args })).json.total_records, 1, "a revenue contract whose number does not say so");
    for (const args of [{}, { category: "revenue" }]) assert.equal((await ask("get_contract", { status: "pending", contract_id: "MAR06820238200436", ...args })).json.total_records, 1);
    // Its group has its money, and a category the caller gives is a filter.
    const g = (await ask("search_contracts", { status: "pending", contract_id: "MAR06820238200436", group_by: "vendor" })).json;
    assert.deepEqual([g.groups[0].revenue_contracts, g.groups[0].revenue_amount], [1, "12.00"]);
    const not = (await ask("search_contracts", { status: "pending", contract_id: "MAR06820238200436", category: "expense" })).json;
    assert.deepEqual([not.total_records, not.also_match_but_not_counted], [0, [{ kind: "revenue contracts", count: 1 }]]);
    assert.match((await ask("get_contract", { status: "pending", contract_id: "CT110220270000003", category: "revenue" })).text, /CT110220270000003 is not a revenue contract\. Leave out category/);
    assert.match((await ask("get_contract", { contract_id: "RCT184620250000005", category: "expense" })).text, /is not an expense contract/);
    assert.equal((await ask("get_contract", { status: "pending", contract_id: "RCT184620270000002" })).json.total_records, 1);
    assert.equal(calls.length, 0);
  });
});

test("NYCHA: contracts, releases and lines are never added together", async () => {
  await withTools(async ({ ask, calls }) => {
    const r = (await ask("search_nycha_contracts", {})).json; // refused with the live API alone
    assert.deepEqual([r.total_records, r.counts[0].current_amount], [3, "26.00"]);
    assert.deepEqual(r.also_match_but_not_counted, [{ kind: "lines", count: 3 }, { kind: "releases", count: 1 }]);
    assert.equal(r.records[1].contract_id, "PO1000002");
    assert.equal((await ask("search_nycha_contracts", { contract_id: "PO1000002" })).json.counts[0].current_amount, "5.00", "a purchase order the download repeats is counted once");
    assert.equal((await ask("search_nycha_contracts", { fiscal_year: "2027" })).json.total_records, 1, "a start after the download");
    // Titles and notes as Checkbook NYC publishes them.
    assert.deepEqual(r.records.map((x) => x.purpose), ["ROOF WORK@SITE - pat.worker@nycha.example.gov (212) 555-0100, (212)555-0101 or 212-555-0102, QUOTE 2030568027", "MOVING PAT TENANT", "SUPPLIES"]);
    assert.equal((await ask("search_nycha_contracts", { purpose: "tenant" })).json.total_records, 1);
    for (const args of [{ responsibility_center: "RED HOOK EAST" }, { group_by: "funding_source" }]) assert.match((await ask("search_nycha_contracts", args)).text, /Only lines have a/);
    assert.equal((await ask("search_nycha_contracts", { records: "lines", responsibility_center: "red hook east" })).json.total_records, 2);
    const lines = (await ask("search_nycha_contracts", { records: "lines", vendor_name: "fastenal" })).json;
    assert.deepEqual(lines.records.map((x) => [x.line_number, x.item_description, x.line_invoiced_amount]), [["1", "SOAP", "20.00"], ["2", "SOAP", ""]]);
    assert.deepEqual([lines.counts[0].invoiced_amount, lines.counts[0].without_invoiced_amount], ["20.00", 1], "a missing amount is not $0, and the sum says so");
    const alone = (await ask("search_nycha_contracts", { records: "lines", contract_id: "BA3000004" })).json;
    assert.deepEqual([alone.counts[0].invoiced_amount, alone.counts[0].without_invoiced_amount], ["", 1]);
    // The year is the calendar year of approval, or of the start.
    assert.deepEqual(ids({ json: (await ask("search_nycha_contracts", { fiscal_year: "2025" })).json }), ["PO1000002"]);
    assert.deepEqual(ids({ json: (await ask("search_nycha_contracts", { fiscal_year: "2024" })).json }), ["BA1000001"]);
    const g = (await ask("search_nycha_contracts", { group_by: "vendor" })).json;
    assert.deepEqual(g.groups, [{ vendor: "FASTENAL COMPANY", contracts: 1, current_amount: "20.00", invoiced_amount: "20.00", without_invoiced_amount: 0 }, { vendor: "ACME INC", contracts: 1, current_amount: "5.00", invoiced_amount: "20.00", without_invoiced_amount: 0 }, { vendor: "FUTURE CO INC", contracts: 1, current_amount: "1.00", invoiced_amount: "20.00", without_invoiced_amount: 0 }]);
    assert.equal(calls.length, 0);
  });
});

test("NYCEDC: contracts are counted once, and amounts are not added up", async () => {
  await withTools(async ({ ask, calls }) => {
    const r = (await ask("search_nycedc_contracts", { vendor_name: "skanska" })).json;
    assert.deepEqual(r.counts, { contracts: 1, master_agreements: 0, commodity_lines: 2 });
    assert.equal(r.total_records, 2);
    assert.match(r.answered_by, /do not add them up/);
    const g = (await ask("search_nycedc_contracts", { group_by: "vendor" })).json;
    assert.deepEqual(g.groups.map((x) => [x.vendor, x.contracts, x.lines]), [["Skanska USA", 1, 2], ["To Be Announced", 1, 1], ["Master Co", 0, 0]]);
    assert.deepEqual((await ask("search_nycedc_contracts", {})).json.counts, { contracts: 2, master_agreements: 1, commodity_lines: 3 }, "master agreements apart");
    assert.deepEqual((await ask("search_nycedc_contracts", { fiscal_year: "2025" })).json.counts, { contracts: 1, master_agreements: 0, commodity_lines: 2 });
    assert.equal(calls.length, 0);
  });
});

test("each table works alone: a missing one goes to the live API and says so, or explains", async () => {
  const d = newDir();
  try {
    buildTable(d, "contracts-nycedc", [edc()]);
    await withTools(async ({ client, ask, calls }) => {
      assert.equal((await ask("search_nycedc_contracts", {})).json.counts.contracts, 1);
      assert.equal(calls.length, 0);
      const r = await ask("search_contracts", { fiscal_year: "2025", page_size: 5000 });
      assert.match(r.json.answered_by, /copy of Checkbook NYC's registered City contracts is not available on this server right now/);
      assert.equal(calls.length, 1);
      const v = await ask("search_contracts", { vendor_name: "acme" });
      assert.match(v.text, /not available on this server right now, and this server cannot ask Checkbook NYC's API for vendor_name/);
      assert.equal(calls.length, 1);
      const s = (await client.callTool({ name: "about_data", arguments: { topic: "nycedc-contracts-copy" } })).structuredContent.sources;
      assert.equal(s[0].as_of, "2026-12-20");
    }, d);
  } finally {
    removeDir(d);
  }
});

test("a canceled question sends nothing to Checkbook NYC", async () => {
  await withTools(async ({ client, calls }) => {
    for (const [name, args] of [["search_contracts", {}], ["get_contract", { contract_id: "CT1" }], ["search_nycha_contracts", { records: "lines" }], ["search_nycedc_contracts", {}]]) {
      const c = new AbortController();
      const p = client.callTool({ name, arguments: args }, undefined, { signal: c.signal });
      c.abort();
      await assert.rejects(p);
    }
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(calls.length, 0);
  });
});

test("without a copy nothing about the contracts tools changes; with one, the instructions say how to search by vendor", () => {
  assert.equal(serverInstructions(false), SERVER_INSTRUCTIONS);
  assert.match(serverInstructions(true), /search_contracts takes vendor_name/);
  assert.doesNotMatch(serverInstructions(true), /no vendor-name filter/);
});

test("the build script stops at a value it cannot read exactly, a new column, or a wrong count, and leaves no file", () => {
  const d = newDir();
  const refuses = (rows, re, opts) => assert.throws(() => buildTable(d, "contracts", rows, opts), (e) => re.test(String(e.stderr)));
  try {
    refuses([city({ "Prime Contract Current Amount": "10.005" })], /Prime Contract Current Amount: 1 records, for example "10\.005"/);
    refuses([city({ "Prime Contract Registration Date": "08\/01\/2024" })], /Registration Date/);
    refuses([city({ "Prime Contract Award Method": "BRAND NEW METHOD" })], /BRAND NEW METHOD/);
    refuses([city({ "Document Code": "ZZ9" })], /ZZ9/);
    refuses([city()], /1 rows; expected 2/, { expect: 2 });
    refuses([city()], /New: Surprise/, { columns: [...Object.keys(city()), "Prime Contract Expense Category", "Prime Contract APT PIN", "% Other Spending", "Prime OCA Number", "Surprise"] });
    for (const other of [{ "Sub Contract Current Amount": "41.00" }, { "Sub Contract Original Amount": "150.00" }]) refuses([city(), sub(), sub(other)], /1 repeated records do not say the same, for example CT185020250000002 001/);
    assert.throws(() => buildTable(d, "contracts-nycha", [nycha("Release"), nycha("Release")]), (e) => /more than once, for example BA1000001 1/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-pending", [pending(), pending({ "Current Amount": "9.00" })]), (e) => /more than once/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-pending", [pending(), pending({ Version: "02" })]), (e) => /Version: 1 records, for example "02"/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-nycedc", [edc()], { again: true }), (e) => /named by more than one --input/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-nycha", [nycha("Agreement"), nycha("Agreement", { "Contract Current Amount": "99999.99" })]), (e) => /do not say the same/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-nycha", [nycha("Agreement", { "Number of Releases": "2.6" })]), (e) => /Number of Releases: 1 records, for example "2\.6"/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-nycedc", [edc({ "Spent to date": "" })]), (e) => /Spent to date/.test(String(e.stderr)));
    assert.throws(() => buildTable(d, "contracts-pending", [pending({ "Received Date": "" })]), (e) => /Received Date/.test(String(e.stderr)));
    // The second file of a download has a column the first does not.
    assert.throws(() => buildTable(d, "contracts-nycedc", [edc()], { second: [edc({ Surprise: "x" })] }), (e) => /in2\.csv are not the ones this script knows\..* New: Surprise/.test(String(e.stderr)));
    assert.equal(existsSync(join(d, "contracts", "current.json")), false);
  } finally {
    removeDir(d);
  }
});

test("a question canceled while it waits for its turn at the live API sends nothing", async () => {
  await withTools(async ({ client, ask, calls }) => {
    await ask("search_contracts", { vendor_code: "0001" }); // the next request must wait a second for its turn
    assert.equal(calls.length, 1);
    for (const [name, args] of [
      ["search_contracts", { vendor_code: "0002" }], ["get_contract", { contract_id: "CT105620279999999" }], ["search_nycha_contracts", { vendor_code: "9" }], ["search_nycedc_contracts", { expense_category: "1" }], ["search_payroll", { fiscal_year: "2025" }],
    ]) {
      const c = new AbortController();
      const p = client.callTool({ name, arguments: args }, undefined, { signal: c.signal });
      setTimeout(() => c.abort(), 150); // past the copy, still in line
      await assert.rejects(p);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(calls.length, 1);
  });
});

test("a copy that is still being checked: ask again, and send nothing", async () => {
  await withTools(async ({ ask, calls }) => {
    const r = await ask("search_nycha_contracts", { industry: "Repair", live: true });
    assert.match(r.text, /still checking its copy of .*NYCHA contracts.* Try again in a minute/);
    assert.equal(calls.length, 0);
  }, dir, { waitMs: 0 });
});

test("a short name is not sent as a code while the copy is still being checked", async () => {
  await withTools(async ({ ask, calls }) => {
    assert.match((await ask("search_nycha_contracts", { industry: "Repair", live: true })).text, /only as a code/); // the first question, right after connecting
    assert.equal(calls.length, 0);
  });
});

test("a filter by vendor name says which names it met, and an exact one which it left out", async () => {
  const d = newDir();
  const names = ["X FUND LLC", "X FUND LLC, INC.", "X Fund LLC, Inc.", "FRIENDS OF THE X FUND LLC", "OTHER INC"];
  const id = (i) => `CT10562025000010${i}`;
  try {
    buildTable(d, "contracts", names.map((n, i) => city({ "Prime Contract ID": id(i), "Prime Vendor": n })));
    buildTable(d, "contracts-pending", names.map((n, i) => pending({ "Contract ID": id(i), "Document Code": "CT1", "Prime Vendor": n })));
    buildTable(d, "contracts-nycedc", names.map((n, i) => edc({ "Contract ID": id(i), "Prime Vendor": n })));
    buildTable(d, "contracts-nycha", names.map((n, i) => nycha("Agreement", { "Contract ID": `BA${i}`, Vendor: n })));
    await withTools(async ({ client, ask, calls }) => {
      for (const [tool, args] of [["search_contracts", {}], ["search_contracts", { status: "pending" }], ["search_nycedc_contracts", {}], ["search_nycha_contracts", {}], ["search_contracts", { group_by: "agency" }], ["search_nycha_contracts", { group_by: "vendor" }]]) {
        const counted = "contracts";
        const apart = tool === "search_nycedc_contracts" ? { master_agreements: 0 } : tool === "search_contracts" ? { orders: 0, master_agreements: 0 } : {};
        const exact = (await ask(tool, { ...args, vendor_name: "X Fund LLC", vendor_match: "exact" })).json;
        const left = exact.other_vendor_names_not_counted;
        assert.deepEqual(left.names, [{ name: "X Fund LLC, Inc.", [counted]: 2, ...apart }, { name: "FRIENDS OF THE X FUND LLC", [counted]: 1, ...apart }], `${tool} ${JSON.stringify(args)}`);
        assert.match(left.note, /^Only the exact name "X Fund LLC" is counted\. 2 other vendor names contain it and may be the same organization; they are NOT in the counts/);
        const all = (await ask(tool, { ...args, vendor_name: "X Fund LLC" })).json;
        assert.match(all.vendor_names_counted.note, /join 3 vendor names that contain "X Fund LLC"/);
        assert.deepEqual(all.vendor_names_counted.names.map((x) => x[counted]), [2, 1, 1]);
        // One name only, and a name nobody has: nothing to say.
        const one = (await ask(tool, { ...args, vendor_name: "OTHER INC", vendor_match: "exact" })).json;
        assert.ok(!("other_vendor_names_not_counted" in one) && !("vendor_names_counted" in one));
      }
      const none = (await ask("search_contracts", { vendor_name: "FUND", vendor_match: "exact" })).json;
      assert.equal(none.total_records, 0);
      assert.match(none.other_vendor_names_not_counted.note, /3 other vendor names contain it/);
      // Only names that meet the other filters.
      assert.ok(!("other_vendor_names_not_counted" in (await ask("search_contracts", { vendor_name: "X FUND LLC", vendor_match: "exact", agency_code: "056", purpose: "NOTHING LIKE IT" })).json));
      const { tools } = await client.listTools();
      for (const t of ["search_contracts", "search_nycedc_contracts", "search_nycha_contracts"]) assert.match(tools.find((x) => x.name === t).inputSchema.properties.vendor_match.description, /contains \(default, and the safer choice/);
      assert.equal(calls.length, 0);
    }, d);
  } finally {
    removeDir(d);
  }
});

test("#82: an agency spelled two ways is one group, and either name finds it; one contract also gives its rare fields", async () => {
  const d = newDir();
  try {
    buildTable(d, "contracts", [
      city({ "Prime Contract ID": "CT186620250000001", "Prime Contracting Agency": "Department of Consumer Affairs", "Prime OCA Number": "OCA7", "% Covid Spending": "5" }),
      city({ "Prime Contract ID": "CT186620250000002", "Prime Contracting Agency": "DEPT OF CONSUMER & WORKER PROTECTION" }),
    ]);
    await withTools(async ({ ask }) => {
      const { groups } = (await ask("search_contracts", { group_by: "agency" })).json;
      assert.deepEqual(groups.map((g) => [g.agency, g.contracts]), [["Department of Consumer & Worker Protection", 2]]);
      for (const agency_code of ["866", "Department of Consumer Affairs", "Department of Consumer & Worker Protection"]) assert.equal((await ask("search_contracts", { agency_code })).json.total_records, 2, agency_code);
      const [one] = (await ask("get_contract", { contract_id: "CT186620250000001" })).json.records;
      assert.deepEqual([one.prime_contracting_agency, one.prime_oca_number, one.percent_covid_spending], ["Department of Consumer Affairs", "OCA7", "5"]);
      assert.ok(!("prime_oca_number" in (await ask("search_contracts", { contract_id: "CT186620250000001" })).json.records[0]));
    }, d);
  } finally {
    removeDir(d);
  }
});

test("NYCHA lines: an order with one line listed two times is left out of the sums, and the answer says so", async () => {
  const d = newDir();
  try {
    const line = (o) => nycha("Line", { "Contract ID": "BA7", "Release Number": "756", ...o });
    const po = { "Contract ID": "PO7", "Purchase Order Type": "PURCHASE ORDER", "Release Number": "-", "Start Date": "-", "End Date": "-", Vendor: "PO CO INC" };
    buildTable(d, "contracts-nycha", [
      nycha("Agreement", { "Contract ID": "BA7" }), nycha("Release", { "Contract ID": "BA7", "Release Number": "756" }), line(), line(), // the release is $20, and so is each line
      nycha("Release", { "Contract ID": "BA7", "Release Number": "757", "Release Current Amount": "40.90" }), line({ "Release Number": "757" }), line({ "Release Number": "757", "Line Number": "2", "Line Invoiced Amount": "" }), // rounding, and a blank
      nycha("Agreement", { ...po, "Contract Current Amount": "20.00" }), nycha("Line", { ...po, "Release Number": "" }),
    ]);
    await withTools(async ({ ask }) => {
      const q = (args) => ask("search_nycha_contracts", { records: "lines", ...args }).then((r) => r.json);
      const all = await q({});
      assert.deepEqual(all.counts, [{ kind: "lines", count: 5, current_amount: "60.00", invoiced_amount: "40.00", without_invoiced_amount: 1, lines_left_out_of_current_amount: 2, lines_left_out_of_invoiced_amount: 2 }]);
      assert.ok(all.notes.some((n) => /do not add up to the order/.test(n)));
      assert.deepEqual(all.records.map((r) => `${r.current_amount_adds_up} ${r.invoiced_amount_adds_up}`).sort(), ["No No", "No No", "Yes Yes", "Yes Yes", "Yes Yes"]);
      const g = (await q({ group_by: "vendor" })).groups;
      assert.deepEqual(g.map((x) => [x.vendor, x.lines, x.current_amount, x.lines_left_out_of_current_amount]), [["FASTENAL COMPANY", 4, "40.00", 2], ["PO CO INC", 1, "20.00", undefined]]);
      const po7 = await q({ contract_id: "PO7" });
      assert.deepEqual([po7.counts[0].current_amount, "lines_left_out_of_current_amount" in po7.counts[0]], ["20.00", false]);
      assert.ok(!po7.notes.some((n) => /do not add up/.test(n)));
    }, d);
  } finally {
    removeDir(d);
  }
});

test("a filter some NYCHA records never have is refused or explained, never a bare zero", async () => {
  await withTools(async ({ ask, calls }) => {
    const q = (args) => ask("search_nycha_contracts", args);
    for (const [args, says] of [
      [{ purchase_order_type: "PURCHASE ORDER", start_date_from: "2020-01-01" }, /no start or end date in Checkbook NYC's file.*approved_date_from/],
      [{ purchase_order_type: "BLANKET AGREEMENT", approved_date_from: "2021-01-01" }, /no approval date of their own.*records="releases"/], [{ purchase_order_type: "FOOBAR", approved_date_from: "2021-01-01" }, /no purchase order type "FOOBAR"/],
    ]) assert.match((await q(args)).text, says);
    assert.ok((await q({ start_date_from: "2020-01-01" })).json.notes.some((n) => /Purchase orders are not in this answer/.test(n)));
    assert.ok((await q({ approved_date_from: "2021-01-01" })).json.notes.some((n) => /releases do, so they are not in this answer/.test(n)));
    assert.equal((await q({ purchase_order_type: "BLANKET AGREEMENT", approved_date_from: "2021-01-01", records: "releases" })).json.total_records, 1);
    // Purchase orders have a note on what they are for, so a search by it finds them.
    assert.deepEqual((await q({ purchase_order_type: "purchase order", purpose: "moving" })).json.records.map((x) => x.contract_id), ["PO1000002"]);
    assert.ok(!(await q({ purpose: "supplies" })).json.notes.some((n) => /Purchase orders/.test(n)));
    assert.equal(calls.length, 0);
  });
});

test("NYCEDC: the names a filter met count master agreements apart from contracts", async () => {
  await withTools(async ({ ask }) => {
    const r = (await ask("search_nycedc_contracts", { vendor_name: "a" })).json;
    assert.deepEqual(r.vendor_names_counted.names, [{ name: "Skanska USA", contracts: 1, master_agreements: 0 }, { name: "To Be Announced", contracts: 1, master_agreements: 0 }, { name: "Master Co", contracts: 0, master_agreements: 1 }]);
  });
});

test("the whole-server review: categories, years before the copy, and tips the server would refuse", async () => {
  await withTools(async ({ ask, calls }) => {
    for (const contract_id of ["DO104020250000001", "CT105620250000001"]) assert.match((await ask("get_contract", { contract_id, category: "revenue" })).text, /is not a revenue contract/);
    assert.equal(calls.length, 0);
    // A pending revenue contract whose number does not say so is asked for in every category.
    await ask("get_contract", { contract_id: "MAR06820238200436", status: "pending", live: true });
    assert.match(calls[0], /<name>category<\/name>\s*<type>value<\/type>\s*<value>all</);
    for (const [tool, args] of [["search_nycedc_contracts", { fiscal_year: "2001" }], ["search_contracts", { fiscal_year: "1900" }], ["search_nycha_contracts", { fiscal_year: "1990", pin: "1" }]]) assert.match((await ask(tool, args)).json.answered_by, /has nothing for year \d{4}: its first is \d{4}/);
    for (const [tool, args] of [["search_contracts", { category: "revenue", fiscal_year: "2025" }], ["search_nycha_contracts", {}], ["search_nycha_contracts", { fiscal_year: "2025" }]]) assert.doesNotMatch((await ask(tool, args)).json.answered_by, /live=true/);
    assert.match((await ask("search_contracts", { category: "revenue" })).json.answered_by, /live=true/);
  });
});

test("with no usable copy: wrong values and names are refused, and nothing is sent", async () => {
  const d = newDir();
  try {
    await withCopies(d, async ({ ask, calls }) => {
      for (const [tool, args, says] of [
        ["search_contracts", { amount_min: 45, amount_max: 20 }, /amount_min is more than amount_max/], ["search_revenue", { fiscal_year: "xx" }, /4-digit year/], ["search_revenue", { budget_fiscal_year: "20255" }, /4-digit year/],
        ["search_contracts", { start_date_from: "2025-02-30" }, /not a real date/], ["search_nycha_contracts", { pin: "1", end_date_from: "2025-02-02", end_date_to: "2024-02-02", live: true }, /end_date_from is after end_date_to/],
        ["search_budget", { department_code: "RENT" }, /not available on this server right now, and the live API takes department_code only as a code/], ["search_nycha_contracts", { industry: "Repair" }, /industry only as a code/],
        ["search_spending", { fiscal_year: "2025", agency_code: "Police Department" }, /agency_code only as a code/], ["search_spending", { fiscal_year: "2025", agency_code: "Police Department", live: true }, /agency_code only as a code/],
      ]) {
        const r = await ask(tool, args);
        assert.equal(r.error, true, JSON.stringify(args));
        assert.match(r.text, says);
      }
      assert.equal(calls.length, 0);
      await ask("search_revenue", { revenue_category: "TX" });
      await ask("search_budget", { department_code: "0400" });
      assert.equal(calls.length, 2, "codes still go to the API");
    });
  } finally {
    removeDir(d);
  }
});

/** A payee, a title, an item, a contract type and an office that name somebody (made up): every kind Checkbook NYC's file has. */
const PUBLISHED = [
  ["GUARDIAN AD LITEM GAL PAT ROE", "BLANKET AGREEMENT", "Boilers (ABCDEF012345 - J. Doe)", "VALVE AS PER P.ROE"], ["PAT ROE OR KIM ROE", "PLANNED AGREEMENT", "ATTN PAT TENANT", "Training (ABCDEF012345 - P. Roe)"],
  ["PAT ROE M/N/G OF KIM ROE, AN INFANT", "PURCHASE ORDER", "MOVE PAT TENANT, 212-555-0100", "BOXES"], ["ESTATE OF PAT ROE", "PURCHASE ORDER", "a.b@c.example", "SOAP"], ["PAT ROE, CITY MARSHAL", "BLANKET AGREEMENT", "Court Reporting (Pat Roe)", "PAPER"],
  ["PAT ROE DBA ACME WORKS INC", "BLANKET AGREEMENT", "Law Dept: Pat Roe", "KEYS"],
];
const TYPE = "SERVICES created at the request of Pat Roe";
const OFFICE = "QUEENS EAST (PAT ROE)";

test("NYCHA's contracts are as Checkbook NYC publishes them, in the file, its answers and live ones: no name, title, note, item or office is left out or changed", async () => {
  const d = newDir();
  try {
    const common = (i) => ({ "Contract ID": `X${i}`, Vendor: PUBLISHED[i][0], "Purchase Order Type": PUBLISHED[i][1], Purpose: PUBLISHED[i][2], "Contract Type": TYPE });
    buildTable(d, "contracts-nycha", PUBLISHED.flatMap((p, i) => [nycha("Agreement", common(i)), nycha("Release", common(i)), nycha("Line", { ...common(i), "Release Number": "-", "Item Description": p[3], "Responsibility Center": OFFICE })]));
    await withTools(async ({ ask }) => {
      const shown = (r) => r.json.records.map((x) => [x.vendor, x.purchase_order_type, x.purpose, x.item_description]).sort();
      const lines = await ask("search_nycha_contracts", { records: "lines" });
      assert.deepEqual(shown(lines), [...PUBLISHED].sort());
      for (const x of lines.json.records) assert.deepEqual([x.contract_type, x.responsibility_center], [TYPE, OFFICE]);
      assert.doesNotMatch(lines.text, /left out (names|by BetaNYC)|name left out|may be a person/i);
      for (const records of ["contracts", "releases"]) {
        const found = (await ask("search_nycha_contracts", { records })).json.records;
        assert.deepEqual(found.map((x) => [x.vendor, x.purchase_order_type, x.purpose]).sort(), PUBLISHED.map((p) => p.slice(0, 3)).sort(), records);
        for (const x of found) assert.equal(x.contract_type, TYPE);
      }
      for (const [vendor, , purpose] of PUBLISHED) {
        assert.equal((await ask("search_nycha_contracts", { vendor_name: vendor, vendor_match: "exact" })).json.total_records, 1, vendor);
        assert.equal((await ask("search_nycha_contracts", { purpose })).json.total_records, 1, purpose);
      }
      assert.deepEqual((await ask("search_nycha_contracts", { group_by: "vendor" })).json.groups.map((g) => g.vendor).sort(), PUBLISHED.map((p) => p[0]).sort());
      // The API's records pass through as they came, with its own count, whatever was searched for.
      globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>1503</record_count><t>${PUBLISHED.map(([v, k, p, i]) => `<transaction><vendor>${v}</vendor><purchase_order_type>${k}</purchase_order_type><purpose>${p}</purpose><item_description>${i}</item_description><contract_type>${TYPE}</contract_type><responsibility_center>${OFFICE}</responsibility_center></transaction>`).join("")}</t></result_records></response>`, { status: 200 });
      for (const args of [{ vendor_name: "roe" }, { purpose: "pat roe" }, { pin: "1" }]) {
        const r = await ask("search_nycha_contracts", { ...args, live: true });
        assert.deepEqual([r.json.total_records, shown(r)], [1503, [...PUBLISHED].sort()]);
        assert.ok(r.json.records.every((x) => x.contract_type === TYPE && x.responsibility_center === OFFICE));
        assert.ok(!("purpose_note" in r.json));
        assert.doesNotMatch(r.text, /left out|may be a person/);
      }
    }, d);
  } finally {
    removeDir(d);
  }
});

test("a NYCHA file built by the rules that left out names and notes is refused", async () => {
  for (const { spec } of OTHER_COPIES) assert.equal(TABLES[spec.name].edition, spec.edition, `${spec.name}: the script and the server agree`);
  const d = newDir();
  try {
    const current = join(d, "contracts-nycha", "current.json");
    buildTable(d, "contracts-nycha", [nycha("Agreement")]);
    const built = JSON.parse(readFileSync(current, "utf8"));
    assert.equal(built.edition, 2);
    const answer = () => withTools(async ({ ask, calls }) => [(await ask("search_nycha_contracts", { contract_id: "BA1000001" })).json, calls.length], d);
    assert.equal((await answer())[1], 0);
    for (const edition of [undefined, 1, 3, "2"]) {
      writeFileSync(current, JSON.stringify({ ...built, edition }));
      const [json, sent] = await answer();
      assert.ok(sent === 1 && json.records[0].agency === "LIVE", `edition ${edition}: asked live`);
    }
  } finally {
    removeDir(d);
  }
});

test("NYCHA: amount_min and amount_max look at the amount of the kind of record listed, and the tool says so", async () => {
  const d = newDir();
  try {
    const id = { "Contract ID": "PO1000009" };
    buildTable(d, "contracts-nycha", [nycha("Agreement", { ...id, "Contract Current Amount": "1500.00" }), nycha("Line", { ...id, "Line Current Amount": "900.00" }), nycha("Line", { ...id, "Line Number": "2", "Line Current Amount": "600.00" })]);
    await withTools(async ({ ask, client }) => {
      const found = async (args) => (await ask("search_nycha_contracts", args)).json.total_records;
      assert.deepEqual([await found({ amount_min: 1000 }), await found({ records: "lines", amount_min: 1000 }), await found({ records: "lines", amount_min: 700 }), await found({ records: "lines", amount_max: 700 })], [1, 0, 1, 1]);
      const { properties } = (await client.listTools()).tools.find((t) => t.name === "search_nycha_contracts").inputSchema;
      for (const k of ["amount_min", "amount_max"]) assert.match(properties[k].description, /current amount of each record listed/);
    }, d);
  } finally {
    removeDir(d);
  }
});

test("NYCHA lines: an order can add up to one amount and not the other, and each line says which", async () => {
  const d = newDir();
  try {
    buildTable(d, "contracts-nycha", [
      nycha("Agreement", { "Contract ID": "BA8" }), nycha("Release", { "Contract ID": "BA8", "Release Number": "1", "Release Invoiced Amount": "999.00" }), nycha("Line", { "Contract ID": "BA8", "Release Number": "1" }),
    ]);
    await withTools(async ({ ask }) => {
      const { json } = await ask("search_nycha_contracts", { records: "lines" });
      assert.deepEqual([json.records[0].current_amount_adds_up, json.records[0].invoiced_amount_adds_up], ["Yes", "No"]);
      assert.deepEqual([json.counts[0].current_amount, json.counts[0].invoiced_amount, json.counts[0].lines_left_out_of_current_amount, json.counts[0].lines_left_out_of_invoiced_amount], ["20.00", "", undefined, 1]);
    }, d);
  } finally {
    removeDir(d);
  }
});

test("a question the live API cannot be asked is refused, and nothing is sent", async () => {
  await withTools(async ({ ask, calls }) => {
    for (const [tool, args, says] of [
      ["search_contracts", { award_method: "RFP" }, /award_method only as a code/], ["search_nycedc_contracts", { award_method: "RFP", live: true }, /award_method only as a code/], ["search_budget", { fiscal_year: "2025", department_code: "FIRE" }, /department_code only as a code/], ["search_revenue", { fund_class: "CITY" }, /fund_class only as a code/],
      ["get_agency_spending", { agency_code: "NYPD", fiscal_year: "2025" }, /get_agency_spending takes agency_code only as a code, not a name\. Use the code: sum_spending/],
      ["search_nycedc_contracts", { expense_category: "IOTB CONSTRUCTION" }, /expense_category only as a code/],
      ["search_contracts", { vendor_code: "Acme Company" }, /vendor_code only as a code.*For a name, use vendor_name/], ["search_nycha_contracts", { vendor_code: "ACME", live: true }, /vendor_code only as a code/],
      ["search_contracts", { amount_max: -1, live: true }, /from \$0 when amount_min is left out.*Add amount_min/], ["search_contracts", { registration_date_to: "1989-12-31", live: true }, /Add registration_date_from/],
      ["search_nycha_contracts", { approved_date_from: "2100-01-01", live: true }, /Add approved_date_to/],
      ["search_budget", { budget_code: "PERSONAL SERVICES" }, /budget_code only as a code/],
      ["search_payroll", { fiscal_year: "2025", agency_code: "Police Department" }, /agency_code only as a code/], ["search_payroll", { fiscal_year: "2025", amount_max: -5 }, /Add amount_min/],
      ["search_payroll", { calendar_year: "25" }, /calendar_year must be a 4-digit year/], ["search_payroll", { fiscal_year: "2025", pay_date_from: "2025-02-01", pay_date_to: "2025-01-01" }, /pay_date_from is after pay_date_to/],
      ["search_contracts", { contract_id: "DO185820252009241", category: "revenue", live: true }, /not a revenue contract/], ["get_contract", { contract_id: "DO185820252009241", category: "revenue", live: true }, /not a revenue contract/],
      ["search_contracts", { contract_id: "RCT199999999999999", category: "expense" }, /not an expense contract/], ["get_contract", { contract_id: "RCT199999999999999", category: "expense", live: true }, /not an expense contract/],
      ["search_revenue", { revenue_category: "T " }, /revenue_category only as a code/],
    ]) {
      const r = await ask(tool, args);
      assert.equal(r.error, true, JSON.stringify(args));
      assert.match(r.text, says);
    }
    assert.equal(calls.length, 0);
    assert.equal((await ask("search_contracts", { amount_max: -1 })).error, false, "the copy has no such limit");
  });
});

test("a live answer says which last or first value was sent for an end left out", async () => {
  await withTools(async ({ ask }) => {
    const said = async (tool, args) => (await ask(tool, { ...args, ...(tool === "search_payroll" ? {} : { live: true }) })).json.live_limits;
    assert.match(await said("search_contracts", { end_date_from: "2099-01-01", amount_max: 5 }), /asked for amounts from \$0 and end_date up to 2099-12-31\./);
    assert.match(await said("search_nycha_contracts", { approved_date_to: "2025-01-01" }), /approved_date from 1990-01-01/);
    assert.match(await said("search_payroll", { fiscal_year: "2025", amount_min: 5 }), /amounts up to \$99,999,999\./);
    assert.equal(await said("search_contracts", { end_date_from: "2025-01-01", end_date_to: "2120-01-01" }), undefined);
  });
});

test("City vendor names are counted by kind, never in one number", async () => {
  await withTools(async ({ ask }) => {
    const { vendor_names_counted: met, counts } = (await ask("search_contracts", { vendor_name: "a", category: "all" })).json;
    for (const x of met.names) assert.deepEqual(Object.keys(x), ["name", "contracts", "orders", "master_agreements", "revenue_contracts"]);
    const sum = (k) => met.names.reduce((n, x) => n + x[k], 0);
    for (const [k, kind] of [["contracts", "contracts"], ["orders", "orders under a master agreement"], ["master_agreements", "master agreements"]]) assert.equal(sum(k), counts.find((c) => c.kind === kind)?.count ?? 0, k);
  });
});

test("smart_search, turned off, sends people to vendor_name where a copy has it", async () => {
  await withTools(async ({ ask }) => assert.match((await ask("smart_search", { query: "acme" })).text, /search_contracts \(by vendor_name \/ agency_code\)/));
});
