// Build BetaNYC's local copy of Checkbook NYC spending from a downloaded file, check it, then
// put it in place (#32). Reads the download, never changes it. No network.
//
//   node scripts/local-data/build-spending.mjs --input spending.parquet --out DATA_DIR --data-date 2026-12-26
//     [--expect-rows N] [--memory 4GB] [--threads 4]
//
// --input is Checkbook NYC's spending download (its 22 columns, all text), as Parquet or CSV
// (a glob works). --data-date is the day it was downloaded. It writes
//   DATA_DIR/spending/spending-<data date>-<first 8 of sha256>.parquet
//   DATA_DIR/spending/current.json   {format, table, file, rows, data_date, sha256}
// The data file is written under a temporary name and checked (rows and dollars against the
// input) before it is renamed; current.json is replaced last, by a rename. If any step fails, the
// file in use stays in use. Older files are kept: delete them by hand.
import { DuckDBInstance } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: o } = parseArgs({
  options: {
    input: { type: "string" }, out: { type: "string" }, "data-date": { type: "string" },
    "expect-rows": { type: "string" }, memory: { type: "string", default: "4GB" }, threads: { type: "string", default: "4" },
  },
});
function fail(msg) {
  throw new Error(msg);
}
if (!o.input || !o.out || !o["data-date"]) fail("--input, --out and --data-date are needed");
const date = o["data-date"];
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) fail("--data-date must be a real date, YYYY-MM-DD");

const q = (s) => `'${s.replaceAll("'", "''")}'`;
const CODES = JSON.parse(readFileSync(new URL("./agency-codes.json", import.meta.url), "utf8"));
// Checkbook NYC's M/WBE codes. Only the two whose counts were checked against the live API
// (FY2025, 2026-12-26: 32,226 and 42,139 records) are here; the others go to the live API.
const MWBE = { "Black American": "2", "Hispanic American": "3" };
const cases = (column, pairs) => `case ${column} ${pairs.map(([name, code]) => `when ${q(name)} then ${q(code)}`).join(" ")} end`;
const agencyPairs = Object.entries(CODES.codes).flatMap(([code, names]) => names.map((n) => [n, code]));

const dir = join(o.out, "spending");
mkdirSync(dir, { recursive: true });
const work = mkdtempSync(join(dir, ".build-")); // same disk as the final file, so a rename is enough
try {
  const db = await DuckDBInstance.create(":memory:", { memory_limit: o.memory, threads: o.threads, temp_directory: join(work, "spill") });
  const c = await db.connect();
  const all = async (sql) => (await c.runAndReadAll(sql)).getRowObjectsJson();
  const from = /\.parquet$/i.test(o.input) ? `read_parquet(${q(o.input)})` : `read_csv(${q(o.input)}, header=true, all_varchar=true)`;

  const known = new Set([...agencyPairs.map(([n]) => n), ...Object.keys(CODES.unresolved)]);
  const names = (await all(`select distinct "Agency" a from ${from}`)).map((r) => r.a);
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length) fail(`agency names not in agency-codes.json; add each to a code or to "unresolved": ${unknown.join("; ")}`);

  const tmp = join(work, "spending.parquet");
  // Casts are strict: a value that is not a number or a date stops the build.
  await c.run(`copy (select
      "Agency" agency, ${cases('"Agency"', agencyPairs)} agency_code, "Payee Name" payee_name,
      "Contract ID" contract_id, "Contract Purpose" contract_purpose, "Check Amount"::decimal(18,2) check_amount,
      "Issue Date"::date issue_date, "Expense Category" expense_category, "Expense Category Code" expense_category_code,
      "Spending Category" spending_category, "Document ID" document_id, "M/WBE Category" mwbe_category,
      ${cases('"M/WBE Category"', Object.entries(MWBE))} mwbe_category_code, "Fiscal year"::smallint fiscal_year,
      "Budget Code" budget_code, "Department" department, "Industry" industry,
      "Associated Prime Vendor" associated_prime_vendor, coalesce("Sub Vendor", '') = 'Yes' is_sub_vendor
    from ${from} order by fiscal_year, agency, payee_name, issue_date)
    to ${q(tmp)} (format parquet, compression zstd, row_group_size 122880)`);

  const [a] = await all(`select count(*) n, sum("Check Amount"::decimal(18,2)) s, count(*) filter ("Sub Vendor" = 'Yes') v from ${from}`);
  const [b] = await all(`select count(*) n, sum(check_amount) s, count(*) filter (is_sub_vendor) v from read_parquet(${q(tmp)})`);
  if (a.n !== b.n || a.s !== b.s || a.v !== b.v) fail(`the copy does not match the input: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
  if (o["expect-rows"] && b.n !== o["expect-rows"]) fail(`${b.n} rows; expected ${o["expect-rows"]}`);
  if (b.n === "0") fail("the input has no rows");
  c.closeSync();
  db.closeSync();

  const hash = createHash("sha256");
  for await (const chunk of createReadStream(tmp)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const file = `spending-${date}-${sha256.slice(0, 8)}.parquet`;
  if (!existsSync(join(dir, file))) renameSync(tmp, join(dir, file));
  const current = { format: "betanyc-local-table/1", table: "spending", file, rows: Number(b.n), data_date: date, sha256 };
  writeFileSync(join(work, "current.json"), `${JSON.stringify(current, null, 2)}\n`);
  renameSync(join(work, "current.json"), join(dir, "current.json"));
  console.log(JSON.stringify({ ...current, megabytes: Math.round(statSync(join(dir, file)).size / 1e6), dollars_with_sub_vendor_rows: b.s, sub_vendor_rows: Number(b.v) }, null, 2));
} finally {
  rmSync(work, { recursive: true, force: true }); // only this run's own folder
}
