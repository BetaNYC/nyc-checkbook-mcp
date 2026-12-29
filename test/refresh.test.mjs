// #93: the weekly refresh: what to ask for, filing a download, a build beside the saved years, and what stops it. No network.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { TABLES } from "../scripts/local-data/tables.mjs";
import { compare, main, totals } from "../scripts/local-data/refresh.mjs";
import { ALL_TABLES, COUNTED, REQUESTS, requestsOn } from "../scripts/local-data/requests.mjs";
import { OPTIONAL } from "../scripts/local-data/release.mjs";
import { newDir, removeDir, row, toCsv as spendingCsv } from "./helpers/local-data.mjs";
import { budget, city, edc, nycedcCheck, nycha, nychaBudget, nychaCheck, nychaRevenue, pay, pending, revenue, toCsv, withCopies } from "./helpers/local-tables.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/local-data/refresh.mjs", import.meta.url));
const MONDAY = "2025-12-15";
const NEXT = "2025-12-22";
const readJson = (...path) => JSON.parse(readFileSync(join(...path), "utf8"));
const csvOf = (table, rows) => (table === "spending" ? spendingCsv(rows) : toCsv(table, rows));

/** The program in this process, on a day of the test's choosing; what it lists is in `out`. */
async function refresh(today, ...args) {
  const [write, log] = [process.stderr.write, console.log];
  const out = [];
  let err = "";
  process.stderr.write = (s) => ((err += s), true);
  console.log = (s) => out.push(s);
  try {
    return { line: await main([...args, ...(args[0] === "build" ? ["--memory", "500MB", "--threads", "1"] : [])], today), out, err };
  } finally {
    process.stderr.write = write;
    console.log = log;
  }
}

/** A year of one table, 200 records of $1, or of another amount. */
const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const YEARLY = {
  spending: (y, n = 200, o = {}) => many(n, (i) => row({ "Fiscal year": String(y), "Issue Date": `${y}-01-05`, "Check Amount": "1.00", "Document ID": `S${i}`, ...o })),
  "spending-nycha": (y, n = 200, o = {}) => many(n, (i) => nychaCheck({ Year: String(y), "Issue Date": `${y}-01-05`, "Document ID": `N${y}-${i}`, "Check Amount": "1.00", "Amount Spent": "1.00", ...o })),
  budget: (y, n = 200, o = {}) => many(n, (i) => budget({ Year: String(y), "Budget Code": String(1000 + i), ...o })),
  "budget-nycha": (y, n = 200, o = {}) => many(n, () => nychaBudget({ Year: String(y), ...o })),
  revenue: (y, n = 200, o = {}) => many(n, () => revenue({ "Budget Fiscal Year": String(y), "Fiscal Year": String(y), ...o })),
  "revenue-nycha": (y, n = 200, o = {}) => many(n, () => nychaRevenue({ "Budget Fiscal Year": String(y), ...o })),
};
const WHOLE = {
  "spending-nycedc": [nycedcCheck()],
  contracts: [city()],
  "contracts-pending": [pending()],
  "contracts-nycha": [nycha("Agreement"), nycha("Release"), nycha("Line")],
  "contracts-nycedc": [edc()],
};
const rowsOf = ({ table, year }) => (year ? YEARLY[table](year) : WHOLE[table]);

let work, SAVED, BUILDS, n = 0;
/** Files a download, or says why not. */
async function file(saved, today, id, rows, { args = [], count = rows.length, table = id.replace(/-\d{4}$/, ""), name } = {}) {
  const path = join(work, name ?? `d${n++}.csv`);
  writeFileSync(path, csvOf(table, rows));
  return (await refresh(today, "add", saved, id, path, "--rows", String(count), ...args)).line;
}
/** Everything a week asks for. `change` gives other records for an id. */
async function week(saved, today, change = {}) {
  for (const r of requestsOn(today).filter((x) => x.weekly)) assert.match(await file(saved, today, r.id, change[r.id] ?? rowsOf(r)), /^OK/, r.id);
}
/** A copy of the state after the first build, for a test to go on from. */
const after1 = () => {
  const d = join(work, `case${n++}`);
  mkdirSync(d);
  cpSync(SAVED, join(d, "saved"), { recursive: true });
  cpSync(BUILDS, join(d, "builds"), { recursive: true });
  return [join(d, "saved"), join(d, "builds")];
};

