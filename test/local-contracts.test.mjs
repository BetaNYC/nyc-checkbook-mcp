// #77, #38, #8: contracts from BetaNYC's local copies, through the real tools. No network: fetch is stubbed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
    // Notes that can name people are not in the copy.
    assert.deepEqual(r.records.map((x) => x.purpose), ["ROOF WORK@SITE - [email left out] [phone left out], [phone left out] or [phone left out], QUOTE 2030568027", "", "SUPPLIES"]);
    assert.equal((await ask("search_nycha_contracts", { purpose: "tenant" })).json.total_records, 0);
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
      [{ purchase_order_type: "purchase order", purpose: "repair" }, /no purpose in this copy \(BetaNYC left those notes out/],
      [{ purchase_order_type: "PURCHASE ORDER", start_date_from: "2020-01-01" }, /no start or end date in Checkbook NYC's file.*approved_date_from/],
      [{ purchase_order_type: "BLANKET AGREEMENT", approved_date_from: "2021-01-01" }, /no approval date of their own.*records="releases"/], [{ purchase_order_type: "FOOBAR", approved_date_from: "2021-01-01" }, /no purchase order type "FOOBAR"/],
    ]) assert.match((await q(args)).text, says);
    assert.ok((await q({ purpose: "supplies" })).json.notes.some((n) => /Purchase orders are not in this answer/.test(n)));
    assert.ok((await q({ approved_date_from: "2021-01-01" })).json.notes.some((n) => /releases do, so they are not in this answer/.test(n)));
    assert.equal((await q({ purchase_order_type: "BLANKET AGREEMENT", approved_date_from: "2021-01-01", records: "releases" })).json.total_records, 1);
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

