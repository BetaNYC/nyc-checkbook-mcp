// The weekly refresh of BetaNYC's copies, from downloads (#93) that feeds.mjs or a person made. No network: it
// never asks Checkbook NYC for anything, and never changes a download.
//
//   node scripts/local-data/refresh.mjs ask SAVED [--all]
//     Lists what to ask for now on https://www.checkbooknyc.com/data-feeds: what is due this week, and
//     each older year not asked for in three months. --all lists everything.
//   node scripts/local-data/refresh.mjs add SAVED ID FILE... --rows N [--day YYYY-MM-DD] [--in-place] [--downloads N]
//     Files one download (.csv or .zip) as SAVED/ID/<day>/, after checking its columns, its year and its
//     rows. N is the count the site gave. With --in-place the files stay where they are and are only
//     noted. A year the site has nothing for yet: --rows 0 and no file.
//   node scripts/local-data/refresh.mjs build SAVED BUILDS [--accept TABLE[:YEAR]]... [--memory 4GB] [--threads 4]
//     Builds the tables that have a newer download into a new folder, BUILDS/<today>, the others as they
//     were, and compares it with the last build. publish.mjs takes that folder.
//   node scripts/local-data/refresh.mjs check SAVED BUILDS
//     For a daily job: is a week missed, or did the last build stop?
//
// For each year the newest download counts, so new years sit beside the saved older ones. These stop a build:
//   a lost or new column, an agency or a category the build scripts do not know, or other rows than the site said
//   a closed year whose records or money moved by more than 1%, either way
//   this year or last year with over 1% fewer records, a year that is gone
//   (payroll-annual, the City's yearly payroll from NYC Open Data, is by hand: file it as `add SAVED payroll-annual FILE...`. The next
//   build takes it, and later ones carry it on. Nothing asks for it, and a week without a new one is not late.)
//   contracts, which have no closed year: a kind with over 1% fewer records or less money (not the pending
//   ones: they come and go every day)
// When only what moved stops it, the build stays in BUILDS/<today>-stopped-<time> with its report.md. After a
// person has looked, --accept budget:2024 lets that one change through, or --accept contracts a whole table's.
//
// The last line on stdout is the result, "checkbook refresh: OK (...)", "none newer", "LATE" or "FAIL";
// LATE and FAIL exit with 1. Everything else but the list is on stderr.
import { DuckDBInstance } from "@duckdb/node-api";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { acceptable, ALL_TABLES, ALL_YEARS, BY_HAND, COUNTED, measuresOf, OURS, QUARTER, REQUESTS, requestOf, requestsOn, WEEK } from "./requests.mjs";
import { q } from "./tables.mjs";