before(async () => {
  work = newDir();
  SAVED = join(work, "saved");
  BUILDS = join(work, "builds");
  mkdirSync(SAVED);
  // The City's spending is there as one file of all years, with a year that cannot be, like the real one.
  const all = [...requestsOn(MONDAY).filter((r) => r.table === "spending").flatMap(rowsOf), row({ "Fiscal year": "2107" })];
  assert.match(await file(SAVED, MONDAY, "spending-all", all, { table: "spending", args: ["--downloads", "2"] }), /^OK/);
  for (const r of requestsOn(MONDAY).filter((x) => x.table !== "spending")) assert.match(await file(SAVED, MONDAY, r.id, rowsOf(r)), /^OK/, r.id);
  const { line, err } = await refresh(MONDAY, "build", SAVED, BUILDS);
  assert.equal(line, `OK (${MONDAY}, 11 tables built of 11)`, err);
});
after(() => removeDir(work));

test("what a week asks for: this year and last year by each fiscal year, and the contracts whole", () => {
  const weekly = (day) => requestsOn(day).filter((r) => r.weekly).map((r) => r.id);
  assert.deepEqual(weekly("2026-12-28"), [
    "spending-2027", "spending-2026", "spending-nycha-2026", "spending-nycha-2025", "spending-nycedc", "contracts", "contracts-pending", "contracts-nycha", "contracts-nycedc",
    "budget-2027", "budget-2026", "budget-nycha-2026", "budget-nycha-2025", "revenue-2027", "revenue-2026", "revenue-nycha-2026", "revenue-nycha-2025",
  ]);
  // NYCHA's year turns in January, the City's in July.
  assert.ok(weekly("2027-01-01").includes("spending-nycha-2027") && weekly("2027-06-30").includes("spending-2027") && !weekly("2027-06-30").includes("spending-2028") && weekly("2027-07-01").includes("spending-2028"));
  assert.deepEqual(Object.keys(ALL_TABLES).sort(), ["spending", ...Object.keys(TABLES)].sort());
  assert.deepEqual(Object.keys(ALL_TABLES).filter((t) => !Object.hasOwn(REQUESTS, t)), OPTIONAL, "never asked of Checkbook NYC, and a release can be without it");
  for (const r of Object.values(REQUESTS)) assert.ok(r.columns.length && r.money.length && (!r.year || r.columns.includes(r.yearColumn)), r.table);
});

test("ask lists only what is due: the week's after 7 days, the older years after three months", async () => {
  assert.deepEqual((await refresh(MONDAY, "ask", SAVED)).out, []);
  const { out, line } = await refresh(NEXT, "ask", SAVED);
  assert.equal(line, "OK (17 to ask for)");
  assert.match(out[0], /^spending-2026\tSpending, Citywide .*: 2026\tlast asked for: 2025-12-15$/);
  assert.equal((await refresh("2026-03-15", "ask", SAVED)).out.length, 17, "91 days");
  assert.equal((await refresh("2026-03-16", "ask", SAVED)).out.length, requestsOn("2026-03-16").length);
  assert.equal((await refresh(MONDAY, "ask", SAVED, "--all")).out.length, requestsOn(MONDAY).length);
});

test("a download is refused when its columns, its year or its count are not right, and nothing is filed", async () => {
  const saved = join(work, "refused");
  mkdirSync(saved);
  const good = YEARLY.budget(2026, 3);
  const text = (change) => { const f = join(work, `t${n++}.csv`); writeFileSync(f, change(toCsv("budget", good))); return f; };
  const add = async (...args) => (await refresh(MONDAY, "add", saved, ...args)).line;
  for (const [args, why] of [
    [["budget-2026", text((t) => t.replace('"Modified"', '"Changed"')), "--rows", "3"], /Lost - Modified\. New - Changed/],
    [["budget-2026", text((t) => t.replaceAll('"2026"', '"2025"')), "--rows", "3"], /3 records of another year than 2026/],
    [["budget-2026", text((t) => t), "--rows", "4"], /has 3 records and the site said 4/],
    [["budget-2026", text((t) => t), text((t) => `${t.split("\n")[0]}\n`), "--rows", "3"], /has no records in it/],
    [["budget-2026", text((t) => t)], /--rows N is needed/],
    [["budget-2026", "--rows", "3"], /which file/],
    [["budget-1999", text((t) => t), "--rows", "3"], /there is no request budget-1999/],
    [["contracts", "--rows", "0"], /contracts cannot be empty/],
    [["budget-2026", text((t) => t), "--rows", "3", "--day", "2025-12-16"], /not in the future/],
    [["budget-2026", join(work, "not-there.csv"), "--rows", "3"], /is not there/],
  ]) {
    const line = await add(...args);
    assert.match(line, /^FAIL \([^,()]*\)$/);
    assert.match(line, why);
    if (existsSync(join(saved, "budget-2026"))) assert.deepEqual(readdirSync(join(saved, "budget-2026")), []);
  }
  const f = text((t) => t);
  assert.match(await add("budget-2026", f, "--rows", "3"), /^OK/);
  assert.match(await add("budget-2026", f, "--rows", "3"), /has a download of 2025-12-15 already/);
  assert.ok(existsSync(f), "the file a person downloaded stays");
});

