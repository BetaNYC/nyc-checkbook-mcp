// Build BetaNYC's local copy of one Checkbook NYC table from its data feed download (or of the City's yearly payroll, from NYC Open Data), check it, then
// put it in place (#77). Reads the download, never changes it. No network. Spending has its own
// script, build-spending.mjs.
//
//   node scripts/local-data/build-table.mjs --table contracts --input 'download/*.csv' --out DATA_DIR --data-date 2026-12-26 --expect-rows 5943769
//     [--downloads 1] [--memory 4GB] [--threads 4]
//
// --table is a name in tables.mjs. --input is the CSV Checkbook NYC sent, every column, unzipped
// (a glob works). --expect-rows is the count the site gave for that download. --data-date is the day it was downloaded. It writes
//   DATA_DIR/<table>/<table>-<data date>-<first 8 of sha256>.parquet
//   DATA_DIR/<table>/current.json   {format, table, edition (when the table has one), file, rows, data_date, data_date_to (when the downloads were made on more than one day), sha256, downloads}
// First it checks every amount, date, number and category as Checkbook NYC wrote it: one it cannot
// read exactly stops the build. The new file is written under a temporary name, then its rows and
// the sum of every money column, in all and by kind of row (or by year), must equal the download's. current.json is replaced last. If any
// step fails, the file in use stays in use. Older files are kept: delete them by hand.
import { DuckDBInstance } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PATTERNS, q, TABLES } from "./tables.mjs";

const { values: o } = parseArgs({
  options: {
    table: { type: "string" }, input: { type: "string", multiple: true }, out: { type: "string" }, "data-date": { type: "string" }, "data-date-to": { type: "string" },
    downloads: { type: "string", default: "1" }, "expect-rows": { type: "string" }, memory: { type: "string", default: "4GB" }, threads: { type: "string", default: "4" },
  },
});
function fail(msg) {
  throw new Error(msg);
}
const def = Object.hasOwn(TABLES, o.table ?? "") ? TABLES[o.table] : fail(`--table must be one of: ${Object.keys(TABLES).join(", ")}`);
if (!o.input || !o.out || !o["data-date"] || !o["expect-rows"]) fail("--input, --out, --data-date and --expect-rows are needed");
if (!/^[1-9]\d?$/.test(o.downloads)) fail("--downloads must be a number, 1 or more");
if (!/^[1-9]\d*$/.test(o["expect-rows"])) fail("--expect-rows must be a number, 1 or more: an empty download is not a table");
const date = o["data-date"];
// The last day, when the downloads were made on more than one.
const dateTo = o["data-date-to"];
for (const [name, day] of [["--data-date", date], ...(dateTo === undefined ? [] : [["--data-date-to", dateTo]])]) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toJSON()?.slice(0, 10) !== day) fail(`${name} must be a real date, YYYY-MM-DD`);
  if (Date.parse(day) > Date.now() + 86_400_000) fail(`${name} is in the future`);
}
if (dateTo !== undefined && dateTo <= date) fail("--data-date-to must be after --data-date");