test("NYCHA's notes on purchase orders are left out of an answer from the API too", async () => {
  await withTools(async ({ ask }) => {
    const row = (type, purpose) => `<transaction><contract_id>X</contract_id><purchase_order_type>${type}</purchase_order_type><purpose>${purpose}</purpose></transaction>`;
    globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>4</record_count><t>${row("PURCHASE ORDER", "MOVING PAT TENANT")}${row("", "PAT TENANT")}${row("BLANKET AGREEMENT", "ROOFS a.b@c.example 212-555-0100")}${row("PLANNED AGREEMENT", "ATTN PAT TENANT")}</t></result_records></response>`, { status: 200 });
    for (const args of [{ vendor_code: "9" }, { pin: "1", live: true }]) {
      const r = await ask("search_nycha_contracts", args);
      assert.deepEqual(r.json.records.map((x) => x.purpose), ["", "", "ROOFS [email left out] [phone left out]", ""]);
      assert.match(r.json.purpose_note, /left those notes out/);
      assert.match(r.json.source.changed_by_betanyc.detail, /notes on purchase orders, most staff names.*, left out; a search by name or title does not list records that match only in what is left out$/);
      assert.doesNotMatch(r.text, /PAT TENANT/);
    }
  });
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

const TITLES = [
  // Who asked, after a colon: any department, any dash, also one that came as three wrong letters.
  ["Testing - Lead Hazard Control: Pat Roe-Doe - ABCDEF012345", "Testing - Lead Hazard Control: [name left out] - ABCDEF012345"],
  ["Testing \u00e2\u0080\u0093 Law:Pat O\u00e2\u0080\u0099Roe \u00e2\u0080\u0093 ABCD0123456", "Testing \u00e2\u0080\u0093 Law:[name left out] \u00e2\u0080\u0093 ABCD0123456"],
  ["Hope Houses \u00e2\u0080\u0093 Fire Job \u00e2\u0080\u0093 Special Repair Projects:  Pat Roe \u00e2\u0080\u0093 MSA 1234567, REQ0012345", "Hope Houses \u00e2\u0080\u0093 Fire Job \u00e2\u0080\u0093 Special Repair Projects:  [name left out] \u00e2\u0080\u0093 MSA 1234567, REQ0012345"],
  ["Hope Houses\u00e2\u0080\u0093Special Repair Projects\u00e2\u0080\u0093Pat Roe-Doe\u00e2\u0080\u0093MSA 1234567\u00e2\u0080\u0093SNOW # 1", "Hope Houses\u00e2\u0080\u0093Special Repair Projects\u00e2\u0080\u0093[name left out]\u00e2\u0080\u0093MSA 1234567\u00e2\u0080\u0093SNOW # 1"],
  ["Plumbing Services_(ABCDEF012345 - C. .Roe)", "Plumbing Services_(ABCDEF012345 - [name left out])"],
  // One surname, alone or with an initial, in brackets or by a code; a word of the work there stays.
  ["Report (Roe_RFQ12345,1)", "Report ([name left out]_RFQ12345,1)"], ["Report (McRoe_RFQ-12345)", "Report ([name left out]_RFQ-12345)"], ["Svsc.(Roe_ABCDEF012345)", "Svsc.([name left out]_ABCDEF012345)"],
  ["Work (P Roe_ABCDEF012345)", "Work ([name left out]_ABCDEF012345)"], ["Searches (P Roe ABC012345678)", "Searches ([name left out] ABC012345678)"], ["Services for Development_P Roe (REDD)", "Services for Development_[name left out] (REDD)"],
  ["Review(N/A-Roe)", "Review(N/A-[name left out])"], ["Training (HR-Roe)", "Training (HR-[name left out])"], ["Boxes (Tech Srvs) P Roe", "Boxes (Tech Srvs) [name left out]"],
  ["Hoods (TECH SRVS) P ROE", "Hoods (TECH SRVS) [name left out]"], ["Staff Services (P, Roe ABCDEF012345)", "Staff Services ([name left out] ABCDEF012345)"], ["Claims (ABC000012345 - P. Doe) (ABCDEF012345 - K. Doe,.Roe)", "Claims (ABC000012345 - [name left out]) (ABCDEF012345 - [name left out])"],
  ["Burners (ABCDEF012345 P ROE for ABCD)", "Burners (ABCDEF012345 [name left out] for ABCD)"], ["ABATEMENT (DOEROE-BACKDROP)", "ABATEMENT ([name left out]-BACKDROP)"], ["FLOOR TILE/ROEDOE-BACKDROP", "FLOOR TILE/[name left out]-BACKDROP"], ["Cleaning (BOROUGH-BACKDROP)", "Cleaning (BOROUGH-BACKDROP)"],
  ["Assessment (ABC_N/A_DE.Roe)", "Assessment (ABC_N/A_[name left out])"], ["Strategic Operations - Roe PACT Mold Analyst - ABCDEF012345", "Strategic Operations - [name left out] PACT Mold Analyst - ABCDEF012345"],
  ...["Inspection (Tech_RFQ12345)", "Fuel (Energy_ENERGY012345)", "Claims (Tort_LAW012345)", "Cleaning (IT-Maintenance)", "Tiles, V/C Floor (Bronx)", "Hearing (NYCHA v. Roe) (LAW012345678)"].map((t) => [t, t]),
  // Two words that can be a name, where some titles have one: the whole title is left out.
  ...["Court Reporting (Pat Roe)", "Software - (Pat Roe Jr.)", "Space Analysis (ABC_N/A-Pat Roe)", "Sewer Line ( Pat Roe- Bronx Mgmt.)", "League (Pat Roe/Deputy Director, CityWide)", "ROOFING (WORDS#012345 - ROE PAT)", "Piping-012345-Pat Roe", "Kitchen Upgrade-Pat Roe",
    "UPGRADE-ROE, PAT", "Law Dept: Pat Roe", "Software - Pat Roe, Lease Housing", "Painting - Bronx Management/Pat Roe-Doe - MSA 1234567, ABCDEF012345", "Referee Consultant Pat Roe (AB_ABCDEF012345)", "Contracts-MSA- Pat Roe ABCDEF012345", "Litigation (Pat Roe,et al. v. X, 1)", "Resident Economic Empowerment: Pat Roe -", "Web Security # 12345 Pat Roe", "Studies - Pat Roe (212) 555-0100"].map((t) => [t, ""]),
  ...["Moving Services - Citywide (Labor Only)", "Sewer Work (Bronx Management)", "KITCHEN REPAIR/ROOFING MATERIAL", "Program Consultant (Com Ops Adm_COMMUN012345)", "Services: ASBESTOS - ASBEST012345", "Heating Supplies (Valves, Elbow, Coupling)", "JACKIE ROBINSON - INSTALLATION OF TILES"].map((t) => [t, t]),
  ["Modeling - A&CM Architecture & Engineering Services: Pat Roe - ACMAR062372", "Modeling - A&CM Architecture & Engineering Services: [name left out] - ACMAR062372"],
  ["BOILER REPAIR - (ABCDEF012345 - J. Doe)", "BOILER REPAIR - (ABCDEF012345 - [name left out])"],
  ["Boilers_(ABCDEF012345 - J. Doe-Roe / GHIJKL067890 - Jane Doe)", "Boilers_(ABCDEF012345 - [name left out]/ GHIJKL067890 - [name left out])"],
  ["Painting (S.Doe-PAINTA060390)", "Painting ([name left out]-PAINTA060390)"],
  ["ROOF WORK-094049-C. DOE", "ROOF WORK-094049-[name left out]"],
  ["Tiles (J. O'Doe) (SAFETY049260 - R. Roe)", "Tiles ([name left out]) (SAFETY049260 - [name left out])"],
  ["Hearing Officer Services - Jane Q. Doe", "Hearing Officer Services - [name left out]"],
  ["Var BK/ Mov #ABCDEF012345-Boiler Welding & Repairs", "Var BK/ Mov #ABCDEF012345-Boiler Welding & Repairs"],
  ["Floor tiles (ABCDEF012345_SP) (RITM0236730)  General Services", "Floor tiles (ABCDEF012345_SP) (RITM0236730)  General Services"],
  ["Roof (ABCDEF012345 - Jane Boiler) (ABCDEF012346 - SP Roe)", "Roof (ABCDEF012345 - [name left out]) (ABCDEF012346 - [name left out])"],
  ["MOVE (ABCDEF012345 - ATTN) PAT TENANT", ""], ["MOVE (ABCDEF012345 - MR. ROE) PAT TENANT", ""], ["Move (ABCDEF012345 - Ms. Roe) Pat Tenant", ""], ["MOVE ABCDEF012345 MRS. ROE, PAT TENANT", ""],
  ["W. Brighton Plaza, M. Garvey CC, L.E.S. Rehab, Queens & S.I. Developments, U.S. Communities #16154", "W. Brighton Plaza, M. Garvey CC, L.E.S. Rehab, Queens & S.I. Developments, U.S. Communities #16154"],
];
test("names of NYCHA's staff are left out of titles and contract types, the same in the copy and from the API", async () => {
  const [{ TITLE_NAMES: file }, { TITLE_NAMES: live }] = [await import("../scripts/local-data/tables.mjs"), await import("../dist/requests.js")];
  assert.deepEqual(file, live);
  for (const k of ["TITLE_PERSON", "TITLE_WORK"]) assert.deepEqual((await import("../dist/requests.js"))[k], (await import("../scripts/local-data/tables.mjs"))[k]);
  const want = TITLES.map((t) => t.at(-1)).sort();
  const d = newDir();
  try {
    buildTable(d, "contracts-nycha", TITLES.map(([Purpose], i) => nycha("Agreement", { "Contract ID": `BA${i}`, Purpose, "Contract Type": "Roofing?? Created at the request of Jane Doe" })));
    await withTools(async ({ ask }) => {
      const { json } = await ask("search_nycha_contracts", { page_size: 100 });
      assert.deepEqual(json.records.map((x) => x.purpose).sort(), want);
      assert.deepEqual([...new Set(json.records.map((x) => x.contract_type))], ["Roofing"]);
      const row = ([purpose]) => `<transaction><purchase_order_type>BLANKET AGREEMENT</purchase_order_type><contract_type>Roofing?? Created at the request of Jane Doe</contract_type><purpose>${purpose.replaceAll("&", "&amp;")}</purpose></transaction>`;
      globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>${TITLES.length}</record_count><t>${TITLES.map(row).join("")}</t></result_records></response>`, { status: 200 });
      const r = (await ask("search_nycha_contracts", { pin: "1", live: true })).json;
      assert.deepEqual(r.records.map((x) => x.purpose).sort(), want);
      assert.deepEqual([...new Set(r.records.map((x) => x.contract_type))], ["Roofing"]);
    }, d);
  } finally {
    removeDir(d);
  }
});

