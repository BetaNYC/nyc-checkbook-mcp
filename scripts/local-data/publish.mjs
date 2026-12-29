// Publish BetaNYC's data files for Checkbook NYC as a GitHub release (#91). A person runs it. Without
// --publish it only checks and shows what it would do: nothing is sent.
//
//   node scripts/local-data/publish.mjs BUILT_DIR [--out DIR] [--release data-2026-12-27] [--code-version 1.10.0]
//     [--previous manifest.json | --previous none] [--publish]
//
// BUILT_DIR is what the build scripts made: every table this version reads, each with its current.json.
// Each file is read in full: its SHA-256, its rows and its columns must be right. It needs
// npm install and npm run build first, and for --publish the GitHub CLI (gh), signed in.
//
// --release is data- and the last day of download unless given. --code-version is the oldest version that reads
// these files: READS_FROM in release.mjs unless given. --previous is the last release's manifest: from GitHub unless
// given; `none` when there is none, and every file is uploaded. A file that did not change stays in the
// release that has it, and the new manifest says which: GitHub is asked whether it is still there (not in a dry
// run with a --previous FILE), and one that is gone is uploaded again. --out is where manifest.json and notes.md go: a
// new temporary folder unless given. With --out BUILT_DIR, pull.mjs --from BUILT_DIR reads the manifest.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { DuckDBInstance } from "@duckdb/node-api";
import { assetsOf, compareTags, hasAsset, isTag, MANIFEST_FORMAT, manifestText, newestTag, OPTIONAL, readCurrent, readManifest, READS_FROM, REPO, serverTables, sha256Of, size, wrongColumns } from "./release.mjs";

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, release: { type: "string" }, "code-version": { type: "string" }, previous: { type: "string" }, publish: { type: "boolean", default: false } },
});
function fail(msg) {
  throw new Error(msg);
}
if (positionals.length !== 1) fail("use it as publish.mjs BUILT_DIR [--out DIR] [--release TAG] [--code-version X.Y.Z] [--previous FILE|none] [--publish]");
const [built] = positionals;
const version = o["code-version"] ?? READS_FROM;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail("--code-version must be like 1.10.0");
if (o.release !== undefined && !isTag(o.release)) fail("--release must be data-YYYY-MM-DD, or data-YYYY-MM-DD.2 for a second one that day");
const server = await serverTables();
/** The tables that are not Checkbook NYC's say so in the manifest themselves. */
const SOURCES = {
  "payroll-annual": {
    name: "Citywide Payroll Data (Fiscal Year), NYC Open Data", publisher: "Office of Payroll Administration (OPA)", url: "https://data.cityofnewyork.us/d/k397-673e",
    changes: "BetaNYC modified this data: it wrote the City's file into a smaller one, every record and field kept, and added agency, agency_number, total_paid and name_key.",
  },
};

// The release before this one.
let before;
if (o.previous === undefined) {
  const tag = await newestTag();
  if (tag) before = JSON.parse(await manifestText(tag));
  console.log(tag ? `The last release is ${tag}.` : "There is no data release yet: every file is new.");
} else if (o.previous !== "none") before = JSON.parse(readFileSync(o.previous, "utf8"));
if (before && (before.format !== MANIFEST_FORMAT || !isTag(before.release))) fail(`the last manifest is not ${MANIFEST_FORMAT}`);

// Every table, checked in full.
const db = await DuckDBInstance.create(":memory:", { memory_limit: "1GB", threads: "2" });
const c = await db.connect();
const all = async (sql) => (await c.runAndReadAll(sql)).getRowObjectsJson();
const tables = {};
let lastDay = "";
for (const [name, spec] of server.specs) {
  const at = join(built, name, "current.json");
  const byHand = OPTIONAL.includes(name);
  const dayOf = (t) => t.data_date_to ?? t.data_date;
  const old = before && Object.hasOwn(before.tables, name) ? before.tables[name] : undefined;
  if (!existsSync(at) && !byHand) fail(`${name} is missing: a release has every table this version reads`);
  // One that comes once a year, and not into every BUILT_DIR: the last release's goes on as it is, also when the folder's is older.
  if (byHand && (!existsSync(at) || (old && dayOf(old.current) > dayOf(JSON.parse(readFileSync(at, "utf8")))))) {
    console.error(old ? `${name} in the folder is older or missing: the last release's goes on.` : `${name} is not in the folder and was in no release: left out.`);
    if (old) {
      readCurrent(server, name, old.current);
      tables[name] = { ...old, carried: true };
    }
    continue;
  }
  const current = JSON.parse(readFileSync(at, "utf8"));
  const table = readCurrent(server, name, current);
  const path = join(built, name, table.file);
  const bytes = statSync(path).size;
  if (bytes >= 2 ** 31) fail(`${table.file} is 2 GiB or more: GitHub does not take it`);
  if ((await sha256Of(path)) !== table.sha256) fail(`${table.file} does not match its SHA-256`);
  const from = `read_parquet('${path.replaceAll("'", "''")}')`;
  const [{ n }] = await all(`select count(*)::varchar n from ${from}`);
  if (Number(n) !== table.rows) fail(`${table.file} has ${n} rows, not ${table.rows}`);
  const columns = Object.fromEntries((await all(`select column_name, column_type from (describe select * from ${from})`)).map((r) => [r.column_name, r.column_type]));
  const wrong = wrongColumns(spec, columns);
  if (wrong) fail(wrong);
  const day = server.lastDownload(table);
  if (day > lastDay) lastDay = day;
  if (old && dayOf(old.current) > day) fail(`${name} was downloaded on ${day}, before the last release's`);
  const same = old?.current.sha256 === table.sha256 && old.bytes === bytes;
  tables[name] = { current, bytes, columns, release: same ? old.release : undefined, asset: same ? old.asset : table.file, ...(byHand && { source: SOURCES[name] }) };
}
c.closeSync();
db.closeSync();