const dir = join(o.out, o.table);
mkdirSync(dir, { recursive: true });
const work = mkdtempSync(join(dir, ".build-")); // same disk as the final file, so a rename is enough
try {
  const db = await DuckDBInstance.create(":memory:", { memory_limit: o.memory, threads: o.threads, temp_directory: join(work, "spill") });
  const c = await db.connect();
  const all = async (sql) => (await c.runAndReadAll(sql)).getRowObjectsJson();
  const from = `read_csv([${o.input.map(q).join(", ")}], header=true, all_varchar=true)`;

  // Every file: DuckDB reads the first one's header and then goes by position.
  const files = (await all(o.input.map((g) => `select file from glob(${q(g)})`).join(" union ") + " order by 1")).map((r) => r.file);
  if (!files.length) fail("no input files");
  // By the file itself, not by how its path is written.
  const named = (await all(o.input.map((g) => `select file from glob(${q(g)})`).join(" union all "))).map((r) => { const s = statSync(realpathSync(r.file)); return `${s.dev}:${s.ino}`; });
  if (new Set(named).size !== named.length) fail("a file is named by more than one --input");
  let header;
  for (const file of files) {
    const have = (await all(`select column_name from (describe select * from read_csv(${q(file)}, header=true, all_varchar=true))`)).map((r) => r.column_name);
    const missing = def.columns.filter((k) => !have.includes(k));
    const extra = have.filter((k) => !def.columns.includes(k));
    if (missing.length || extra.length) fail(`the columns of ${file} are not the ones this script knows. Missing: ${missing.join(", ") || "none"}. New: ${extra.join(", ") || "none"}`);
    header ??= have.join("\n");
    if (have.join("\n") !== header) fail(`the columns of ${file} are in another order than the first file's`);
  }

  // The values as text, before any cast: a cast rounds 10.005 and turns 2024.9 into 2025.
  const rules = Object.entries(def.checks).map(([column, rule]) => {
    const text = `"${column}"::varchar`;
    const ok = Array.isArray(rule) ? `coalesce(${text}, '') in (${rule.map(q).join(", ")})` : `regexp_full_match(coalesce(${text}, ''), ${q(PATTERNS[rule])})`;
    return { column, ok, text };
  });
  const [odd] = await all(`select ${rules.map((r, i) => `count(*) filter (not ${r.ok}) n${i}, any_value(coalesce(${r.text}, '')) filter (not ${r.ok}) x${i}`).join(", ")} from ${from}`);
  const wrong = rules.flatMap((r, i) => (odd[`n${i}`] === "0" ? [] : [`${r.column}: ${odd[`n${i}`]} records, for example ${JSON.stringify(odd[`x${i}`])}`]));
  if (wrong.length) fail(`values this script does not know how to read: ${wrong.join("; ")}`);

  if (def.yearly) {
    const [{ n }] = await all(`select count(distinct "${def.yearly}") n from ${from}`);
    const [{ span }] = await all(`select (max("${def.yearly}"::integer) - min("${def.yearly}"::integer) + 1)::varchar span from ${from}`);
    if (span !== n) fail(`a year is missing in "${def.yearly}" between the first and the last: an answer for it would read as $0`);
    if (n !== o.downloads) fail(`the files have ${n} different years in "${def.yearly}", and --downloads says ${o.downloads}: this table is one download per year`);
  }
  for (const [what, sql] of Object.entries(def.input ?? {})) {
    const [{ n }] = await all(`select count(*) n from ${from} where ${sql.replaceAll("DOWNLOAD", () => from)}`);
    if (n !== "0") fail(`${n} records break this rule: ${what}`);
  }
  for (const { where, by } of def.unique ?? []) {
    const keys = by.map((k) => `"${k}"`).join(", ");
    const [bad] = await all(`select count(*) n, any_value(id) x from (select concat_ws(' ', ${keys}) id from ${from} where ${where} group by ${keys} having count(*) > 1)`);
    if (bad.n !== "0") fail(`${bad.n} records are in the download more than once, for example ${bad.x}`);
  }
  for (const { where, by, mayDiffer } of def.repeats ?? []) {
    const same = def.columns.filter((k) => !by.includes(k) && !mayDiffer.includes(k)).map((k) => `coalesce("${k}", '')`).join(", ");
    const [bad] = await all(`select count(*) n, any_value(id) x from (select concat_ws(' ', ${by.map((k) => `"${k}"`).join(", ")}) id from ${from} where ${where} group by ${by.map((k) => `"${k}"`).join(", ")} having count(*) > 1 and count(distinct (${same})) > 1)`);
    if (bad.n !== "0") fail(`${bad.n} repeated records do not say the same, for example ${bad.x}`);
  }

  const tmp = join(work, "table.parquet");
  // Records that tie are sorted by every other column too, so the same download always makes the same file.
  const order = [def.order, ...Object.keys(def.select).filter((k) => !def.order.split(", ").includes(k))].join(", ");
  await c.run(`copy (select ${Object.entries(def.select).map(([name, sql]) => `${sql} as ${name}`).join(",\n      ")}
    from ${from} ${(def.join ?? "").replaceAll("DOWNLOAD", () => from)} order by ${order})
    to ${q(tmp)} (format parquet, compression zstd, row_group_size 122880)`);

  // Every money column, by kind of row: once from the download as text, once from the new file.
  const kind = def.select.kind ?? (def.totalsBy ? `"${def.totalsBy}"` : "'all'");
  const sums = def.money.map((m, i) => ({ i, input: def.select[m], output: m }));
  const totals = (source, k, side) =>
    all(`select ${k} k, count(*) n${sums.map((s) => `, coalesce(sum(${s[side]}), 0)::decimal(38,2)::varchar s${s.i}`).join("")} from ${source} group by 1 order by 1`);
  const a = await totals(from, kind, "input");
  const b = await totals(`read_parquet(${q(tmp)})`, def.select.kind ? "kind" : def.totalsBy ? `${def.totalsBy}::varchar` : "'all'", "output");
  if (JSON.stringify(a) !== JSON.stringify(b)) fail(`the copy does not match the download: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
  const rows = b.reduce((n, r) => n + Number(r.n), 0);
  if (rows !== Number(o["expect-rows"])) fail(`${rows} rows; expected ${o["expect-rows"]}`);
  for (const [what, sql] of Object.entries(def.rules ?? {})) {
    const [{ n }] = await all(`select count(*) n from read_parquet(${q(tmp)}) where ${sql.replaceAll("FILE", q(tmp))}`);
    if (n !== "0") fail(`${n} records break this rule: ${what}`);
  }
  c.closeSync();
  db.closeSync();

  const hashOf = async (path) => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
  };
  const sha256 = await hashOf(tmp);
  const file = `${o.table}-${date}-${sha256.slice(0, 8)}.parquet`;
  // Same input, same file: keep the one that is there, unless it was damaged since.
  if (!existsSync(join(dir, file)) || (await hashOf(join(dir, file))) !== sha256) renameSync(tmp, join(dir, file));
  const current = { format: "betanyc-local-table/1", table: o.table, ...(def.edition && { edition: def.edition }), file, rows, data_date: date, ...(dateTo && { data_date_to: dateTo }), sha256, downloads: Number(o.downloads) };
  writeFileSync(join(work, "current.json"), `${JSON.stringify(current, null, 2)}\n`);
  renameSync(join(work, "current.json"), join(dir, "current.json"));
  console.log(JSON.stringify({ ...current, megabytes: Math.round(statSync(join(dir, file)).size / 1e6), totals: b.map((r) => ({ kind: r.k, rows: Number(r.n), ...Object.fromEntries(sums.map((s) => [s.output, r[`s${s.i}`]])) })) }, null, 2));
} finally {
  rmSync(work, { recursive: true, force: true }); // only this run's own folder
}