test("a .zip in pieces is filed, and a file can stay where it is", { skip: spawnSync("zip", ["-v"]).status !== 0 }, async () => {
  const saved = join(work, "zipped");
  mkdirSync(saved);
  const dir = join(work, "pieces");
  mkdirSync(dir);
  for (const i of [0, 1]) writeFileSync(join(dir, `part_${i}.csv`), toCsv("budget", YEARLY.budget(2026, 3, { Department: `D${i}` })));
  assert.equal(spawnSync("zip", ["-qj", join(work, "b.zip"), join(dir, "part_0.csv"), join(dir, "part_1.csv")]).status, 0);
  assert.match((await refresh(MONDAY, "add", saved, "budget-2026", join(work, "b.zip"), "--rows", "6")).line, /^OK/);
  assert.equal(readJson(saved, "budget-2026", MONDAY, "download.json").files.length, 2);
  assert.match((await refresh("2025-12-16", "add", saved, "budget-2026", join(work, "b.zip"), join(work, "b.zip"), "--rows", "12")).line, /two of the files are the same/);
  assert.match((await refresh(MONDAY, "add", saved, "budget-2025", join(dir, "part_0.csv"), "--rows", "3", "--in-place")).line, /another year/);
  assert.match((await refresh(MONDAY, "add", saved, "contracts", join(work, "b.zip"), "--rows", "6", "--in-place")).line, /cannot stay in place/);
});

test("the first build has every table, and the server answers from it", async () => {
  const d = join(BUILDS, MONDAY);
  assert.deepEqual(readdirSync(d).filter((f) => !f.includes(".")).sort(), Object.keys(REQUESTS).sort());
  assert.equal(readJson(d, "spending", "current.json").downloads, 2);
  assert.equal((await refresh(MONDAY, "check", SAVED, BUILDS)).line, `OK (built ${MONDAY})`);
  await withCopies(d, async ({ ask, calls }) => {
    assert.equal((await ask("sum_spending", { fiscal_year: "2025" })).error, false);
    assert.equal((await ask("sum_spending", { entity: "nycha", fiscal_year: "2010" })).error, false);
    assert.equal(calls.length, 0);
  });
});

