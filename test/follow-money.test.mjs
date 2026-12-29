// BetaNYC/New-York-City-Budget#366 and #365: budget lines beside their checks, and follow_the_money, from local copies. Every group here is made up. No network.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { centsFrom, cleanName, microsOf, nameKey, readCouncilFiles, recordsOf } from "../dist/council-files.js";
import { build, newDir, removeDir, row } from "./helpers/local-data.mjs";
import { budget, buildBudgets, buildTable, city, sub, withCopies } from "./helpers/local-tables.mjs";

const check = (payee, amount, o = {}) => row({ "Payee Name": payee, "Check Amount": amount, ...o });
const line = (o) => row({ Department: "OPERATIONS", "Budget Code": "0020 (PATROL)", ...o });
const NAMES = `ein,council_name,payee_name,matched_how,date,note
12-3456789,"Made Up Helpers, Inc.",MADE UP HELPERS INC,same cleaned name,2026-12-28,
12-3456789,"Made Up Helpers, Inc.",THE MADE UP HELPERS,checked by a person,2026-12-28,
136400434,Sample Library,SAMPLE LIBRARY,same cleaned name,2026-12-28,
136400434,Test Agency,TEST AGENCY,same cleaned name,2026-12-28,
`;
const AWARDS = `fiscal_year,ein,recipient_name,amount,source,sponsor,agency,status,mocs_id,source_document
FY2025,123456789,"Made Up Helpers, Inc.",5000,Schedule C,Member One,DYCD,Cleared,,FY25 Schedule C
2025,123456789,"Made Up Helpers, Inc.","$5,000.00",Local,Member One,DYCD,Pending,,FY25 Schedule C
FY24,123456789,Made Up Helpers,10.50,Schedule C,,,,,FY24 Schedule C
2025,136400434,Sample Library,70,Schedule C,,,,,FY25 Schedule C
2025,136400434,Test Agency,900,Schedule C,,,,,FY25 Schedule C
2025,222222222,Twin Group,1,Schedule C,,,,,FY25 Schedule C
2025,333333333,"Twin Group, Inc.",2,Schedule C,,,,,FY25 Schedule C
2025,444444444,Nobody Paid Yet Inc,30,Schedule C,,,,,FY25 Schedule C
2009,555555555,Old Awards Group,4,Local,,,,,FY09
2025,555555555,Old Awards Group,4,Local,,,,,FY25
2025,,No Number Group,,Schedule C,,,,,FY25 Schedule C
`;