const run = promisify(execFile);
const note = (line) => process.stderr.write(`${line}\n`);
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (s) => DAY.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
export const newYork = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const sha256 = async (path) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest("hex");
};
const names = async (dir) => (await readdir(dir).catch((e) => { if (e.code === "ENOENT") return []; throw e; })).sort();
const readJson = async (path) => {
  const text = await readFile(path, "utf8").catch((e) => { if (e.code !== "ENOENT") throw e; });
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not JSON`);
  }
};
const count = (n) => Number(n).toLocaleString("en-US");
const quote = (name) => `"${name}"`;

async function duck(fn, { memory = "4GB", threads = "4", spill } = {}) {
  const db = await DuckDBInstance.create(":memory:", { memory_limit: memory, threads, ...(spill && { temp_directory: spill }) });
  const c = await db.connect();
  try {
    return await fn(async (sql) => (await c.runAndReadAll(sql)).getRowObjectsJson());
  } finally {
    c.closeSync();
    db.closeSync();
  }
}
const isParquet = (file) => file.endsWith(".parquet");
const reader = (files) => (isParquet(files[0]) ? `read_parquet([${files.map(q).join(", ")}])` : `read_csv([${files.map(q).join(", ")}], header=true, all_varchar=true)`);

// ─── The downloads ───────────────────────────────────────────────────────────

/** The newest download of each request, by id: {id, day, rows, downloads, files}, and `years` for the one of all years. */
export async function newest(saved, today) {
  const all = new Map();
  // Finder and others leave files of their own in a folder.
  const folders = (await readdir(saved, { withFileTypes: true }).catch((e) => { if (e.code === "ENOENT") return []; throw e; })).filter((x) => x.isDirectory() && !x.name.startsWith("."));
  for (const id of folders.map((x) => x.name).sort()) {
    const day = (await names(join(saved, id))).filter((d) => isDay(d) && d <= today).at(-1);
    if (!day) continue;
    const d = await readJson(join(saved, id, day, "download.json"));
    if (d?.id !== id || d.day !== day || !Number.isSafeInteger(d.rows) || !Array.isArray(d.files) || d.files.some((f) => !f?.path || !f.sha256) || (id === ALL_YEARS && !Array.isArray(d.years))) throw new Error(`${id} of ${day} has no usable download.json`);
    all.set(id, { ...d, files: d.files.map((f) => ({ ...f, path: resolve(saved, id, day, f.path) })) });
  }
  return all;
}
/** The download that counts for a request: its own, or for a year of the City's spending the one of all years, if it has that year. */
export function countsFor(r, have) {
  const all = r.table === "spending" ? have.get(ALL_YEARS) : undefined;
  const [own, whole] = [have.get(r.id), all?.years.includes(r.year) ? all : undefined];
  return own && whole ? (own.day >= whole.day ? own : whole) : (own ?? whole);
}
/** Whether a year began in the last week: a week that was fine on Monday is still fine on the first of January. */
const justBegan = (r, today) => r.year !== undefined && !requestOf(r.id, new Date(Date.parse(today) - (WEEK + 1) * 86_400_000).toJSON().slice(0, 10));
/** The weekly requests that were missed, a day of grace included. */
const missed = (have, today) => due(have, today, 1).filter((r) => r.weekly && (countsFor(r, have) || !justBegan(r, today)));
/** What to ask for on a day. */
export function due(have, today, slack = 0) {
  return requestsOn(today).filter((r) => {
    const d = countsFor(r, have);
    return !d || daysBetween(d.day, today) >= (r.weekly ? WEEK : QUARTER) + slack;
  });
}

async function ask({ saved, today, all }) {
  const have = await newest(saved, today);
  const list = all ? requestsOn(today) : due(have, today);
  for (const r of list) {
    const d = countsFor(r, have);
    console.log(`${r.id}\t${REQUESTS[r.table].ask}${r.year ? `: ${r.year}` : ""}\tlast asked for: ${d ? d.day : "never"}`);
  }
  if (list.length) note("As CSV, with every column. One request at a time, at most one a second. On a 403, a 429 or a page that checks for bots: stop, and tell a person.");
  return `OK (${list.length} to ask for)`;
}

async function add({ saved, id, files, rows, day, inPlace, downloads, today }) {
  const r = requestOf(id, today) ?? fail(`there is no request ${id}: see refresh.mjs ask SAVED --all`);
  const spec = ALL_TABLES[r.table];
  if (!/^\d+$/.test(rows ?? "")) fail("--rows N is needed: the count the site gave for the download");
  if (!isDay(day) || day > today) fail("--day must be a real day and not in the future");
  if (!/^[1-9]\d?$/.test(downloads)) fail("--downloads must be a number and 1 or more");
  if (r.year && downloads !== "1") fail("--downloads is for a file put together from more than one download: a year is one");
  const want = Number(rows);
  if (!want && !r.year) fail(`${id} cannot be empty`);
  if (!files.length && want) fail("which file?");
  const parent = join(saved, id);
  const to = join(parent, day);
  await mkdir(parent, { recursive: true });
  if ((await names(parent)).includes(day)) fail(`${id} has a download of ${day} already. If this one is better move ${to} out of SAVED first`);
  const work = await mkdtemp(join(parent, ".new-"));
  try {
    const list = [];
    for (const f of files) {
      const path = await realpath(f).catch(() => fail(`${f} is not there`));
      if (/\.zip$/i.test(path)) {
        if (inPlace) fail("a .zip cannot stay in place: unzip it first");
        const sub = join(work, String(list.length));
        await run("unzip", ["-q", path, "-d", sub]).catch((e) => fail(`${basename(path)} cannot be unzipped (${e.code})`));
        const inside = (await readdir(sub, { recursive: true, withFileTypes: true })).filter((x) => x.isFile()).map((x) => join(x.parentPath ?? x.path, x.name)).sort();
        if (!inside.length || inside.some((x) => !/\.csv$/i.test(x))) fail(`${basename(path)} has something else than .csv files in it`);
        list.push(...inside);
      } else if (!/\.(csv|parquet)$/i.test(path)) fail(`${basename(path)} is not a .csv or a .zip`);
      else if (inPlace) list.push(path);
      else {
        const copy = join(work, basename(path));
        await copyFile(path, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        list.push(copy);
      }
    }
    if (new Set(list.map(isParquet)).size > 1) fail("either .csv files or .parquet files");
    if (list.some(isParquet) && id !== ALL_YEARS) fail("only the City's first file of all years is a .parquet");
    const entries = [];
    for (const f of list) entries.push({ path: inPlace ? f : f.slice(work.length + 1), bytes: (await stat(f)).size, sha256: await sha256(f) });
    if (new Set(entries.map((e) => e.sha256)).size < entries.length) fail("two of the files are the same");
    let n = 0;
    let years;
    await duck(async (all) => {
      for (const f of list) {
        const have = (await all(`select column_name from (describe select * from ${reader([f])})`)).map((c) => c.column_name);
        const lost = spec.columns.filter((c) => !have.includes(c));
        const extra = have.filter((c) => !spec.columns.includes(c) && !(isParquet(f) && c === OURS));
        if (lost.length || extra.length) fail(`${basename(f)} does not have the columns this version knows. Lost: ${lost.join(" and ") || "none"}. New: ${extra.join(" and ") || "none"}`);
        const [{ rows: got, other }] = await all(`select count(*) rows, ${r.year ? `count(*) filter ("${spec.yearColumn}" is distinct from '${r.year}')` : "0"} other from ${reader([f])}`);
        if (Number(other)) fail(`${basename(f)} has ${count(other)} records of another year than ${r.year}`);
        // The site has sent a file in pieces where some had only their first line.
        if (got === "0" && want) fail(`${basename(f)} has no records in it`);
        n += Number(got);
      }
      if (id === ALL_YEARS) years = (await all(`select distinct "${spec.yearColumn}"::varchar y from ${reader(list)}`)).map((x) => Number(x.y)).sort((a, b) => a - b);
    });
    if (n !== want) fail(`the download has ${n} records and the site said ${want}`);
    await writeFile(join(work, "download.json"), `${JSON.stringify({ id, day, rows: want, downloads: Number(downloads), ...(years && { years }), files: entries }, null, 2)}\n`, { flag: "wx" });
    await rename(work, to);
  } catch (e) {
    await rm(work, { recursive: true, force: true }); // only what this run made: the download itself is where it was
    throw e;
  }
  return `OK (${id} of ${day} filed with ${want} records)`;
}

// ─── A build ─────────────────────────────────────────────────────────────────

const isBuild = (name) => /^\d{4}-\d{2}-\d{2}$/.test(name) && isDay(name);

/** What a table is made of: the downloads that count, and for the City's spending which years come from the file of all years. */
function partsOf(table, have, today) {
  const wanted = requestsOn(today).filter((r) => r.table === table && (countsFor(r, have) || !justBegan(r, today)));
  const missing = wanted.filter((r) => !countsFor(r, have));
  if (missing.length) fail(`no download was ever filed for ${missing.map((r) => r.id).join(" and ")}`);
  const counted = [...new Set(wanted.map((r) => countsFor(r, have)))];
  const parts = counted.filter((d) => d.rows);
  const whole = parts.find((d) => d.id === ALL_YEARS);
  // Years with a newer download of their own, also one that is empty.
  const replaced = wanted.filter((r) => countsFor(r, have).id !== ALL_YEARS).map((r) => r.year);
  // Its few records of years that cannot be, such as 2107, are in no other download.
  if (!whole && table === "spending" && have.has(ALL_YEARS)) parts.push(have.get(ALL_YEARS));
  // An empty download has no records to add, but it was made that day, and a year that is gone is news.
  const days = [...new Set([...counted, ...parts].map((d) => d.day))].sort();
  // What the build keeps of it, to see later whether another download counts now. Not where the files are.
  const sources = [...new Set([...counted, ...parts])].map(({ id, day, rows, years, files }) => ({ id, day, rows, ...(years && { years }), files: files.map((f) => f.sha256) }));
  return { parts, replaced, sources, first: days[0], last: days.at(-1) };
}

async function buildOne(table, { parts, replaced, first, last }, out, { memory, threads }) {
  const files = parts.flatMap((d) => d.files);
  const mark = async (f) => { const x = await stat(f.path).catch(() => undefined); return x && `${x.ino} ${x.size} ${x.mtimeMs} ${x.ctimeMs}`; };
  const marks = await Promise.all(files.map(mark));
  for (const [i, f] of files.entries()) if (!marks[i] || (await sha256(f.path)) !== f.sha256) fail(`${f.path} is gone or was changed since it was filed`);
  const common = ["--out", out, "--data-date", first, ...(last > first ? ["--data-date-to", last] : []), "--downloads", String(parts.reduce((n, d) => n + d.downloads, 0)), "--memory", memory, "--threads", threads];
  let args;
  let work;
  try {
    if (table === "spending") {
      work = await mkdtemp(join(out, ".join-"));
      const joined = join(work, "joined.parquet");
      const columns = REQUESTS.spending.columns.map(quote).join(", ");
      const year = quote(REQUESTS.spending.yearColumn);
      const select = (d) => `select ${columns} from ${reader(d.files.map((f) => f.path))}${d.id === ALL_YEARS && replaced.length ? ` where ${year} is null or ${year} not in (${replaced.map((y) => `'${y}'`).join(", ")})` : ""}`;
      const rows = await duck(async (all) => {
        const each = await Promise.all(parts.map(async (d) => Number((await all(`select count(*) n from (${select(d)})`))[0].n)));
        for (const [i, d] of parts.entries()) if (d.id !== ALL_YEARS && each[i] !== d.rows) fail(`${d.id} has ${each[i]} records and had ${d.rows} when it was filed`);
        await all(`copy (${parts.map(select).join(" union all ")}) to ${q(joined)} (format parquet, compression zstd)`);
        return each.reduce((a, b) => a + b, 0);
      }, { memory, threads, spill: join(work, "spill") });
      args = [script("build-spending.mjs"), "--input", joined, "--expect-rows", String(rows), ...common];
    } else {
      args = [script("build-table.mjs"), "--table", table, ...parts.flatMap((d) => d.files).flatMap((f) => ["--input", f.path]), "--expect-rows", String(parts.reduce((n, d) => n + d.rows, 0)), ...common];
    }
    await run(process.execPath, args, { maxBuffer: 1 << 26 }).catch((e) => {
      note(e.stderr ?? "");
      fail(`${table} was not built: ${/^Error: (.*)$/m.exec(e.stderr ?? "")?.[1] ?? e.message}`);
    });
    // The builder reads each file again, minutes later.
    for (const [i, f] of files.entries()) if ((await mark(f)) !== marks[i]) fail(`${f.path} was changed while ${table} was built from it`);
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
  }
}

/** Records of a table, by year or by kind, and what the answers add up: a map of group to {rows, sums: {name: text}}. */
export async function totals(all, table, file) {
  const spec = ALL_TABLES[table];
  const measures = Object.entries(measuresOf(spec));
  const rows = await all(`select ${spec.group ? `${spec.group}::varchar` : "'all'"} g, count(*) n${measures.map(([, sql], i) => `, ${sql} s${i}`).join("")} from (select *${spec.latest ? `, ${spec.latest}` : ""} from read_parquet(${q(file)})) group by 1 order by 1`);
  return new Map(rows.map((r) => [r.g, { rows: Number(r.n), sums: Object.fromEntries(measures.map(([name], i) => [name, r[`s${i}`]])) }]));
}

/** What moved between two builds of one table, and which of it stops the build. */
export function compare(table, before, after, today) {
  const spec = ALL_TABLES[table];
  const measures = Object.keys(measuresOf(spec));
  const thisYear = (spec.year ?? spec.closedBefore)?.(today);
  const lines = [];
  for (const g of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const [a, b] = [before.get(g), after.get(g)];
    // This year and last year are asked for every week because they still change; before that a year is closed.
    const closed = thisYear !== undefined && Number(g) < thisYear - 1;
    const stops = [];
    const share = (from, to) => (from === to ? 0 : (to - from) / (Math.abs(from) || Number.EPSILON));
    if (a && !b) stops.push("it is gone");
    else if (!a) {
      if (closed) stops.push("a closed year that was not there");
    } else if (!spec.changesDaily) {
      const beyond = (x, both) => (both ? Math.abs(x) : -x) > 0.01 + 1e-9; // 1% itself is within it, however it is rounded
      if (beyond(share(a.rows, b.rows), closed)) stops.push("records");
      for (const m of measures) if ((closed || thisYear === undefined || m === COUNTED) && beyond(share(Number(a.sums[m]), Number(b.sums[m])), closed)) stops.push(m);
    }
    const changed = a?.rows !== b?.rows || measures.some((m) => a?.sums[m] !== b?.sums[m]);
    if (changed) lines.push({ group: g, closed, before: a, after: b, stops });
  }
  return lines;
}

function reportOf(day, last, results) {
  const out = [`# Checkbook copies: build of ${day}`, "", last ? `Compared with ${basename(last)}.` : "The first build: nothing to compare with.", ""];
  for (const { table, current, old, built, lines, accepted } of results) {
    out.push(`## ${table}`, "", `${count(current.rows)} records, downloaded ${current.data_date}${current.data_date_to ? ` to ${current.data_date_to}` : ""}.${built ? "" : " No newer download: as it was."}`, "");
    if (!built || !last) continue;
    if (!old) out.push(`Not compared: the last build did not have it${Object.hasOwn(BY_HAND, table) ? "" : " (accepted by a person)"}.`, "");
    else if (!lines.length) out.push("The same records and money in every group.", "");
    else {
      const measures = Object.keys(measuresOf(ALL_TABLES[table]));
      out.push(`| ${ALL_TABLES[table].year || ALL_TABLES[table].closedBefore ? "Year" : "Kind"} | Records before | Records now | ${measures.map((m) => `${m} before | ${m} now | `).join("")}Stops the build |`, `|---|${"---|".repeat(2 + 2 * measures.length + 1)}`);
      for (const l of lines) out.push(`| ${l.group}${l.closed ? " (closed)" : ""} | ${l.before ? count(l.before.rows) : "none"} | ${l.after ? count(l.after.rows) : "none"} | ${measures.map((m) => `${l.before?.sums[m] ?? "none"} | ${l.after?.sums[m] ?? "none"} | `).join("")}${l.stops.length ? `${l.stops.join(" and ")}${accepted(l) ? " (accepted by a person)" : ""}` : "no"} |`);
      out.push("");
    }
  }
  return `${out.join("\n")}\n`;
}