test("a second week: new years beside the saved ones, the City's too, and both days in the answers", async () => {
  const [saved, builds] = after1();
  assert.equal((await refresh(NEXT, "build", saved, builds)).line, `none newer (${MONDAY})`, "a day of grace");
  assert.match((await refresh("2025-12-23", "build", saved, builds)).line, /^FAIL \(not downloaded this week - spending-2026 and /);
  await week(saved, NEXT, { "spending-2026": YEARLY.spending(2026, 250), contracts: [city(), city({ "Prime Contract ID": "CT105620260000009" })] });
  const { line, err } = await refresh(NEXT, "build", saved, builds);
  assert.equal(line, `OK (${NEXT}, 11 tables built of 11)`, err);
  const d = join(builds, NEXT);
  const spending = readJson(d, "spending", "current.json");
  assert.deepEqual([spending.data_date, spending.data_date_to, spending.downloads, spending.rows], [MONDAY, NEXT, 4, 17 * 200 + 50 + 1]);
  const report = readFileSync(join(d, "report.md"), "utf8");
  assert.match(report, /\| 2026 \| 200 \| 250 \| 200 \| 250 \| 200\.00 \| 250\.00 \| 0\.00 \| 0\.00 \| no \|/);
  assert.match(report, /## budget\n[^#]*The same records and money/);
  await withCopies(d, async ({ ask }) => assert.match((await ask("sum_spending", { fiscal_year: "2026" })).json.answered_by, /2025-12-15 to 2025-12-22/));
  assert.equal((await refresh(NEXT, "build", saved, builds)).line, `none newer (${NEXT})`);
  assert.match(await file(saved, NEXT, "budget-2020", YEARLY.budget(2020)), /^OK/);
  assert.match((await refresh(NEXT, "build", saved, builds)).line, /^FAIL \(there is a build of 2025-12-22 already/);
  assert.equal((await refresh(NEXT, "check", saved, builds)).line, `OK (built ${NEXT})`, "that one is still good");
  assert.equal((await refresh("2025-12-23", "build", saved, builds)).line, "OK (2025-12-23, 1 table built of 11)");
  assert.ok(existsSync(join(builds, MONDAY)), "the older build stays");
});

test("a closed year that moves stops the build, until a person accepts it; the last build stays the last", async () => {
  const [saved, builds] = after1();
  await week(saved, NEXT);
  // Asked for again after three months, or by hand: 2 of 200 records more is 1%, 3 is over it.
  assert.match(await file(saved, NEXT, "budget-2015", YEARLY.budget(2015, 202)), /^OK/);
  assert.match(await file(saved, NEXT, "spending-2015", YEARLY.spending(2015, 200, { "Check Amount": "1.02" })), /^OK/);
  assert.match(await file(saved, NEXT, "revenue-2015", YEARLY.revenue(2015, 203)), /^OK/);
  const { line } = await refresh(NEXT, "build", saved, builds);
  assert.equal(line, "FAIL (moved more than it may - spending:2015 check_amount; revenue:2015 records and adopted and modified and recognized)");
  assert.deepEqual(readdirSync(builds).filter((f) => /^\d/.test(f)).map((f) => f.replace(/-\d{6}$/, "")).sort(), [MONDAY, `${NEXT}-stopped`]);
  assert.match((await refresh(NEXT, "check", saved, builds)).line, /^LATE \(the build of 2025-12-22 stopped - moved more/);
  assert.match((await refresh(NEXT, "build", saved, builds, "--accept", "spending:2015")).line, /^FAIL \(moved more than it may - revenue:2015/);
  assert.match((await refresh(NEXT, "build", saved, builds, "--accept", "spending:2015", "--accept", "revenue")).line, /^OK/);
  assert.match(readFileSync(join(builds, NEXT, "report.md"), "utf8"), /check_amount \(accepted by a person\)/);
  assert.equal((await refresh(NEXT, "check", saved, builds)).line, `OK (built ${NEXT})`);
});

test("an agency nobody knows stops the build with its name, and leaves nothing half made", async () => {
  const [saved, builds] = after1();
  await week(saved, NEXT, { "spending-2026": YEARLY.spending(2026, 200, { Agency: "Department of Surprises" }) });
  assert.match((await refresh(NEXT, "build", saved, builds)).line, /^FAIL \(spending was not built - agency names not in agency-codes\.json.*Department of Surprises\)$/);
  assert.deepEqual(readdirSync(builds).sort(), [MONDAY, "last-run.json"]);
});

test("a table with no newer download is copied; a damaged one of the last build, or a changed download, stops it", async () => {
  const [saved, builds] = after1();
  // A download of the same day as the build is not newer.
  const day = "2025-12-16";
  assert.match(await file(saved, day, "budget-2026", YEARLY.budget(2026, 210)), /^OK/);
  const was = readJson(builds, MONDAY, "revenue", "current.json");
  const path = join(builds, MONDAY, "revenue", was.file);
  const good = readFileSync(path);
  writeFileSync(path, "broken");
  assert.match((await refresh(day, "build", saved, builds)).line, /of the last build is damaged/);
  writeFileSync(path, good);
  assert.equal((await refresh(day, "build", saved, builds)).line, `OK (${day}, 1 table built of 11)`);
  assert.deepEqual(readJson(builds, day, "revenue", "current.json"), was);
  assert.match(await file(saved, "2025-12-17", "budget-2026", YEARLY.budget(2026, 210)), /^OK/);
  const f = readdirSync(join(saved, "budget-2026", "2025-12-17")).find((x) => x.endsWith(".csv"));
  appendFileSync(join(saved, "budget-2026", "2025-12-17", f), "\n");
  assert.match((await refresh("2025-12-17", "build", saved, builds)).line, /is gone or was changed since it was filed/);
});

test("a year that starts: nothing there yet is filed as 0 records; a year that empties stops the build", async () => {
  const day = "2026-01-05";
  const [saved, builds] = after1();
  for (const r of requestsOn(day).filter((x) => x.weekly)) {
    const empty = /-nycha-2026$/.test(r.id);
    assert.match(empty ? (await refresh(day, "add", saved, r.id, "--rows", "0")).line : await file(saved, day, r.id, rowsOf(r)), /^OK/, r.id);
  }
  assert.match((await refresh(day, "build", saved, builds)).line, /^OK/);
  assert.match((await refresh("2026-01-06", "add", saved, "budget-2026", "--rows", "0")).line, /^OK/);
  assert.equal((await refresh("2026-01-06", "build", saved, builds)).line, "FAIL (moved more than it may - budget:2026 it is gone)");
});

test("a download counts by what it is, not only by its day: one more of the same day is built, and compared", async () => {
  const [saved, builds] = after1();
  const day = "2025-12-16";
  assert.match(await file(saved, day, "budget-2026", rowsOf({ table: "budget", year: 2026 })), /^OK/);
  assert.match((await refresh(day, "build", saved, builds)).line, /^OK/);
  assert.match(await file(saved, day, "budget-2015", YEARLY.budget(2015, 300)), /^OK/);
  assert.match((await refresh("2025-12-17", "build", saved, builds)).line, /^FAIL \(moved more than it may - budget:2015 records/);
});

test("a file that stays in place and is changed for another of the same size stops the build", async () => {
  const [saved, builds] = after1();
  const day = "2025-12-16";
  const path = join(work, "inplace.csv");
  writeFileSync(path, toCsv("budget", YEARLY.budget(2026)));
  assert.match((await refresh(day, "add", saved, "budget-2026", path, "--rows", "200", "--in-place")).line, /^OK/);
  const size = statSync(path).size;
  writeFileSync(path, toCsv("budget", YEARLY.budget(2025)));
  assert.equal(statSync(path).size, size);
  assert.match((await refresh(day, "build", saved, builds)).line, /changed since it was filed/);
});

test("the file of all years stands only for the years in it", async () => {
  const saved = join(work, "partial");
  mkdirSync(saved);
  assert.match(await file(saved, MONDAY, "spending-all", [...YEARLY.spending(2026), ...YEARLY.spending(2024)], { table: "spending" }), /^OK/);
  assert.deepEqual(readJson(saved, "spending-all", MONDAY, "download.json").years, [2024, 2026]);
  const asked = (await refresh(MONDAY, "ask", saved)).out.map((l) => l.split("\t")[0]).filter((x) => /^spending-\d/.test(x));
  assert.ok(asked.includes("spending-2025") && asked.includes("spending-2010") && !asked.includes("spending-2026") && !asked.includes("spending-2024"));
  assert.match((await refresh(MONDAY, "build", saved, join(work, "partial-builds"))).line, /^FAIL \(not downloaded this week - spending-2025 and /);
  assert.ok((await refresh("2026-07-01", "ask", SAVED)).out.some((l) => /^spending-2027\t.*never$/.test(l)), "a year that starts later is not in it");
});

test("a table that is missing from the last build is not a first build, until a person accepts it", async () => {
  const [saved, builds] = after1();
  const day = "2025-12-16";
  renameSync(join(builds, MONDAY, "budget", "current.json"), join(builds, "moved.json"));
  assert.match(await file(saved, day, "budget-2015", YEARLY.budget(2015, 400)), /^OK/);
  assert.match((await refresh(day, "build", saved, builds)).line, /^FAIL \(the last build has no budget/);
  assert.match((await refresh(day, "build", saved, builds, "--accept", "budget")).line, /^OK/);
  assert.match(readFileSync(join(builds, day, "report.md"), "utf8"), /## budget\n[^#]*Not compared/);
});

test("a contract of an agency code nobody knows stops the build", async () => {
  for (const [id, r] of [["contracts", city({ "Prime Contract ID": "CT199920260000009" })], ["contracts-pending", pending({ "Contract ID": "CTR99920270000001" })]]) {
    const [saved, builds] = after1();
    assert.match(await file(saved, "2025-12-16", id, [r]), /^OK/);
    assert.match((await refresh("2025-12-16", "build", saved, builds)).line, /1 records break this rule - every agency code is one these scripts know/);
  }
});

test("a build of one table does not hide that the others wait; Finder's files are no download", async () => {
  const [saved, builds] = after1();
  writeFileSync(join(saved, ".DS_Store"), "x");
  writeFileSync(join(saved, "budget-2026", ".DS_Store"), "x");
  writeFileSync(join(saved, "notes.txt"), "x");
  assert.match(await file(saved, NEXT, "budget-2026", YEARLY.budget(2026, 210)), /^OK/);
  assert.equal((await refresh(NEXT, "build", saved, builds)).line, `OK (${NEXT}, 1 table built of 11)`);
  assert.match((await refresh(NEXT, "ask", saved)).line, /^OK \(16 /);
  for (const r of requestsOn(NEXT).filter((x) => x.weekly && x.id !== "budget-2026")) assert.match(await file(saved, NEXT, r.id, rowsOf(r)), /^OK/);
  assert.match((await refresh("2025-12-23", "check", saved, builds)).line, /^LATE \(downloaded and not built - spending-2026 and .*contracts/);
});

test("records that leave the answers stop the build, though all are still there", async () => {
  const [saved, builds] = after1();
  const day = "2025-12-16";
  assert.match(await file(saved, day, "spending-2015", YEARLY.spending(2015, 200, { "Sub Vendor": "Yes" })), /^OK/);
  assert.match((await refresh(day, "build", saved, builds)).line, /^FAIL \(moved more than it may - spending:2015 records in the answers and check_amount and check_amount of sub vendors\)$/);
});

test("a year that begins in the middle of a week is asked for at once, and is late after a week", async () => {
  const [saved, builds] = after1();
  await week(saved, "2025-12-29");
  assert.match((await refresh("2025-12-29", "build", saved, builds)).line, /^OK/);
  assert.equal((await refresh("2026-01-01", "ask", saved)).out.length, 3);
  assert.equal((await refresh("2026-01-01", "check", saved, builds)).line, "OK (built 2025-12-29)");
  assert.match((await refresh("2026-01-01", "build", saved, builds)).line, /^none newer/);
  for (const r of requestsOn("2026-01-05").filter((x) => x.weekly && !/-nycha-2026$/.test(x.id))) assert.match(await file(saved, "2026-01-05", r.id, rowsOf(r)), /^OK/);
  assert.match((await refresh("2026-01-08", "check", saved, builds)).line, /^LATE \(downloaded and not built/);
  assert.match((await refresh("2026-01-09", "check", saved, builds)).line, /^LATE \(not downloaded this week - spending-nycha-2026 and budget-nycha-2026 and revenue-nycha-2026\)$/);
});

test("NYCEDC's kinds of contract are compared each by itself", async () => {
  const [saved, builds] = after1();
  const was = edc()["Document Code"];
  assert.match(await file(saved, "2025-12-16", "contracts-nycedc", [edc({ "Document Code": was === "CTA1" ? "MMA1" : "CTA1" })]), /^OK/);
  assert.match((await refresh("2025-12-16", "build", saved, builds)).line, new RegExp(`contracts-nycedc:${was} it is gone`));
});

test("the .parquet of all years is held to the same columns, and may have the one BetaNYC added", async () => {
  const saved = join(work, "parquet");
  mkdirSync(saved);
  const csv = join(work, "p.csv");
  writeFileSync(csv, spendingCsv(YEARLY.spending(2026, 3)));
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  for (const [column, want] of [["surprise", /New - surprise\)$/], ["betanyc_source_file", /^OK/]]) {
    const path = join(work, `${column}.parquet`);
    await c.run(`copy (select *, 'x' as ${column} from read_csv('${csv}', header=true, all_varchar=true)) to '${path}' (format parquet)`);
    assert.match((await refresh(MONDAY, "add", saved, "spending-all", path, "--rows", "3")).line, want);
  }
  c.closeSync();
});

test("a download that is changed while its table is built stops the build", async () => {
  const [saved, builds] = after1();
  const day = "2025-12-16";
  const path = join(work, "during.csv");
  writeFileSync(path, toCsv("budget", YEARLY.budget(2026)));
  assert.match((await refresh(day, "add", saved, "budget-2026", path, "--rows", "200", "--in-place")).line, /^OK/);
  const going = refresh(day, "build", saved, builds);
  // The builder's own folder is there: the files were checked, and are being read.
  while (!existsSync(join(builds, ".building", "budget"))) await new Promise((ok) => setTimeout(ok, 5));
  utimesSync(path, new Date(), new Date(Date.now() - 60_000));
  assert.match((await going).line, /^FAIL \(.*during\.csv was changed while budget was built from it\)$/);
});

test("the sums are the server's: lines that do not add up, checks on more than one line, versions of a pending contract", async () => {
  const dir = join(work, "sums");
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  mkdirSync(dir);
  const of = async (table, sql) => {
    const path = join(dir, `${n++}.parquet`);
    await c.run(`copy (${sql}) to '${path}' (format parquet)`);
    return Object.fromEntries(await totals(async (q) => (await c.runAndReadAll(q)).getRowObjectsJson(), table, path));
  };
  const lines = await of("contracts-nycha", `select * from (values ('line', 10.00, 10.00, 10.00, false, false, true), ('line', 20.00, 20.00, 20.00, false, true, true), ('release', 60.00, 60.00, 60.00, false, false, false)) t(kind, current_amount, original_amount, invoiced_amount, is_repeat, amount_adds_up, invoiced_adds_up)`);
  assert.deepEqual([lines.line.sums.current_amount, lines.line.sums.invoiced_amount, lines.release.sums.current_amount], ["20.00", "30.00", "60.00"]);
  const checks = await of("spending-nycha", `select * from (values (2015, 50.00, 100.00, false), (2015, 50.00, 100.00, false), (2015, 7.00, 7.00, true)) t(fiscal_year, amount_spent, check_amount, is_void)`);
  assert.deepEqual(checks["2015"], { rows: 3, sums: { [COUNTED]: "2", amount_spent: "100.00" } });
  const versions = await of("contracts-pending", `select 'A' contract_id, v as version, date '2026-01-01' received_date, m::decimal(18,2) current_amount, m::decimal(18,2) original_amount from (values (1, 10), (2, 90)) t(v, m)`);
  assert.deepEqual([versions.all.rows, versions.all.sums[COUNTED], versions.all.sums.current_amount], [2, "1", "90.00"]);
  c.closeSync();
});

test("a typing mistake is not a stopped build, and a year is one download", async () => {
  const [saved, builds] = after1();
  for (const a of ["bogus:2024", "budget:20x5", "budget:2015:1", "contracts:contrct"]) assert.match((await refresh("2025-12-16", "build", saved, builds, "--accept", a)).line, /^FAIL \(--accept .* is not a table with/);
  assert.equal((await refresh(MONDAY, "check", saved, builds)).line, `OK (built ${MONDAY})`);
  assert.match(await file(saved, "2025-12-16", "budget-2026", YEARLY.budget(2026), { args: ["--downloads", "2"] }), /^FAIL \(--downloads is for/);
});

test("a missed week and a killed build are said", async () => {
  const [saved, builds] = after1();
  assert.match((await refresh("2025-12-22", "check", saved, builds)).line, /^OK/, "a day of grace");
  assert.match((await refresh("2025-12-23", "check", saved, builds)).line, /^LATE \(not downloaded this week - spending-2026 and /);
  await week(saved, "2025-12-23");
  assert.match((await refresh("2025-12-24", "check", saved, builds)).line, /^LATE \(downloaded and not built - spending-2026 and /);
  mkdirSync(join(builds, ".building"));
  const old = new Date(Date.now() - 4 * 3_600_000);
  utimesSync(join(builds, ".building"), old, old);
  assert.match((await refresh("2025-12-24", "check", saved, builds)).line, /^LATE \(a build was killed/);
  assert.match((await refresh("2025-12-24", "build", saved, builds)).line, /another build is running or was killed: look at|another build is running or was killed - look at/);
  assert.ok(existsSync(join(builds, ".building")), "not taken away");
  utimesSync(join(builds, ".building"), new Date(), new Date());
  assert.match((await refresh("2025-12-24", "check", saved, builds)).line, /^LATE \(the build of 2025-12-24 stopped - another/, "at once, too");
});

test("the yearly payroll is filed by a person, built once, and carried on by every later week; a week without it is as before", async () => {
  const [saved, builds] = after1();
  const [A, B, C] = ["2025-12-22", "2025-12-29", "2026-01-05"];
  const rows = many(200, (i) => pay({ last_name: `MADEUP${i}`, fiscal_year: i % 2 ? "2024" : "2025" }));
  assert.ok(!(await refresh(MONDAY, "ask", saved, "--all")).out.some((l) => /payroll/.test(l)), "nobody is told to ask Checkbook NYC for it");
  assert.match(await file(saved, "2025-12-16", "payroll-annual", rows, { count: 201 }), /^FAIL/);
  assert.match(await file(saved, "2025-12-16", "payroll-annual", rows), /^OK \(payroll-annual of 2025-12-16/);
  await week(saved, A);
  assert.equal((await refresh(A, "build", saved, builds)).line, `OK (${A}, 12 tables built of 12)`);
  const first = readJson(builds, A, "payroll-annual", "current.json");
  assert.deepEqual([first.rows, first.data_date], [200, "2025-12-16"]);
  // A week with nothing new of it: the file goes on as it is.
  await week(saved, B);
  assert.match((await refresh(B, "build", saved, builds)).line, /^OK \(2025-12-29, \d+ tables built of 12\)$/);
  assert.deepEqual(readJson(builds, B, "payroll-annual", "current.json"), first);
  assert.match(readFileSync(join(builds, B, "report.md"), "utf8"), /## payroll-annual\n\n200 records, downloaded 2025-12-16\. No newer download: as it was\./);
  assert.match((await refresh(B, "build", saved, builds)).line, /^none newer/);
  assert.match((await refresh(B, "check", saved, builds)).line, /^OK/);
  // Also when the download is not kept, or the file was put into the build by hand.
  renameSync(join(saved, "payroll-annual"), join(work, `gone${n++}`));
  await week(saved, C);
  assert.match((await refresh(C, "build", saved, builds)).line, /of 12\)$/);
  assert.deepEqual(readJson(builds, C, "payroll-annual", "current.json"), first);
  // A new one with a closed year cut in half stops, as for every table.
  assert.match(await file(saved, "2026-01-06", "payroll-annual", [...rows.filter((r) => r.fiscal_year === "2025"), ...rows.filter((r) => r.fiscal_year === "2024").slice(50)]), /^OK/);
  assert.match((await refresh("2026-01-06", "build", saved, builds)).line, /^FAIL \(moved more than it may - payroll-annual - ?2024|^FAIL \(moved more than it may - payroll-annual:2024/);
  assert.match((await refresh("2026-01-06", "build", saved, builds, "--accept", "payroll-annual:2024")).line, /^OK \(2026-01-06, 1 table built of 12\)$/);
});

test("compare: what counts for a year, for contracts and for pending ones", () => {
  const g = (rows, sum) => ({ rows, sums: Object.fromEntries(["current_amount", "original_amount", "spent_to_date", "check_amount", "check_amount of sub vendors", "records in the answers"].map((k) => [k, String(k.startsWith("rec") ? rows : sum)])) });
  const stops = (table, a, b) => compare(table, new Map(a), new Map(b), "2026-12-28").map((l) => [l.group, l.stops]);
  assert.deepEqual(stops("spending", [["2027", g(100, 5)], ["2024", g(1000, 5)]], [["2027", g(500, 90)], ["2024", g(1010, 5)]]), [["2024", []], ["2027", []]]);
  assert.deepEqual(stops("spending", [["2026", g(1000, 5)]], [["2026", g(980, 5)]]), [["2026", ["records", "records in the answers"]]], "last year lost records");
  assert.deepEqual(stops("spending", [["2015", g(1000, 100)]], [["2015", g(1000, 102)]]), [["2015", ["check_amount", "check_amount of sub vendors"]]], "of the money as it is added up, not of payments and reversals");
  assert.deepEqual(stops("spending", [["2015", g(1000, 0)]], [["2015", g(1000, 1)]]), [["2015", ["check_amount", "check_amount of sub vendors"]]]);
  assert.deepEqual(stops("spending", [], [["2015", g(1, 1)]]), [["2015", ["a closed year that was not there"]]]);
  assert.deepEqual(stops("contracts", [["contract", g(1000, 100)]], [["contract", g(1200, 150)]]), [["contract", []]], "contracts grow");
  assert.deepEqual(stops("contracts", [["contract", g(1000, 100)]], [["contract", g(1000, 90)]]), [["contract", ["current_amount", "original_amount", "spent_to_date"]]]);
  assert.deepEqual(stops("contracts-pending", [["all", g(500, 100)]], [["all", g(100, 10)]]), [["all", []]], "pending contracts change every day");
});

test("as a program: the result is the last line, and FAIL and LATE exit with 1; nothing in it can reach the network", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  for (const [args, status, line] of [
    [["ask", join(work, "nothing")], 0, /^checkbook refresh: OK \(\d+ to ask for\)$/],
    [["check", join(work, "nothing"), join(work, "nothing")], 1, /^checkbook refresh: LATE \(/],
    [[], 1, /^checkbook refresh: FAIL \(use it as/],
    [["ask", "x", "--bogus"], 1, /^checkbook refresh: FAIL \(/],
  ]) {
    const r = run(...args);
    assert.equal(r.status, status, r.stderr);
    assert.match(r.stdout.trimEnd().split("\n").at(-1), line);
  }
  for (const f of ["refresh.mjs", "requests.mjs"]) assert.doesNotMatch(readFileSync(join(SCRIPT, "..", f), "utf8"), /\bfetch\(|node:https?|node:net|curl|httpfs/, f);
});