const tag = o.release ?? `data-${lastDay}`;
if (before && compareTags(tag, before.release) <= 0) fail(`${tag} is not after the last release, ${before.release}: give a later --release, such as ${before.release.slice(0, 15)}.2`);
for (const t of Object.values(tables)) t.release ??= tag;
// The files that stay where they are must be there.
if (o.previous === undefined || o.publish) {
  const releases = new Map();
  for (const t of Object.values(tables).filter((x) => x.release !== tag)) {
    if (!releases.has(t.release)) releases.set(t.release, await assetsOf(t.release));
    if (hasAsset(releases.get(t.release), t.asset, t.bytes, t.current.sha256)) continue;
    if (t.carried) fail(`${t.release} no longer has ${t.asset}, and the folder has no copy of it: put it back in BUILT_DIR`);
    console.log(`${t.release} no longer has ${t.asset}: it is uploaded again.`);
    Object.assign(t, { release: tag, asset: t.current.file });
  }
} else if (before) console.log("Not checked: whether the earlier releases still have the files that did not change.");
for (const t of Object.values(tables)) delete t.carried;
const upload = Object.entries(tables).filter(([, t]) => t.release === tag);
// The same content downloaded on a later day is news: the answers give that day.
if (!upload.length && Object.entries(tables).every(([name, t]) => isDeepStrictEqual(t.current, before.tables[name]?.current))) fail(`nothing changed since ${before.release}`);
const manifest = {
  format: MANIFEST_FORMAT,
  release: tag,
  code_version: version,
  source: { name: "Checkbook NYC", publisher: "New York City Comptroller", url: "https://www.checkbooknyc.com/data-feeds", changes: "BetaNYC modified this data: it wrote the downloads into smaller files. DATA-SOURCES.json in this repository says how, for each table." },
  tables,
};
const text = `${JSON.stringify(manifest, null, 2)}\n`;
readManifest(text, server, tag); // what pull.mjs will read

const count = (n) => n.toLocaleString("en-US");
const notes = `Data files for [nyc-checkbook-mcp](https://github.com/${REPO}), for people who run the server themselves. Version ${version} or newer reads them. This is not a release of the program.

**Source.** [Checkbook NYC](https://www.checkbooknyc.com/data-feeds), published by the New York City Comptroller. BetaNYC modified the data: it wrote the downloads into smaller files. Names and notes are as Checkbook NYC publishes them. The spending copies have every field; the contracts copies leave some out. What changed in each table is in [DATA-SOURCES.json](https://github.com/${REPO}/blob/main/DATA-SOURCES.json). The official record is Checkbook NYC.
${Object.values(tables).filter((t) => t.source).map((t) => `\nOne table is not from Checkbook NYC: [${t.source.name}](${t.source.url}), published by the ${t.source.publisher}. ${t.source.changes} Employees' names are as the City publishes them.\n`).join("")}
| Table | Records | Downloaded | Size | File |
|---|---|---|---|---|
${Object.entries(tables).map(([name, t]) => `| ${name} | ${count(t.current.rows)} | ${t.current.data_date}${t.current.data_date_to ? ` to ${t.current.data_date_to}` : ""} | ${size(t.bytes)} | ${t.release === tag ? "in this release" : `not changed: in ${t.release}`} |`).join("\n")}

To use them, from a clone of the program: \`node scripts/local-data/pull.mjs DATA_DIR\`. It checks every file. The README says more, under "BetaNYC's copies of the data".
`;

const out = o.out ?? mkdtempSync(join(tmpdir(), "checkbook-release-"));
mkdirSync(out, { recursive: true });
for (const [name, content] of [["manifest.json", text], ["notes.md", notes]]) {
  writeFileSync(join(out, `${name}.new`), content);
  renameSync(join(out, `${name}.new`), join(out, name));
}
const files = upload.map(([name, t]) => join(built, name, t.asset));
const args = ["release", "create", tag, join(out, "manifest.json"), ...files, "--repo", REPO, "--title", `Data files ${tag.slice(5)}`, "--notes-file", join(out, "notes.md"), "--latest=false"];
console.log(`${tag}: ${upload.length} of ${Object.keys(tables).length} files to upload, ${size(upload.reduce((n, [, t]) => n + t.bytes, 0))}. For version ${version} or newer.`);
for (const [name, t] of Object.entries(tables)) console.log(`  ${name}: ${count(t.current.rows)} records, ${size(t.bytes)}, ${t.release === tag ? "new" : `in ${t.release}`}`);
console.log(`Manifest and notes: ${out}`);

if (!o.publish) {
  console.log(`Dry run: nothing was sent. With --publish it runs:\n  gh ${args.map((a) => (/^[\w./=:-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ")}`);
} else {
  // gh makes a draft, uploads, and only then publishes, so nobody can pull half a release.
  execFileSync("gh", args, { stdio: ["ignore", "inherit", "inherit"] });
  const url = `https://github.com/${REPO}/releases/tag/${tag}`;
  const made = await assetsOf(tag);
  for (const [, t] of upload) {
    if (!hasAsset(made, t.asset, t.bytes, t.current.sha256)) fail(`${t.asset} is not in the release as it is here: look at ${url}`);
  }
  if ((await manifestText(tag)) !== text) fail(`the release's manifest is not the one made here: look at ${url}`);
  console.log(`Published: ${url}`);
}