async function build(o) {
  // Before anything is written down: a typing mistake is not a build that stopped.
  for (const a of o.accept) if (!acceptable(a)) fail(`--accept ${a} is not a table with one of its years or kinds`);
  await mkdir(o.builds, { recursive: true });
  // One at a time. A killed run leaves it: a person looks, and removes it.
  const work = join(o.builds, `.building`);
  const ended = (ok, line) => writeFile(join(o.builds, "last-run.json"), `${JSON.stringify({ day: o.today, ok, line }, null, 2)}\n`);
  await mkdir(work).catch(async (e) => {
    const why = new Error(e.code === "EEXIST" ? `another build is running or was killed: look at ${work}` : `the builds folder cannot be written to (${e.code})`);
    await ended(false, failure(why)).catch(() => {}); // the daily check says it too; a build that is running still writes its own end over this
    throw why;
  });
  try {
    const line = await buildInto(work, o);
    await ended(true, line);
    return line;
  } catch (e) {
    if (!e.notABuild) await ended(false, failure(e));
    throw e;
  } finally {
    await rm(work, { recursive: true, force: true }); // only this run's own: a finished or stopped build has its own name by now
  }
}

async function buildInto(work, { saved, builds, accept, today, memory, threads }) {
  const have = await newest(saved, today);
  const late = missed(have, today);
  if (late.length) fail(`not downloaded this week: ${late.map((r) => r.id).join(" and ")}`);
  const previous = (await names(builds)).filter(isBuild).at(-1);
  const last = previous && join(builds, previous);
  const made = last && (await readJson(join(last, "downloads.json"))); // not there when the build was made by hand

  const plan = [];
  for (const table of Object.keys(REQUESTS)) {
    const from = partsOf(table, have, today);
    const old = last && (await readJson(join(last, table, "current.json")));
    // Without it nothing would be compared, and any change would go through.
    if (last && !old && !accept.includes(table)) fail(`the last build has no ${table}: look at ${last}. If that is right use --accept ${table}`);
    plan.push({ table, from, old, built: !old || old.edition !== REQUESTS[table].edition || JSON.stringify(made?.[table]) !== JSON.stringify(from.sources) });
  }
  // The ones a person files: built when there is a new download, otherwise carried on as they are, and never a reason to stop when there is none.
  for (const [table, { edition }] of Object.entries(BY_HAND)) {
    const old = last && (await readJson(join(last, table, "current.json")));
    const d = have.get(table);
    if (!d && !old) continue;
    const sources = d && [{ id: d.id, day: d.day, rows: d.rows, files: d.files.map((f) => f.sha256) }];
    // A person can have put a newer file in the build folder by hand: that one stays.
    const built = d !== undefined && (!old || (d.day >= (old.data_date_to ?? old.data_date) && (old.edition !== edition || JSON.stringify(made?.[table]) !== JSON.stringify(sources))));
    if (!built && old.edition !== edition) fail(`${table} was built for another version: file its download again with refresh.mjs add`);
    plan.push({ table, old, built, from: built ? { parts: [d], replaced: [], sources, first: d.day, last: d.day } : { parts: [], sources: made?.[table] } });
  }
  if (plan.every((p) => !p.built)) return `none newer (${previous})`;
  if (previous === today) throw Object.assign(new Error(`there is a build of ${today} already: build the new downloads tomorrow`), { notABuild: true }); // that one is still good
  const need = 2 * plan.filter((p) => p.built).flatMap((p) => p.from.parts).flatMap((d) => d.files).reduce((n, f) => n + f.bytes, 0);
  const disk = await statfs(builds);
  if (disk.bavail * disk.bsize < need) fail(`the disk has too little room: this needs ${Math.ceil(need / 1e9)} GB free`);

  const results = [];
  for (const { table, from, old, built } of plan) {
    if (built) {
      note(`${table}: building from ${from.parts.length} download${from.parts.length === 1 ? "" : "s"}`);
      await buildOne(table, from, work, { memory, threads });
    } else {
      await mkdir(join(work, table));
      const [source, copy] = [last, work].map((d) => join(d, table, old.file));
      await copyFile(source, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if ((await sha256(copy)) !== old.sha256) fail(`${old.file} of the last build is damaged`);
      await copyFile(join(last, table, "current.json"), join(work, table, "current.json"));
    }
    const current = await readJson(join(work, table, "current.json"));
    const lines = built && old ? await duck(async (all) => compare(table, await totals(all, table, join(last, table, old.file)), await totals(all, table, join(work, table, current.file)), today), { memory, threads }) : [];
    results.push({ table, current, old, built, lines, accepted: (l) => accept.includes(table) || accept.includes(`${table}:${l.group}`) });
  }
  await writeFile(join(work, "downloads.json"), `${JSON.stringify(Object.fromEntries(plan.map((p) => [p.table, p.from.sources])), null, 2)}\n`);
  await writeFile(join(work, "report.md"), reportOf(today, last, results));
  const stops = results.flatMap((r) => r.lines.filter((l) => l.stops.length && !r.accepted(l)).map((l) => `${r.table}:${l.group} ${l.stops.join(" and ")}`));
  if (stops.length) {
    const kept = join(builds, `${today}-stopped-${new Date().toISOString().slice(11, 19).replaceAll(":", "")}`);
    await rename(work, kept);
    note(`Look at ${join(kept, "report.md")}`);
    fail(`moved more than it may: ${stops.slice(0, 4).join("; ")}${stops.length > 4 ? `; and ${stops.length - 4} more` : ""}`);
  }
  await rename(work, join(builds, today));
  const n = results.filter((r) => r.built).length;
  return `OK (${today}, ${n} table${n === 1 ? "" : "s"} built of ${results.length})`;
}

async function check({ saved, builds, today }) {
  const ran = await readJson(join(builds, "last-run.json"));
  // A killed build writes no end. A real one takes minutes.
  const since = (await stat(join(builds, ".building")).catch(() => undefined))?.mtimeMs;
  if (since < Date.now() - 3 * 3_600_000) return "LATE (a build was killed - look at .building in the builds folder)";
  if (ran && !ran.ok) return `LATE (the build of ${ran.day} stopped - ${plain(ran.line).replace(/^FAIL /, "")})`;
  const late = missed(await newest(saved, today), today);
  if (late.length) return `LATE (not downloaded this week - ${late.map((r) => r.id).join(" and ")})`;
  const last = (await names(builds)).filter(isBuild).at(-1);
  if (!last) return "LATE (nothing was built yet)";
  // By the downloads in it, not by its own day: a build of one table has the others as they were.
  const made = Object.values((await readJson(join(builds, last, "downloads.json"))) ?? {}).flat();
  const old = missed(new Map(made.map((d) => [d.id, d])), today);
  if (old.length) return `LATE (downloaded and not built - ${old.map((r) => r.id).join(" and ")})`;
  return `OK (built ${last})`;
}

// ─── The program ─────────────────────────────────────────────────────────────

function fail(msg) {
  throw new Error(msg);
}
/** On one line, with nothing in it that a nightly summary reads as another result. */
const plain = (s) => s.split("\n")[0].replaceAll(/[,()]/g, " ").replaceAll(/:\s/g, " - ").replaceAll(/\s+/g, " ").trim().slice(0, 300);
const failure = (e) => `FAIL (${plain(String(e?.message ?? e))})`;

export async function main(argv, today = newYork()) {
  let args;
  try {
    args = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        all: { type: "boolean" }, rows: { type: "string" }, day: { type: "string", default: today }, "in-place": { type: "boolean" }, downloads: { type: "string", default: "1" },
        accept: { type: "string", multiple: true, default: [] }, memory: { type: "string", default: "4GB" }, threads: { type: "string", default: "4" },
      },
    });
  } catch (e) {
    return failure(e);
  }
  const { positionals: [what, saved, ...rest], values: v } = args;
  const dir = saved && resolve(saved);
  try {
    if (what === "ask" && dir && !rest.length) return await ask({ saved: dir, today, all: v.all });
    if (what === "add" && dir && rest.length) return await add({ saved: dir, id: rest[0], files: rest.slice(1), rows: v.rows, day: v.day, inPlace: v["in-place"], downloads: v.downloads, today });
    if (what === "build" && dir && rest.length === 1) return await build({ saved: dir, builds: resolve(rest[0]), accept: v.accept, today, memory: v.memory, threads: v.threads });
    if (what === "check" && dir && rest.length === 1) return await check({ saved: dir, builds: resolve(rest[0]), today });
    fail("use it as refresh.mjs ask SAVED or add SAVED ID FILE --rows N or build SAVED BUILDS or check SAVED BUILDS");
  } catch (e) {
    return failure(e);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const line = await main(process.argv.slice(2));
  console.log(`checkbook refresh: ${line}`);
  if (/^(FAIL|LATE)/.test(line)) process.exitCode = 1;
}