const ABOUT = '{"date":"2026-12-29","commit":"0123456789"}';
let dir, council;
before(() => {
  dir = newDir();
  build(dir, {
    rows: [
      check("MADE UP HELPERS INC", "100.10"), check("MADE UP HELPERS INC", "7.00", { "Fiscal year": "2024", "Issue Date": "2024-01-05" }), check("The Made Up Helpers", "1.00"), check("MADE UP HELPERS INC", "50.00", { "Sub Vendor": "Yes" }),
      check("MADE UP HELPERS OF ELSEWHERE", "9.00"), check("SAMPLE LIBRARY", "20.00"), check("TEST AGENCY", "4000.00"), check("Twin Group", "3.00"), check("ONLY A VENDOR LLC", "8.00"), check("NOBODY PAID YET, INC.", "6.00"),
      // Budget lines: by code, by another spelling of an agency without a code in the spending, payroll and capital, no code, and another department.
      line({ "Check Amount": "11.00" }), line({ "Check Amount": "2.50", "Spending Category": "Others" }), line({ "Check Amount": "500.00", "Spending Category": "Payroll" }), line({ "Check Amount": "40.00", "Spending Category": "Capital Contracts" }),
      line({ "Check Amount": "99.00", "Sub Vendor": "Yes" }), line({ "Check Amount": "77.00", "Budget Code": "" }), line({ "Check Amount": "66.00", Department: "ELSEWHERE" }),
      line({ Agency: "Department of Environmental Protection", "Budget Code": "0030 (PIPES)", "Check Amount": "7.77" }),
      line({ "Fiscal year": "2024", "Issue Date": "2024-01-05", "Check Amount": "300.00", "Spending Category": "Payroll" }),
    ],
  });
  buildTable(dir, "contracts", [
    city({ "Prime Vendor": "MADE UP HELPERS INC", "Prime Contract ID": "CT126020250000001", "Prime Contract Current Amount": "80.00" }),
    city({ "Prime Vendor": "MADE UP HELPERS INC", "Prime Contract ID": "CT126020240000001", "Prime Contract Current Amount": "5.00", "Prime Contract Registration Date": "2024-06-30" }),
    city({ "Prime Vendor": "MADE UP HELPERS INC", "Document Code": "MA1", "Prime Contract ID": "MA126020250000001", "Prime Contract Current Amount": "9999.00" }),
    sub({ "Sub Vendor": "MADE UP HELPERS INC" }),
    city({ "Prime Vendor": "OLD CONTRACT LLC", "Prime Contract ID": "CT126019990000001", "Prime Contract Registration Date": "1999-01-05" }),
  ]);
  buildTable(dir, "budget", [
    budget(), budget({ "Expense Category": "BOOKS", Modified: "30.00" }), budget({ Year: "2024" }), budget({ Agency: "Department of Environmental Protection", "Budget Code": "0030", "Budget Name": "PIPES", Modified: "5.00" }),
    budget({ "Budget Code": "0099", "Budget Name": "UNUSED", Modified: "1.00" }),
  ]);
  const files = join(dir, "council");
  mkdirSync(files);
  writeFileSync(join(files, "payee_names.csv"), NAMES);
  writeFileSync(join(files, "council_awards.csv.gz"), gzipSync(AWARDS));
  writeFileSync(join(files, "about.json"), ABOUT);
  council = readCouncilFiles(files);
});
after(() => removeDir(dir));
const asking = (fn, files = council) => withCopies(dir, fn, undefined, files);

test("budget lines: each beside the checks of its year, agency, department and code; payroll, capital and sub-vendors left out", () =>
  asking(async ({ ask, calls }) => {
    const j = (await ask("search_budget", { group_by: "budget_line" })).json;
    assert.deepEqual(j.groups.map((g) => [g.fiscal_year, g.agency_code, g.budget_code, g.modified, g.spending_matched, g.spent, g.checks, g.payroll_and_capital_checks_left_out]), [
      ["2025", "056", "0020", "150.00", "yes", "13.50", 2, "540.00"],
      ["2024", "056", "0020", "120.00", "no: only payroll or capital checks", "", 0, "300.00"],
      ["2025", "826", "0030", "5.00", "yes", "7.77", 1, "0.00"],
      ["2025", "056", "0099", "1.00", "no: no checks with this agency, department and budget code", "", 0, "0.00"],
    ]);
    assert.deepEqual([j.totals.budget_lines, j.totals.modified], [4, "276.00"]);
    assert.ok(j.notes.some((n) => /Payroll and capital checks are always left out/.test(n)) && j.notes.some((n) => /2 of the 4 lines on this page/.test(n)));
    assert.equal(j.spending_from.as_of, "2026-12-20");
    assert.match(j.source.changed_by_betanyc.detail, /joined to it the checks/);
    // A keyword picks lines, and a line stays whole.
    const books = (await ask("search_budget", { group_by: "budget_line", keyword: "books" })).json;
    assert.deepEqual(books.groups.map((g) => [g.modified, g.budget_records, g.spent]), [["150.00", 2, "13.50"]]);
    const paged = [];
    for (let page = 1; page <= 4; page++) paged.push(...(await ask("search_budget", { group_by: "budget_line", page, page_size: 1 })).json.groups);
    assert.deepEqual(paged, j.groups);
    assert.equal((await ask("search_budget", { group_by: "budget_line", keyword: "zzz" })).json.showing, "No budget lines match.");
    for (const [args, why] of [[{ entity: "nycha" }, /for the City's budget/], [{ live: true }, /only with BetaNYC's copy/], [{ fiscal_year: "2010" }, /does not cover year 2010/]]) {
      const r = await ask("search_budget", { group_by: "budget_line", ...args });
      assert.ok(r.error);
      assert.match(r.text, why);
    }
    assert.equal(calls.length, 0);
  }));

