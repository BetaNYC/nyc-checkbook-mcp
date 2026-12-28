// Build BetaNYC's local copy of Checkbook NYC spending from a downloaded file, check it, then
// put it in place (#32). Reads the download, never changes it. No network.
//
//   node scripts/local-data/build-spending.mjs --input spending.parquet --out DATA_DIR --data-date 2026-12-26 --downloads 1
//     [--data-date-to 2027-01-02] [--expect-rows N] [--memory 4GB] [--threads 4]
//
// --input is Checkbook NYC's spending download (its 22 columns, all text), as Parquet or CSV
// (a glob works). --data-date is the day it was downloaded, and --data-date-to the last day when that was more than one. --downloads is how many
// downloads were joined to make the input: 1 for a plain download. Each answer says it. It writes
//   DATA_DIR/spending/spending-<data date>-<first 8 of sha256>.parquet
//   DATA_DIR/spending/current.json   {format, table, file, rows, data_date, data_date_to (when there is one), sha256, downloads}
// First it checks every value as Checkbook NYC wrote it. A blank or odd amount, date, year,
// category or sub-vendor mark stops the build; nothing is rounded or guessed.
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
    input: { type: "string" }, out: { type: "string" }, "data-date": { type: "string" }, "data-date-to": { type: "string" }, downloads: { type: "string" },
    "expect-rows": { type: "string" }, memory: { type: "string", default: "4GB" }, threads: { type: "string", default: "4" },
  },
});
function fail(msg) {
  throw new Error(msg);
}
if (!o.input || !o.out || !o["data-date"] || !o.downloads) fail("--input, --out, --data-date and --downloads are needed");
if (!/^[1-9]\d?$/.test(o.downloads)) fail("--downloads must be a number, 1 or more");
const date = o["data-date"];
// The last day, when the downloads were made on more than one.
const dateTo = o["data-date-to"];
for (const [name, day] of [["--data-date", date], ...(dateTo === undefined ? [] : [["--data-date-to", dateTo]])]) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toJSON()?.slice(0, 10) !== day) fail(`${name} must be a real date, YYYY-MM-DD`);
  if (Date.parse(day) > Date.now() + 86_400_000) fail(`${name} is in the future`);
}
if (dateTo !== undefined && dateTo <= date) fail("--data-date-to must be after --data-date");

const q = (s) => `'${s.replaceAll("'", "''")}'`;
const CODES = JSON.parse(readFileSync(new URL("./agency-codes.json", import.meta.url), "utf8"));
// Checkbook NYC's M/WBE codes. Only the two whose counts were checked against the live API
// (FY2025, 2026-12-26: 32,226 and 42,139 records) are here; the others go to the live API.
const MWBE = { "Black American": "2", "Hispanic American": "3" };
// Every M/WBE and spending category name Checkbook NYC uses. A new or respelled one stops the build:
// it would be missing from the answers for its code.
const MWBE_NAMES = ["Asian American", "Black American", "Emerging (Non-Minority)", "Hispanic American", "Individuals and Others", "Native American", "Non-M/WBE", "Women (Non-Minority)"];
const SPENDING_NAMES = ["Capital Contracts", "Contracts", "Others", "Payroll", "Trust & Agency"];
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

  // The values as text, before any cast: a cast rounds 10.005 and turns 2024.9 into 2025.
  const like = (column, re) => `coalesce(regexp_full_match("${column}"::varchar, ${q(re)}), false)`;
  const oneOf = (column, list) => `coalesce("${column}" in (${list.map(q).join(", ")}), false)`;
  const rules = {
    "Check Amount": like("Check Amount", "-?[0-9]+([.][0-9]{1,2})?"),
    "Issue Date": like("Issue Date", "[0-9]{4}-[0-9]{2}-[0-9]{2}"),
    "Fiscal year": like("Fiscal year", "[0-9]{4}"),
    "Sub Vendor": oneOf("Sub Vendor", ["Yes", "No"]),
    "Spending Category": oneOf("Spending Category", SPENDING_NAMES),
    "M/WBE Category": oneOf("M/WBE Category", MWBE_NAMES),
  };
  const columns = Object.keys(rules);
  const [odd] = await all(`select ${columns.map((k, i) => `count(*) filter (not ${rules[k]}) n${i}, any_value("${k}"::varchar) filter (not ${rules[k]}) x${i}`).join(", ")} from ${from}`);
  const wrong = columns.flatMap((k, i) => (odd[`n${i}`] === "0" ? [] : [`${k}: ${odd[`n${i}`]} records, for example ${JSON.stringify(odd[`x${i}`])}`]));
  if (wrong.length) fail(`values this script does not know how to read: ${wrong.join("; ")}`);

  const tmp = join(work, "spending.parquet");
  await c.run(`copy (select
      "Agency" agency, ${cases('"Agency"', agencyPairs)} agency_code, "Payee Name" payee_name,
      "Contract ID" contract_id, "Contract Purpose" contract_purpose, "Check Amount"::decimal(18,2) check_amount,
      "Issue Date"::date issue_date, "Expense Category" expense_category, "Expense Category Code" expense_category_code,
      "Spending Category" spending_category, "Document ID" document_id, "M/WBE Category" mwbe_category,
      ${cases('"M/WBE Category"', Object.entries(MWBE))} mwbe_category_code, "Fiscal year"::smallint fiscal_year,
      "Budget Code" budget_code, "Department" department, "Industry" industry,
      "Associated Prime Vendor" associated_prime_vendor, "Sub Vendor" = 'Yes' is_sub_vendor,
      "Capital Project" capital_project, trim("Woman Owned Business") woman_owned_business, trim("Emerging Business") emerging_business,
      "MOCS Registered" mocs_registered, "Sub Contract Reference ID" sub_contract_reference_id
    from ${from} order by fiscal_year, agency, payee_name, issue_date)
    to ${q(tmp)} (format parquet, compression zstd, row_group_size 122880)`);

  const [a] = await all(`select count(*) n, sum("Check Amount"::decimal(18,2)) s, count(*) filter ("Sub Vendor" = 'Yes') v from ${from}`);
  const [b] = await all(`select count(*) n, sum(check_amount) s, count(*) filter (is_sub_vendor) v from read_parquet(${q(tmp)})`);
  if (a.n !== b.n || a.s !== b.s || a.v !== b.v) fail(`the copy does not match the input: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
  if (o["expect-rows"] && b.n !== o["expect-rows"]) fail(`${b.n} rows; expected ${o["expect-rows"]}`);
  if (b.n === "0") fail("the input has no rows");
  c.closeSync();
  db.closeSync();

  const hashOf = async (path) => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
  };
  const sha256 = await hashOf(tmp);
  const file = `spending-${date}-${sha256.slice(0, 8)}.parquet`;
  // Same input, same file: keep the one that is there, unless it was damaged since.
  if (!existsSync(join(dir, file)) || (await hashOf(join(dir, file))) !== sha256) renameSync(tmp, join(dir, file));
  const current = { format: "betanyc-local-table/1", table: "spending", file, rows: Number(b.n), data_date: date, ...(dateTo && { data_date_to: dateTo }), sha256, downloads: Number(o.downloads) };
  writeFileSync(join(work, "current.json"), `${JSON.stringify(current, null, 2)}\n`);
  renameSync(join(work, "current.json"), join(dir, "current.json"));
  console.log(JSON.stringify({ ...current, megabytes: Math.round(statSync(join(dir, file)).size / 1e6), dollars_with_sub_vendor_rows: b.s, sub_vendor_rows: Number(b.v) }, null, 2));
} finally {
  rmSync(work, { recursive: true, force: true }); // only this run's own folder
}