test("names of NYCHA's staff are left out of the descriptions of items, the same in the copy and from the API", async () => {
  const [{ ITEM_NAMES: file }, live] = [await import("../scripts/local-data/tables.mjs"), await import("../dist/requests.js")];
  assert.deepEqual(file, live.ITEM_NAMES);
  const items = [
    ["Training Services - (ABCDEF012345 - P. Roe)", "Training Services - (ABCDEF012345 - [name left out])"], ["HEX SET, NO LONGER AVAILABLE AS PER P.ROE.,ACME #1", "HEX SET, NO LONGER AVAILABLE AS PER [name left out].,ACME #1"],
    ...["OFFSET, AS PER H.A. SPECS", "HEATER, P.J.ACME CO. PJA12345,P.J.ACME CO. #PJA12345", "E.Coli Sample Testing", "Category E. American Sign Language", "BOX, 12 PER C.Y. LOAD", "PIPE (ABCDEF012345 - Boiler Welding)"].map((i) => [i, i]),
  ];
  const d = newDir();
  try {
    buildTable(d, "contracts-nycha", [nycha("Agreement"), nycha("Release"), ...items.map(([i], n) => nycha("Line", { "Line Number": String(n + 1), "Item Description": i }))]);
    await withTools(async ({ ask }) => {
      assert.deepEqual((await ask("search_nycha_contracts", { records: "lines", page_size: 50 })).json.records.map((x) => x.item_description).sort(), items.map((i) => i[1]).sort());
    }, d);
  } finally {
    removeDir(d);
  }
  assert.deepEqual(items.map(([i]) => live.withoutPrivateNotes({ vendor: "ACME INC", item_description: i }).item_description), items.map((i) => i[1]));
});