test("budget lines without a spending copy are still an answer, which says so", async () => {
  const d = newDir();
  try {
    buildBudgets(d);
    await withCopies(d, async ({ ask }) => {
      const j = (await ask("search_budget", { group_by: "budget_line", fiscal_year: "2025" })).json;
      assert.ok(j.groups.length && !("spent" in j.groups[0]));
      assert.ok(j.notes.some((n) => /spending data is not available/.test(n)));
      const r = await ask("follow_the_money", { organization: "acme" });
      assert.ok(r.error);
      assert.match(r.text, /needs BetaNYC's copies/);
    });
  } finally {
    removeDir(d);
  }
});

test("follow_the_money: awards, contracts and payments by year, under every checked name, and each kind apart", () =>
  asking(async ({ ask, calls }) => {
    for (const organization of ["made up helpers", "Made Up Helpers, Inc.", "THE MADE UP HELPERS", "12-3456789", "123456789"]) {
      const j = (await ask("follow_the_money", { organization })).json;
      assert.deepEqual([j.organization.ein, j.totals.city_payments, j.totals.checks, j.totals.contracts_and_orders_and_master_agreements], ["123456789", "108.10", 3, 3], organization);
    }
    const { json: j, text } = await ask("follow_the_money", { organization: "Made Up Helpers" });
    assert.deepEqual(j.by_fiscal_year, [
      { fiscal_year: "2024", council_awards: [{ status: "not given", awards: 1, amount: "10.50" }], city_payments: { amount: "7.00", checks: 1 }, contracts_registered: { contracts: 1, contracts_amount: "5.00", orders: 0, orders_amount: "0.00", master_agreements: 0 } },
      { fiscal_year: "2025", council_awards: [{ status: "Cleared", awards: 1, amount: "5000.00" }, { status: "Pending", awards: 1, amount: "5000.00" }], city_payments: { amount: "101.10", checks: 2 }, contracts_registered: { contracts: 1, contracts_amount: "80.00", orders: 0, orders_amount: "0.00", master_agreements: 1 } },
    ]);
    assert.deepEqual(j.how_the_names_were_matched.map((m) => [m.payee_name, m.matched_how]), [["MADE UP HELPERS INC", "same cleaned name"], ["THE MADE UP HELPERS", "checked by a person"]]);
    assert.deepEqual(j.payments_by_payee_name.map((p) => p.amount), ["107.10", "1.00"]);
    assert.deepEqual([j.council_awards.length, j.contracts.length], [3, 3]);
    for (const say of [/not proof that a Council award was paid/, /Never add them together/, /BetaNYC joined these files by name/]) assert.match(j.notes.join(" "), say);
    assert.deepEqual(Object.keys(j.answered_from), ["payments", "contracts", "council_awards"]);
    assert.deepEqual(j.other_sources.map((s) => s.publisher), ["Office of the New York City Comptroller", "New York City Council"]);
    assert.match(text, /BetaNYC modified this data: joined payments, contracts and Council awards/);
    const one = (await ask("follow_the_money", { organization: "Made Up Helpers", fiscal_year: "2024", limit: 1 })).json;
    assert.deepEqual([one.totals.city_payments, one.by_fiscal_year.length, one.contracts.length, one.council_awards.length], ["7.00", 1, 1, 1]);
    assert.equal(calls.length, 0);
  }));

test("follow_the_money: the City's own EIN is never one organization", () =>
  asking(async ({ ask }) => {
    const j = (await ask("follow_the_money", { organization: "Sample Library" })).json;
    assert.deepEqual([j.totals.city_payments, j.totals.council_awards], ["20.00", [{ status: "not given", awards: 1, amount: "70.00" }]]);
    assert.deepEqual([j.other_names_with_this_ein_not_counted.names, j.other_names_with_this_ein_not_counted.with_the_most_awards.map((x) => x.name)], [1, ["Test Agency"]]);
    assert.match(j.other_names_with_this_ein_not_counted.note, /City of New York's own EIN/);
    const ein = (await ask("follow_the_money", { organization: "13-6400434" })).json;
    assert.deepEqual([ein.found, ein.council_award_recipients.map((o) => o.name)], ["more than one", ["Sample Library", "Test Agency"]]);
  }));

test("follow_the_money never guesses, and says what is missing", () =>
  asking(async ({ ask }) => {
    const twins = (await ask("follow_the_money", { organization: "Twin Group" })).json;
    assert.deepEqual([twins.found, twins.council_award_recipients.map((o) => o.ein)], ["more than one", ["222222222", "333333333"]]);
    const chosen = (await ask("follow_the_money", { organization: "Twin Group", ein: "33-3333333" })).json;
    assert.equal(chosen.organization.ein, "333333333");
    const part = (await ask("follow_the_money", { organization: "helpers" })).json;
    assert.deepEqual([part.found, part.council_award_recipients.length, part.payees_not_linked_to_an_award.map((p) => p.name)], ["more than one", 1, ["MADE UP HELPERS OF ELSEWHERE"]]);
    // Awards and no checked payee: the payee of the same name is named, not counted.
    const none = (await ask("follow_the_money", { organization: "Nobody Paid Yet Inc" })).json;
    assert.deepEqual([none.totals.city_payments, none.payees_with_the_same_name_not_counted.map((p) => p.name)], ["0.00", ["NOBODY PAID YET, INC."]]);
    assert.match(none.what_is_missing, /links no City payee to it/);
    // Payments and no award.
    const vendor = (await ask("follow_the_money", { organization: "Only a Vendor LLC" })).json;
    assert.equal(vendor.totals.city_payments, "8.00");
    assert.match(vendor.what_is_missing, /No Council award recipient is linked/);
    assert.equal((await ask("follow_the_money", { organization: "No Number Group" })).json.totals.council_awards[0].amount, "0.00");
    assert.equal((await ask("follow_the_money", { organization: "qqq qqq" })).json.found, "nothing");
    for (const [args, why] of [[{ organization: "99-9999999" }, /No Council award recipient has the EIN/], [{ organization: "a" }, /at least 3 letters/], [{ organization: "ab ".repeat(21) }, /at most 20 words/], [{ organization: "ab ".repeat(9_000) }, /at most 200 letters/], [{ organization: "Twin Group", fiscal_year: "1999" }, /has fiscal years 2024 to 2025/], [{ organization: "Twin Group", fiscal_year: "25" }, /4-digit/]]) {
      const r = await ask("follow_the_money", args);
      assert.ok(r.error, JSON.stringify(args));
      assert.match(r.text, why);
    }
  }));

test("follow_the_money: a year that a file lacks is not known, never $0", () =>
  asking(async ({ ask }) => {
    const j = (await ask("follow_the_money", { organization: "Old Awards Group" })).json;
    assert.deepEqual(j.by_fiscal_year.map((y) => [y.fiscal_year, typeof y.council_awards, y.city_payments]), [
      ["2009", "object", "not known: the spending copy does not have this year"], ["2025", "object", { amount: "0.00", checks: 0 }],
    ]);
    assert.ok(j.notes.some((n) => /payments are known for fiscal years 2024 to 2025, awards for 2009, 2024, 2025/.test(n)));
    // A contract of a year with no awards file and no payments.
    const old = (await ask("follow_the_money", { organization: "OLD CONTRACT LLC" })).json;
    assert.deepEqual(old.by_fiscal_year.map((y) => [y.fiscal_year, y.council_awards, y.city_payments, y.contracts_registered.contracts]), [
      ["1999", "not known: the awards file does not have this year", "not known: the spending copy does not have this year", 1],
    ]);
    const known = (await ask("follow_the_money", { organization: "Made Up Helpers" })).json;
    assert.ok(!known.notes.some((n) => /not in every file/.test(n)));
  }));

test("follow_the_money: the names to choose from have all their payments and contracts, also when more than 300 names fit", async () => {
  const d = newDir();
  const many = Array.from({ length: 305 }, (_, i) => `CROWD ${String(i).padStart(3, "0")} BUILDERS`);
  try {
    // LAST has the largest payment and, by name, one of the last contracts: the list of vendors is cut before it.
    build(d, { rows: [check("CROWD ZZZ BUILDERS", "900.00"), ...many.map((n) => check(n, "1.00"))] });
    buildTable(d, "contracts", [...many.flatMap((n, i) => [1, 2].map((k) => city({ "Prime Vendor": n, "Prime Contract ID": `CT12602025${String(i * 10 + k).padStart(7, "0")}` }))), city({ "Prime Vendor": "CROWD ZZZ BUILDERS", "Prime Contract ID": "CT126020259999999" })]);
    await withCopies(d, async ({ ask }) => {
      const j = (await ask("follow_the_money", { organization: "crowd" })).json;
      assert.deepEqual(j.payees_not_linked_to_an_award[0], { name: "CROWD ZZZ BUILDERS", paid_in_all_years: "900.00", checks: 1, contracts: 1 });
      assert.match(j.showing, /300 or more|30\d or more/);
    });
  } finally {
    removeDir(d);
  }
});

test("follow_the_money without the Council's files answers on payments and contracts, and says so", () =>
  asking(async ({ ask }) => {
    const j = (await ask("follow_the_money", { organization: "MADE UP HELPERS INC" })).json;
    assert.deepEqual([j.totals.city_payments, "council_awards" in j], ["107.10", false]);
    assert.match(j.what_is_missing, /no list of City Council awards/);
    assert.match((await ask("follow_the_money", { organization: "12-3456789" })).text, /no list of City Council awards.*no EINs/);
  }, null));

test("follow_the_money: a name gets only its own awards and payments, and its EIN's other names are named; the EIN gives all, split by name", () => {
  const files = join(dir, "council2");
  mkdirSync(files);
  writeFileSync(join(files, "about.json"), ABOUT);
  writeFileSync(join(files, "council_awards.csv.gz"), gzipSync(`${AWARDS}2025,777777777,Pretend Sponsor Inc.,40,Local,,,Cleared,,F\n2024,777777777,"Pretend Sponsor, Inc",2,Local,,,Cleared,,F\n2025,777777777,Sponsored Test Project,300,Local,,,CLEARED,,F\n2025,777777777,Sponsored Test Project,5,Local,,,Pending,,F\n`));
  writeFileSync(join(files, "payee_names.csv"), `${NAMES}777777777,Pretend Sponsor Inc.,TEST AGENCY,"same cleaned name, cut at 60 letters",2026-12-28,\n222222222,Twin Group,Twin Group,same cleaned name,2026-12-28,This payee name also matches EIN 333333333\n`);
  return asking(async ({ ask }) => {
    const get = async (args) => (await ask("follow_the_money", args)).json;
    const project = await get({ organization: "sponsored test project" });
    assert.deepEqual([project.totals.city_payments, project.totals.council_awards], ["0.00", [{ status: "Cleared", awards: 1, amount: "300.00" }, { status: "Pending", awards: 1, amount: "5.00" }]]);
    assert.match(project.what_is_missing, /^No payment was found under this name.*through a sponsor/);
    assert.deepEqual(project.other_names_with_this_ein_not_counted, { ein: "777777777", names: 1, council_awards: [{ status: "Cleared", awards: 2, amount: "42.00" }], names_with_awards: 1, with_the_most_awards: [{ name: "Pretend Sponsor Inc.", council_awards: [{ status: "Cleared", awards: 2, amount: "42.00" }] }] });
    assert.ok(project.notes.some((n) => /fiscal sponsor can have been paid for it/.test(n)));
    assert.doesNotMatch(JSON.stringify(project), /4000/, "the sponsor's payments are nowhere in it");
    const sponsor = await get({ organization: "Pretend Sponsor" });
    assert.deepEqual([sponsor.totals.city_payments, sponsor.totals.council_awards], ["4000.00", [{ status: "Cleared", awards: 2, amount: "42.00" }]]);
    const all = await get({ organization: "77-7777777" });
    assert.deepEqual([all.totals.city_payments, all.totals.council_awards[0]], ["4000.00", { status: "Cleared", awards: 3, amount: "342.00" }]);
    assert.deepEqual(all.names_with_this_ein.names.map((n) => [n.name, n.council_awards[0].amount, n.city_payments]), [["Pretend Sponsor Inc.", "42.00", { amount: "4000.00", checks: 1 }], ["Sponsored Test Project", "300.00", "no payee is linked to this name"]]);
    const year = await get({ organization: "sponsored test project", fiscal_year: "2024" });
    assert.deepEqual([year.totals.council_awards, year.other_names_with_this_ein_not_counted.council_awards[0].amount], [[], "2.00"]);
    const twin = await get({ organization: "Twin Group", ein: "222222222" });
    assert.match(twin.how_the_names_were_matched[0].note, /also matches EIN 333333333/);
    assert.ok(twin.notes.some((n) => /fits another EIN too/.test(n)));
  }, readCouncilFiles(files));
});

test("follow_the_money: a year asked for that a file lacks is said to be not known, also when nothing matches", async () => {
  const d = newDir();
  const notKnown = (what) => `not known: the ${what} does not have this year`;
  try {
    build(d, { rows: [check("MADE UP HELPERS INC", "7.00", { "Fiscal year": "2023", "Issue Date": "2023-01-05" }), check("MADE UP HELPERS INC", "1.00")] });
    // The first contract is of fiscal year 2024.
    buildTable(d, "contracts", [city({ "Prime Vendor": "OLD CONTRACT LLC", "Prime Contract Registration Date": "2024-01-05" })]);
    await withCopies(d, async ({ ask }) => {
      for (const organization of ["12-3456789", "Made Up Helpers", "Old Awards Group"]) {
        const r = await ask("follow_the_money", { organization, fiscal_year: "2023" });
        const j = r.json;
        const paid = organization === "Old Awards Group" ? { amount: "0.00", checks: 0 } : { amount: "7.00", checks: 1 };
        assert.deepEqual(j.by_fiscal_year, [{ fiscal_year: "2023", council_awards: notKnown("awards file"), city_payments: paid, contracts_registered: notKnown("contracts copy") }], organization);
        assert.deepEqual([j.totals.council_awards, j.council_awards_listed, j.totals.contracts_and_orders_and_master_agreements, j.contracts_listed], [notKnown("awards file"), notKnown("awards file"), notKnown("contracts copy"), notKnown("contracts copy")]);
        assert.ok(j.notes.some((n) => /Some years are not in every file/.test(n)));
      }
      // Its EIN's other names too.
      const library = (await ask("follow_the_money", { organization: "Sample Library", fiscal_year: "2023" })).json;
      assert.equal(library.other_names_with_this_ein_not_counted.council_awards, notKnown("awards file"));
      // All years: the total says that the awards file lacks one of them.
      assert.ok((await ask("follow_the_money", { organization: "Made Up Helpers" })).json.notes.some((n) => /Some years are not in every file/.test(n)));
    }, undefined, council);
    // A year that every file has, with nothing in it, is a real zero.
    await asking(async ({ ask }) => {
      const j = (await ask("follow_the_money", { organization: "Old Awards Group", fiscal_year: "2024" })).json;
      assert.deepEqual([j.by_fiscal_year.map((y) => [y.fiscal_year, y.council_awards]), j.totals.council_awards], [[["2024", []]], []]);
    });
  } finally {
    removeDir(d);
  }
});

test("follow_the_money: the names of an EIN are picked by the year asked for, and with what is not shown they add up to the total", () => {
  const files = join(dir, "council3");
  mkdirSync(files);
  writeFileSync(join(files, "about.json"), ABOUT);
  const name = (i) => `Crowd ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))} Project`;
  // 30 names with many awards in 2024 and one in 2025. "Quiet Branch" has one award of its life, in 2025, and it is the largest; "Two Branch" has two.
  const crowd = Array.from({ length: 30 }, (_, i) => [...Array(3).fill(`2024,888888888,${name(i)},1,Local,,,Cleared,,F`), `2025,888888888,${name(i)},10,Local,,,Cleared,,F`]).flat();
  const rows = [...crowd, "2025,888888888,Two Branch,5,Local,,,Cleared,,F", "2025,888888888,Two Branch,5,Local,,,Pending,,F", "2025,888888888,Quiet Branch,280000,Local,,,Cleared,,F", "2009,888888888,Gone Branch,3,Local,,,Cleared,,F"];
  writeFileSync(join(files, "council_awards.csv.gz"), gzipSync(`${AWARDS}${rows.join("\n")}\n`));
  // One payee under two names, and one under a name that is not shown.
  writeFileSync(join(files, "payee_names.csv"), `${NAMES}888888888,Two Branch,TEST AGENCY,checked by a person,2026-12-28,\n888888888,Quiet Branch,TEST AGENCY,checked by a person,2026-12-28,\n888888888,Quiet Branch,SAMPLE LIBRARY,checked by a person,2026-12-28,\n`);
  const sum = (lists) => lists.flat().filter((s) => s.status === "Cleared").reduce((n, s) => [n[0] + s.awards, n[1] + Number(s.amount)], [0, 0]);
  return asking(async ({ ask }) => {
    const j = (await ask("follow_the_money", { organization: "88-8888888", fiscal_year: "2025" })).json;
    const n = j.names_with_this_ein;
    assert.equal(n.showing, "25 of the 32 names with awards or payments in fiscal year 2025, most awards first. 1 more name has no awards or payments");
    assert.deepEqual(n.names.slice(0, 2).map((x) => [x.name, x.city_payments]), [["Two Branch", { amount: "4000.00", checks: 1 }], ["Quiet Branch", { amount: "4020.00", checks: 2 }]]);
    assert.equal(n.names_not_shown.names, 7);
    assert.deepEqual(sum([...n.names, n.names_not_shown].map((x) => x.council_awards)), sum([j.totals.council_awards]));
    assert.deepEqual(sum([j.totals.council_awards]), [32, 280305]);
    assert.deepEqual([n.payees_linked_to_more_than_one_name.payees, j.totals.city_payments], [["TEST AGENCY"], "4020.00"]);
    const o = (await ask("follow_the_money", { organization: "Two Branch", fiscal_year: "2025" })).json.other_names_with_this_ein_not_counted;
    assert.deepEqual([o.names, o.names_with_awards, o.with_the_most_awards.length, o.names_not_shown.names], [32, 31, 10, 21]);
    assert.deepEqual(sum([...o.with_the_most_awards, o.names_not_shown].map((x) => x.council_awards)), sum([o.council_awards]));
    assert.deepEqual(sum([o.council_awards]), [31, 280300]);
    // A year the awards file lacks: no name is said to have no awards.
    const files4 = join(dir, "council4");
    mkdirSync(files4);
    writeFileSync(join(files4, "about.json"), ABOUT);
    writeFileSync(join(files4, "payee_names.csv"), NAMES);
    writeFileSync(join(files4, "council_awards.csv.gz"), gzipSync(`${AWARDS.split("\n")[0]}\n${rows.filter((x) => !x.startsWith("2024")).join("\n")}\n`));
    await asking(async ({ ask: again }) => {
      const lacks = (await again("follow_the_money", { organization: "88-8888888", fiscal_year: "2024" })).json;
      assert.equal(lacks.names_with_this_ein.showing, "0 of the 0 names with payments in fiscal year 2024, largest payments first. 33 more names have no payments");
      assert.match(lacks.totals.council_awards, /^not known/);
    }, readCouncilFiles(files4));
  }, readCouncilFiles(files));
});

test("follow_the_money: a wrong ein is refused, and dots do not get past the limit on words", () =>
  asking(async ({ ask }) => {
    for (const [args, why] of [
      [{ organization: "No Number Group", ein: "not-an-ein" }, /ein must be 9 digits/], [{ organization: "Twin Group", ein: "1234" }, /ein must be 9 digits/], [{ organization: "Twin Group", ein: "99-9999999" }, /No Council award recipient has the EIN/],
      [{ organization: "a.".repeat(21) }, /at most 20 words/], [{ organization: "a'".repeat(21) }, /at most 20 words/],
    ]) {
      const r = await ask("follow_the_money", args);
      assert.ok(r.error, JSON.stringify(args));
      assert.match(r.text, why);
    }
  }));

test("the Council's files take less than 100 MB once read", () => {
  const code = `import { readCouncilFiles } from "${new URL("../dist/council-files.js", import.meta.url).href}"; const used = () => (gc(), process.memoryUsage()); const kept = (m) => m.heapUsed + m.arrayBuffers;
    const a = used(); const c = readCouncilFiles(); c.groups(); const b = used(); console.log(Math.round((kept(b) - kept(a)) / 1e6), c.groups().length);`;
  const r = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", code], { encoding: "utf8" });
  const [megabytes, groups] = r.stdout.trim().split(" ").map(Number);
  assert.ok(groups > 5_000 && megabytes < 100, `${r.stdout}${r.stderr}`);
});

test("the files that come with the program can be read, and never have a suggestion as a match", () => {
  const shipped = readCouncilFiles();
  assert.match(shipped.commit, /^[0-9a-f]{40}$/);
  const all = shipped.groups();
  assert.ok(all.length > 5_000 && all.reduce((n, o) => n + o.rows.length, 0) > 150_000);
  for (const o of all) for (const p of o.payees) {
    assert.match(p.matched_how, /^(same cleaned name(, cut at 60 letters)?|checked by a person)$/);
    if (p.matched_how === "same cleaned name") assert.equal(nameKey(p.payee_name), o.key, "the rule here is the rule the list was made with");
  }
  const [one] = all;
  for (const a of shipped.awardsOf(one)) assert.deepEqual([a.ein, nameKey(a.recipient_name)], [one.ein, one.key]);
  assert.ok(all.filter((o) => o.ein === "136400434").length > 100);
  assert.equal(cleanName("O'Made-Up & Co."), "OMADE UP CO");
});

test("the Council's files: CSV with quotes, amounts to the cent, and a file that is not right is refused", () => {
  const read = (s) => [...recordsOf(Buffer.from(s))].map((x) => x.record);
  assert.deepEqual(read('\uFEFFa,b\r\n"x, ""y""\nz",2\r\n\n"é",\n,3'), [{ a: 'x, "y"\nz', b: "2" }, { a: "é", b: "" }, { a: "", b: "3" }]);
  assert.deepEqual(["5", "$1,234.5", "-0.05", "(2.00)", "19586.250890154875"].map((x) => centsFrom(microsOf(x))), [500n, 123450n, -5n, -200n, 1958625n]);
  assert.equal(centsFrom(["0.333333", "0.333333", "0.333334"].map(microsOf).reduce((a, b) => a + b)), 100n, "shares add up to the whole");
  assert.throws(() => microsOf("ten"));
  for (const s of ["The Made-Up Helpers, Inc.", "MADE UP HELPERS", "Made Up Helpers (CWE)", "made up helpers corp"]) assert.equal(nameKey(s), "MADEUPHELPERS", s);
  assert.notEqual(nameKey("Made Up Helpers of the Bronx"), nameKey("Made Up Helpers"));
  assert.equal(nameKey("Test & Try Ctr"), nameKey("Test and Try Center"));
  const d = newDir();
  try {
    assert.equal(readCouncilFiles(d), undefined);
    writeFileSync(join(d, "about.json"), ABOUT);
    writeFileSync(join(d, "payee_names.csv"), NAMES);
    writeFileSync(join(d, "council_awards.csv.gz"), gzipSync(AWARDS.replace("sponsor", "other")));
    assert.throws(() => readCouncilFiles(d).groups(), /has no sponsor/);
  } finally {
    removeDir(d);
  }
});