test("a NYCHA vendor's name that is left out of its spending is not in its contracts either, by any way of asking, and a child, a guardian or a joint payee not from the API", async () => {
  const [file, live] = [await import("../scripts/local-data/tables.mjs"), await import("../dist/requests.js")];
  for (const k of ["LEGAL_PERSON", "TWO_BY_OR", "ORGANIZATION_ENDING"]) assert.equal(live[k], file[k], k);
  // Every organization on the lists stays named in a live answer.
  for (const f of ["nycha-organizations", "nycha-contract-organizations"]) assert.deepEqual(JSON.parse(readFileSync(new URL(`../scripts/local-data/${f}.json`, import.meta.url), "utf8")).filter(live.privateNychaVendor), []);
  const never = ["GUARDIAN AD LITEM GAL PAT ROE", "PAT ROE OR KIM ROE", "PAT ROE M/N/G OF KIM ROE", "ESTATE OF PAT ROE"];
  const people = ["PAT ROE", "PAT ROE DBA ACME WORKS INC"];
  // A name of short words only is taken out of a title too.
  const short = "ESTATE OF XU LI";
  const named = ["ACME WORKS LLC", "CON EDISON"];
  const vendors = [...never, ...people, ...named];
  const hidden = file.LEAVE_OUT_PEOPLE_ON_CONTRACTS ? [...never, ...people] : never;
  const LABEL = "Name left out by BetaNYC: may be a person";
  const d = newDir();
  try {
    const rows = vendors.flatMap((Vendor, i) => {
      const o = { "Contract ID": `BA${i}`, Vendor, Purpose: `Hearing Officer Services by ${Vendor.replace(/^GUARDIAN AD LITEM GAL /, "")}` };
      return [nycha("Agreement", o), nycha("Release", o), nycha("Line", { ...o, "Item Description": `SERVICES BY ${Vendor}` })];
    });
    const xu = { "Contract ID": "BA99", Vendor: short, Purpose: "Services by Li Xu" };
    buildTable(d, "contracts-nycha", [...rows, nycha("Agreement", xu), nycha("Release", xu), nycha("Line", { ...xu, "Item Description": "WORK OF XU LI" })]);
    buildTable(d, "spending-nycha", vendors.map((Vendor, i) => nychaCheck({ "Document ID": `C${i}`, "Contract ID": `BA${i}`, Vendor, "Check Amount": "10.00" })));
    await withTools(async ({ ask, calls }) => {
      for (const [i, name] of vendors.entries()) {
        const paid = (await ask("search_spending", { entity: "nycha", contract_id: `BA${i}` })).json.records[0].payee_name;
        assert.equal(paid, hidden.includes(name) ? LABEL : name);
        for (const records of ["contracts", "releases", "lines"]) {
          const r = await ask("search_nycha_contracts", { contract_id: `BA${i}`, records });
          assert.equal(r.json.records[0].vendor, paid, "both files say the same of one contract");
          if (hidden.includes(name)) assert.doesNotMatch(r.text, /\bROE\b/, "nor its title or description");
          else assert.match(r.json.records[0].purpose, /Hearing Officer Services/);
        }
      }
      for (const records of ["contracts", "releases", "lines"]) {
        assert.doesNotMatch((await ask("search_nycha_contracts", { contract_id: "BA99", records })).text, /\bXU\b/i);
        const g = await ask("search_nycha_contracts", { group_by: "vendor", records });
        assert.equal(g.json.groups.find((x) => x.vendor === LABEL)[records], hidden.length + 1);
        for (const n of hidden) assert.ok(!g.text.includes(n), n);
        for (const args of [{ vendor_name: "roe" }, { vendor_name: "PAT ROE OR KIM ROE", vendor_match: "exact" }, { vendor_name: "litem" }, { purpose: "kim roe" }, { vendor_name: "may be a person" }]) {
          const r = await ask("search_nycha_contracts", { ...args, records });
          assert.equal(r.json.total_records, args.vendor_name === "roe" ? vendors.length - hidden.length - named.length : 0, JSON.stringify(args));
          assert.match(r.text, /No search finds a name that was left out, so no match does not mean that nobody by that name is there/);
        }
      }
      const note = (await ask("search_nycha_contracts", { vendor_name: "roe" })).text;
      assert.equal(/also of people paid on a contract under their own name/.test(note), file.LEAVE_OUT_PEOPLE_ON_CONTRACTS, "what is said must be what the build does");
      assert.match((await ask("sum_spending", { entity: "nycha", payee_name: "roe" })).text, /No search finds a name that was left out/);
      assert.equal(calls.length, 0);
      const row = (v) => `<transaction><purchase_order_type>BLANKET AGREEMENT</purchase_order_type><vendor>${v}</vendor><purpose>Services by ${v}</purpose></transaction>`;
      globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>${vendors.length}</record_count><t>${vendors.map(row).join("")}</t></result_records></response>`, { status: 200 });
      const r = await ask("search_nycha_contracts", { pin: "1", live: true });
      assert.deepEqual(r.json.records.map((x) => x.vendor), vendors.map((v) => (never.includes(v) ? LABEL : v)));
      assert.doesNotMatch(r.text, /KIM ROE|LITEM/);
      assert.match(r.text, /every other vendor is named here as Checkbook NYC publishes it/);
      freshUpstream(); // no waiting between the calls
      // A search by a name or a title: one that is left out is not counted either, on any page. The stub matches and cuts pages as the API does.
      const api = (all) => async (_url, init) => {
        const xml = String(init.body), at = (t) => Number(xml.match(new RegExp(`<${t}>([0-9]+)</${t}>`))[1]);
        const word = xml.match(/<name>(?:vendor_name|purpose)<\/name>\s*<type>value<\/type>\s*<value>([^<]*)</)[1];
        const found = all.filter((v) => v.toLowerCase().includes(word.toLowerCase()));
        const page = found.slice(at("records_from") - 1, at("records_from") - 1 + at("max_records"));
        return new Response(`<response><status><result>success</result></status><result_records><record_count>${found.length}</record_count>${page.length ? `<t>${page.map((v) => row(v).replace("</transaction>", `<item_description>FOR ${v}</item_description></transaction>`)).join("")}</t>` : ""}</result_records></response>`, { status: 200 });
      };
      globalThis.fetch = api(vendors);
      const nobody = await ask("search_nycha_contracts", { vendor_name: "NOBODY AT ALL", live: true, page_size: 1 });
      const same = (x) => ({ ...x.json, request: undefined, source: undefined });
      for (const by of ["vendor_name", "purpose"]) {
        for (const n of never) assert.deepEqual(same(await ask("search_nycha_contracts", { [by]: n, live: true, page_size: 1 })), same(nobody), "as if nobody had that name");
        for (const page of [1, 2, 3]) {
          const roe = (await ask("search_nycha_contracts", { [by]: "roe", live: true, page, page_size: 1 })).json;
          assert.deepEqual([roe.total_records, roe.has_more, roe.records.map((x) => x.vendor)], [people.length, page < people.length, people.slice(page - 1, page)]);
        }
      }
      assert.match(nobody.text, /no search by name or title finds one, so no match does not mean that there is none/);
      // Words that match more than is read at once: the pages are Checkbook NYC's own, still without the names.
      globalThis.fetch = api([...never, ...Array.from({ length: 1500 }, (_, i) => `ROE WORKS ${i} INC`)]);
      const many = (page) => ask("search_nycha_contracts", { vendor_name: "roe", live: true, page, page_size: 500 });
      assert.deepEqual([(await many(1)).json.records.length, (await many(3)).json.records.length, (await many(4)).json.records.length], [500 - never.length, 500, never.length]);
      for (const [page, says] of [[1, /^This page is records 1 to 500 of the 1504 .* can have fewer records\. For more, call again with page=2\.$/], [4, /^This page is records 1501 to 1504 of the 1504 .* It is the last page\.$/], [5, /^No records on page 5/]]) {
        const { showing, has_more } = (await many(page)).json;
        assert.match(showing, says);
        assert.equal(has_more, page < 4);
      }
      // One call to the API is enough for a big first page, and for a page after the last.
      const counted = async (args) => {
        let n = 0;
        const stub = globalThis.fetch;
        globalThis.fetch = (...a) => (n++, stub(...a));
        const { json } = await ask("search_nycha_contracts", { vendor_name: "roe", live: true, ...args });
        globalThis.fetch = stub;
        return [n, json.total_records, json.records.length, json.has_more];
      };
      assert.deepEqual(await counted({ page_size: 2000 }), [1, 1500, 1500, false]);
      assert.deepEqual(await counted({ page: 9, page_size: 1000 }), [1, 1500 + never.length, 0, false]);
      // A search by title does not say that its words are in a note or a name that was left out, of any vendor.
      const titled = [["PURCHASE ORDER", "MOVE PAT ROE"], ["BLANKET AGREEMENT", "Boiler work (ABCDEF012345 - P. Roe)"], ["BLANKET AGREEMENT", "Court Reporting (Pat Roe)"], ["BLANKET AGREEMENT", "Boiler parts for Roe Houses"], ["BLANKET AGREEMENT", "Spray equipment (ABCDEF012345 - P. Ray)"], ["PURCHASE ORDER", "MOVE #7"], ["BLANKET AGREEMENT", "Heroes Program (ABCDEF012345 - A. Roe)"], ["BLANKET AGREEMENT", "Fence contact pat.left.email-phone@example.com, 212-555-0100"]];
      globalThis.fetch = async (_url, init) => {
        const word = String(init.body).match(/<name>purpose<\/name>\s*<type>value<\/type>\s*<value>([^<]*)</)[1].toLowerCase();
        const found = titled.filter(([, p]) => p.toLowerCase().includes(word));
        return new Response(`<response><status><result>success</result></status><result_records><record_count>${found.length}</record_count>${found.length ? `<t>${found.map(([k, p]) => `<transaction><purchase_order_type>${k}</purchase_order_type><vendor>ACME INC</vendor><purpose>${p}</purpose></transaction>`).join("")}</t>` : ""}</result_records></response>`, { status: 200 });
      };
      const byTitle = async (purpose) => {
        const r = await ask("search_nycha_contracts", { purpose, live: true });
        assert.equal(r.json.total_records, r.json.records.length);
        assert.doesNotMatch(r.text, /rows not dropped/);
        return r.json.records.map((x) => x.purpose);
      };
      assert.deepEqual([await byTitle("pat roe"), await byTitle("p. roe"), await byTitle("roe h"), await byTitle("move"), await byTitle("name")], [[], [], [titled[3][1]], [], []]);
      // Nor when the pieces of the name, each alone, are in the rest of the title, or when the words are only a mark.
      assert.deepEqual([await byTitle("P. Ray"), await byTitle("012345 - P"), await byTitle("- P. R"), await byTitle("#"), await byTitle(")")], [[], [], [], [], ["Boiler work", "Spray equipment", "Heroes Program"].map((t) => `${t} (ABCDEF012345 - [name left out])`)]);
      for (const words of ["A. Roe", "a. r", "@", "left", "email", "phone", "212", "roe)", "pat.", "move ", "e "]) assert.deepEqual((await byTitle(words)).filter((t) => !t.toLowerCase().includes(words.toLowerCase())), [], words);
      assert.deepEqual([await byTitle("A. Roe"), await byTitle("@"), await byTitle("left"), await byTitle("212"), await byTitle("contact")], [[], [], [], [], ["Fence contact [email left out], [phone left out]"]]);
      assert.deepEqual(await byTitle("spray equipment (abc"), ["Spray equipment (ABCDEF012345 - [name left out])"]);
      assert.deepEqual(await byTitle("BOILER"), ["Boiler work (ABCDEF012345 - [name left out])", titled[3][1]]);
      const { onlyInWhatIsLeftOut } = await import("../dist/requests.js");
      for (const [purpose, hidden, visible] of [
        ["Boiler work, one name (ABCDEF012345 - E Roe)", ["e r", "- e", " roe", "roe)", "- [", "name left", "left out", "012345 - e roe)"], ["name", "one ", "(abc", " - ", ")"]],
        ["Boiler work (ABCDEF012345 - E Roe)", ["e ", "e r", "roe", "name", "left"], ["r work", "-", "BOILER"]],
        ["Fence by email.phone.left@example.com, 212-555-0100", ["email", "phone", "left", "out", "@", "-", "0100", "by email", ", 2"], ["fence by ", ", "]],
        ["Maintenance site (212)  555-0100", ["  ", "(212)", "\t"], [" ", "site "]],
        ["Maintenance for controls (RITM0136152) -  C. Roe", ["  C", " c.", "c. roe"], ["c", " controls"]],
      ]) {
        const record = { purchase_order_type: "BLANKET AGREEMENT", vendor: "ACME INC", purpose };
        for (const w of hidden) assert.equal(onlyInWhatIsLeftOut(record, w), true, `${purpose}: ${w}`);
        for (const w of visible) assert.equal(onlyInWhatIsLeftOut(record, w), false, `${purpose}: ${w}`);
      }
      // However many lines have the left out words: an agreement's title is on each of them. The stub cuts pages as the API does.
      const lines = async (hidden, shownToo, purpose, args = {}) => {
        const all = [...Array(hidden).fill("Boiler work (ABCDEF012345 - P. Roe)"), ...Array(shownToo).fill("Fences at Roe Houses")];
        let calls = 0;
        globalThis.fetch = async (_url, init) => {
          calls++;
          const at = (t) => Number(String(init.body).match(new RegExp(`<${t}>([0-9]+)</${t}>`))[1]);
          const found = purpose === "nothing" ? [] : all;
          const page = found.slice(at("records_from") - 1, at("records_from") - 1 + at("max_records"));
          return new Response(`<response><status><result>success</result></status><result_records><record_count>${found.length}</record_count>${page.length ? `<t>${page.map((p) => `<transaction><purchase_order_type>BLANKET AGREEMENT</purchase_order_type><vendor>ACME INC</vendor><purpose>${p}</purpose></transaction>`).join("")}</t>` : ""}</result_records></response>`, { status: 200 });
        };
        const r = await ask("search_nycha_contracts", { purpose, live: true, page_size: 1, ...args });
        return { ...r, calls };
      };
      const none = same(await lines(0, 0, "nothing"));
      for (const n of [1, 1001, 20000, 27447]) assert.deepEqual(same(await lines(n, 0, "p. roe")), none, `${n} lines`);
      const some = await lines(1500, 3, "roe", { page: 2 });
      assert.deepEqual([some.calls, some.json.total_records, some.json.records.length, some.json.has_more], [2, 3, 1, true]);
      const broad = await lines(20500, 3, "roe");
      assert.deepEqual([broad.json.total_records, broad.calls], [3, 3]);
      // One name in very many lines: the same answer too, and every answer says how far a search looks.
      const over = await lines(60001, 5, "roe");
      assert.deepEqual([same(over), over.calls], [none, 4]);
      assert.match(over.text, /looks no further when the first 60,000 matches have none to list/);
      // A record that came without its title, in a search by title.
      globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>1</record_count><t><transaction><purchase_order_type>PURCHASE ORDER</purchase_order_type><vendor>ACME INC</vendor></transaction></t></result_records></response>`, { status: 200 });
      assert.deepEqual(same(await ask("search_nycha_contracts", { purpose: "move", live: true, page_size: 1 })), none);
      // Nor one whose title or vendor came as more than a plain text.
      for (const [field, xml, words] of [["purpose", '<purpose xml:lang="en">MOVE site.xyz@example.com</purpose><vendor>ACME INC</vendor>', "site.xyz"], ["purpose", '<purpose xsi:nil="true"/><vendor>ACME INC</vendor>', "move"], ["vendor_name", `<purpose>MOVE</purpose><vendor xml:lang="en">${never[0]}</vendor>`, never[0]]]) {
        globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>1</record_count><t><transaction><purchase_order_type>BLANKET AGREEMENT</purchase_order_type>${xml}</transaction></t></result_records></response>`, { status: 200 });
        assert.deepEqual(same(await ask("search_nycha_contracts", { [field]: words, live: true, page_size: 1 })), none);
        assert.doesNotMatch((await ask("search_nycha_contracts", { contract_id: "BA1", live: true })).text, /object Object|site[.]xyz|ROE|#text/);
      }
      // A reply without all its records says no number, which could be the number of those left out.
      for (const [count, sent] of [[1, 0], [2, 1], [1203, 0], [1203, 7]]) {
        globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>${count}</record_count>${sent ? `<t>${row(never[0]).repeat(sent)}</t>` : ""}</result_records></response>`, { status: 200 });
        const r = await ask("search_nycha_contracts", { vendor_name: never[0], live: true });
        assert.equal(r.error, true);
        assert.match(r.text, /did not send all the records it matched/);
        assert.doesNotMatch(r.text, new RegExp(`ROE|\\b${count}\\b`));
      }
      // By its number the contract is there, without the name, in no field.
      globalThis.fetch = async () => new Response(`<response><status><result>success</result></status><result_records><record_count>1</record_count><t>${row(never[1]).replace("</transaction>", `<item_description>FOR ${never[1]}</item_description></transaction>`)}</t></result_records></response>`, { status: 200 });
      const one = await ask("search_nycha_contracts", { contract_id: "BA1", live: true });
      assert.equal(one.json.records[0].vendor, LABEL);
      assert.doesNotMatch(one.text, /ROE/);
    }, d);
  } finally {
    removeDir(d);
  }
});

test("a question the live API cannot be asked is refused, and nothing is sent", async () => {
  await withTools(async ({ ask, calls }) => {
    for (const [tool, args, says] of [
      ["search_contracts", { award_method: "RFP" }, /award_method only as a code/], ["search_nycedc_contracts", { award_method: "RFP", live: true }, /award_method only as a code/], ["search_budget", { fiscal_year: "2025", department_code: "FIRE" }, /department_code only as a code/], ["search_revenue", { fund_class: "CITY" }, /fund_class only as a code/],
      ["get_agency_spending", { agency_code: "NYPD", fiscal_year: "2025" }, /get_agency_spending takes agency_code only as a code/],
      ["search_nycedc_contracts", { expense_category: "IOTB CONSTRUCTION" }, /expense_category only as a code/],
      ["search_contracts", { vendor_code: "Acme Company" }, /vendor_code only as a code.*For a name, use vendor_name/], ["search_nycha_contracts", { vendor_code: "ACME", live: true }, /vendor_code only as a code/],
      ["search_contracts", { amount_max: -1, live: true }, /from \$0 when amount_min is left out.*Add amount_min/], ["search_contracts", { registration_date_to: "1989-12-31", live: true }, /Add registration_date_from/],
      ["search_nycha_contracts", { approved_date_from: "2100-01-01", live: true }, /Add approved_date_to/],
      ["search_budget", { budget_code: "PERSONAL SERVICES" }, /budget_code only as a code/],
      ["search_payroll", { fiscal_year: "2025", agency_code: "Police Department" }, /agency_code only as a code/], ["search_payroll", { fiscal_year: "2025", amount_max: -5 }, /Add amount_min/],
      ["search_payroll", { calendar_year: "25" }, /calendar_year must be a 4-digit year/], ["search_payroll", { fiscal_year: "2025", pay_date_from: "2025-02-01", pay_date_to: "2025-01-01" }, /pay_date_from is after pay_date_to/],
      ["search_contracts", { contract_id: "DO185820252009241", category: "revenue", live: true }, /not a revenue contract/], ["get_contract", { contract_id: "DO185820252009241", category: "revenue", live: true }, /not a revenue contract/],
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
