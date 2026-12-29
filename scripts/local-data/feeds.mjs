// Ask Checkbook NYC's data feeds for the files that are due, and pick them up (#93). This is the one script here
// that calls Checkbook NYC. It fills in the public form at https://www.checkbooknyc.com/data-feeds as a person
// would, says who it is, and files what comes with refresh.mjs add.
//
//   node scripts/local-data/feeds.mjs SAVED WORK [--only ID]... [--max 40]
//
// SAVED is refresh.mjs's folder. WORK keeps what this needs between runs: waiting.json (the files Checkbook NYC is
// still making, with their tracking numbers), asked.json (what was asked for on which day), and problems/ (files that
// came and were not right). A run never waits for a file: run it again later, every hour or so. One at a time.
//
// The rules (the Comptroller's office blocks a whole network that breaks them):
//   one request at a time, and PACE seconds after the last one ended, which is far under one a second
//   an honest User-Agent, no cookies sent back, no redirect followed, nothing sent twice
//   a file is asked for once a day at most
//   a 403, a 429, a redirect or a page that checks for bots stops everything: WORK/stopped.json is written, and no run
//   sends anything again until a person has looked and moved that file away
//
// Before a request is sent, the form must still have the fields, the year and the columns this version knows. Before it
// is confirmed, Checkbook NYC's own summary must say word for word what was asked for.
//
// The last line on stdout is the result: "checkbook feeds: OK (...)", "WAITING (...)", "none due", "STOPPED (...)" or
// "FAIL (...)". STOPPED and FAIL exit with 1.
import { createWriteStream } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { countsFor, due, main as refresh, newest, newYork } from "./refresh.mjs";
import { BY_HAND, REQUESTS, requestOf } from "./requests.mjs";

const SITE = "https://www.checkbooknyc.com";
const FORM = "checkbook_datafeeds_form";
const PACE = 5_000;
const PAGE_TIMEOUT = 3 * 60_000;
const FILE_TIMEOUT = 60 * 60_000;
/** Checkbook NYC deletes a file after seven days. */
const KEPT_DAYS = 7;

/** How each table is asked for: the kind, whose, the field for the year, other choices, and the list of columns.
 * `also`: what the page's own script puts in a field when this is chosen, and is not on the list of the page as it comes.
 * `summary` is what Checkbook NYC then says was asked for, with YEAR for the year. Any other words, such as a filter
 * nobody chose, stop it before anything is confirmed. */
const CITY = "checkbook";
const NYCHA = "NEW YORK CITY HOUSING AUTHORITY [996]";
const NYCEDC = "NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION [z81]";
const ALL = "Agency: Citywide (All Agencies)";
const FORMS = {
  spending: { type: "spending", domain: CITY, year: ["year", "FY"], columns: "column_select", summary: `${ALL} Spending Category: Total Spending Year: YEAR` },
  "spending-nycha": { type: "spending", domain: "checkbook_nycha", year: ["nycha_year", "FY"], columns: "nycha_column_select", summary: `Other Government Entity: ${NYCHA} Spending Category: Total Spending Purchase Order Type: All Year: YEAR` },
  "spending-nycedc": { type: "spending", domain: "checkbook_oge", columns: "oge_column_select", summary: `Other Government Entity: ${NYCEDC} Spending Category: Total Spending Year: All Years` },
  contracts: { type: "contracts", domain: CITY, set: { df_contract_status: "registered", category: "all" }, columns: "column_select_all", summary: `Status: registered Category: all ${ALL} Year: All Years` },
  "contracts-pending": { type: "contracts", domain: CITY, set: { df_contract_status: "pending", category: "all" }, columns: "column_select_pending_all", summary: `Status: pending Category: all ${ALL}` },
  "contracts-nycha": { type: "contracts", domain: "checkbook_nycha", also: { agency: NYCHA }, columns: "column_select_nycha", summary: `Purchase Order Type: All Other Government Entities: ${NYCHA} Year: All Years` },
  "contracts-nycedc": { type: "contracts", domain: "checkbook_oge", set: { category: "expense" }, columns: "column_select_oge_expense", summary: `Status: registered Other Government Entities: ${NYCEDC} Category: expense Year: All Years` },
  budget: { type: "budget", domain: CITY, year: ["fiscal_year", ""], columns: "column_select_expense", summary: `${ALL} Year: YEAR` },
  "budget-nycha": { type: "budget", domain: "checkbook_nycha", year: ["nycha_fiscal_year", ""], columns: "nycha_column_select", summary: `Other Government Entity: ${NYCHA} Year: YEAR` },
  revenue: { type: "revenue", domain: CITY, year: ["budget_fiscal_year", ""], columns: "column_select", summary: `Budget Fiscal Year: YEAR ${ALL} Revenue Category: All Revenue Categories Fiscal Year: All Fiscal Years Funding Class: All Funding Classes Fund Class: General Fund [001]` },
  "revenue-nycha": { type: "revenue", domain: "checkbook_nycha", year: ["nycha_budget_year", ""], columns: "nycha_column_select", summary: `Other Government Entity: ${NYCHA} Budget Fiscal Year: YEAR` },
};
/** Without what changes and does not matter: a space before a code, and FY before a year. */
const alike = (s) => s.replaceAll(/\s*\[/g, "[").replaceAll(/\bFY ?(?=\d{4}\b)/g, "").replaceAll(/\s+/g, " ").trim();
/** Columns the form lists and the site leaves out of a download of all years, or of all contracts. */
const NOT_OFFERED = new Set(["Year", "MOCS Registered"]);

/** Checkbook NYC said no, or looks as if it did. Nothing more is sent. */
class Stop extends Error {}
/** The site does not know a tracking number it gave. */
class Lost extends Error {}
const fail = (msg) => { throw new Error(msg); };

// ─── The pages ───────────────────────────────────────────────────────────────

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const text = (s) => s.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, d, x, name) => (d ? String.fromCodePoint(Number(d)) : x ? String.fromCodePoint(parseInt(x, 16)) : (ENTITIES[name] ?? all)));
const attributes = (tag) => Object.fromEntries([...tag.matchAll(/([\w[\]:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].slice(1).map((m) => [m[1].toLowerCase(), text(m[2] ?? m[3] ?? m[4] ?? "")]));
/** The words of a page's main part, on one line. */
export const words = (html) => text((/<main[\s>][\s\S]*<\/main>/i.exec(html)?.[0] ?? html).replace(/<(script|style)[\s>][\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** The data feeds form of a page as a browser would send it: `fields` (name to value), `options` of each list, `buttons`. */
export function readForm(html) {
  const form = [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((m) => m[0]).find((f) => new RegExp(`value="${FORM}"`).test(f));
  if (!form) fail("the data feeds form is not on the page");
  const [fields, options, buttons] = [{}, {}, {}];
  for (const [tag, , body] of form.matchAll(/<(select)\b[^>]*>([\s\S]*?)<\/select>|<input\b[^>]*>/gi)) {
    const a = attributes(/^<[^>]*>/.exec(tag)[0]);
    if (!a.name || "disabled" in a) continue;
    if (body === undefined) {
      if (a.type === "submit") buttons[a.id] = [a.name, a.value];
      else if (!["radio", "checkbox"].includes(a.type) || "checked" in a) fields[a.name] = a.value ?? "";
      if (a.type === "radio") (options[a.name] ??= []).push(a.value);
    } else {
      const list = [...body.matchAll(/(<option\b[^>]*>)([^<]*)/gi)].map(([, t, label]) => ({ label, ...attributes(t) }));
      options[a.name] = list.map((x) => x.value ?? text(x.label).trim());
      const chosen = list.findIndex((x) => "selected" in x);
      if (!("multiple" in a) && list.length) fields[a.name] = options[a.name][Math.max(chosen, 0)];
    }
  }
  return { fields, options, buttons };
}

/** The page of the site's guard. A real page has its script too, and never an incident ID. */
const BLOCKED = /Incapsula incident ID/i;
const isGuard = (html) => BLOCKED.test(html) || (/Incapsula/i.test(html) && !/<main[\s>]/i.test(html));

const count = (s) => Number(s.replaceAll(",", ""));

// ─── The client ──────────────────────────────────────────────────────────────

export function client({ fetch = globalThis.fetch, wait = sleep, agent, pace = PACE }) {
  let sent = false;
  async function call(path, { body, timeout = PAGE_TIMEOUT } = {}, use) {
    if (sent) await wait(pace);
    sent = true;
    const what = `${body ? "POST" : "GET"} ${path.split("?")[0]}`;
    const r = await fetch(SITE + path, { method: body ? "POST" : "GET", body, redirect: "manual", headers: { "User-Agent": agent }, signal: AbortSignal.timeout(timeout) }).catch((e) => fail(`${what} got no answer (${e.name})`));
    const redirect = r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400);
    if (r.status !== 200) {
      const html = await r.text().catch(() => "");
      const id = /incident ID:?\s*([\d-]+)/i.exec(html)?.[1];
      const line = `${what} was answered with HTTP ${r.status}${id ? ` and the incident ID ${id}` : ""}`;
      if (redirect || r.status === 403 || r.status === 429 || /Incapsula/i.test(html)) throw new Stop(line);
      fail(line);
    }
    return use(r, what);
  }
  /** A page of the site, whole. The bot check is a small page of its own; every real page mentions its script too. */
  const page = (path, body) => call(path, { body }, async (r, what) => {
    const html = await r.text().catch((e) => fail(`${what} broke off (${e.name})`));
    if (isGuard(html) || !/<main[\s>]/i.test(html)) throw new Stop(`${what} was answered with a page that is not Checkbook NYC's own${/Incapsula/i.test(html) ? " (its bot check)" : ""}`);
    return html;
  });
  /** A file, to disk. */
  const save = (path, to, body) => call(path, { body, timeout: FILE_TIMEOUT }, async (r, what) => {
    await pipeline(Readable.fromWeb(r.body), createWriteStream(to)).catch((e) => fail(`${what} broke off (${e.name})`));
    const [size, said] = [(await stat(to)).size, r.headers.get("content-encoding") ? null : r.headers.get("content-length")];
    if (!size || (said && Number(said) !== size)) fail(`${what} gave ${size} bytes of ${said}`);
    // A page where a file should be, whatever the site calls it.
    if (size < 1e7) {
      const html = await readFile(to, "utf8");
      if (/^\uFEFF?\s*</.test(html)) {
        await rm(to);
        if (isGuard(html) || !/<main[\s>]/i.test(html)) throw new Stop(`${what} was answered with a page that is not Checkbook NYC's own`);
        fail(`${what} gave a page and not a file`);
      }
    }
  });
  return { page, save };
}

const encode = (form, fields, button) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...form.fields, ...fields })) for (const one of [v].flat()) body.append(k, one);
  const b = form.buttons[button] ?? fail(`the form has no button ${button}`);
  body.append(...b);
  return body;
};

/** Asks for one file; `current` marks the newest year there is. {none: true}: the site has nothing for it. {file, rows}: it came at once. {code, rows}: it is being made. */
export async function askFor(site, r, to) {
  const f = FORMS[r.table];
  const first = readForm(await site.page("/data-feeds"));
  if (!first.options.type?.includes(f.type) || !first.options.format?.includes("csv")) fail(`the form does not offer ${f.type} as CSV any more`);
  const second = readForm(await site.page("/data-feeds", encode(first, { type: f.type, format: "csv" }, "edit-next")));

  const pick = (name, value) => (second.options[name]?.includes(value) ? { [name]: value } : fail(`the form for ${r.id} has no ${name} ${value}`));
  const fields = { ...pick(`datafeeds-${f.type}-domain-filter`, f.domain), ...Object.assign({}, ...Object.entries(f.set ?? {}).map(([k, v]) => pick(k, v))), ...f.also };
  if (r.year) {
    const [name, prefix] = f.year;
    if (!second.options[name]?.length) fail(`the form for ${r.id} has no ${name}`);
    if (!second.options[name].includes(prefix + r.year)) {
      // A year that just began is not on the list yet. An older one that is gone is news.
      const newest = Math.max(...second.options[name].map((y) => Number(/\d{4}$/.exec(y)?.[0] ?? 0)));
      if (!r.current || newest !== r.year - 1) fail(`the form for ${r.id} does not offer ${r.year}`);
      return { none: true };
    }
    fields[name] = prefix + r.year;
  }
  const offered = second.options[`${f.columns}[]`] ?? fail(`the form for ${r.id} has no list of columns ${f.columns}`);
  const known = REQUESTS[r.table].columns;
  const lost = known.filter((c) => !offered.includes(c));
  const extra = offered.filter((c) => !known.includes(c) && (r.year || !NOT_OFFERED.has(c)));
  if (lost.length || extra.length) fail(`the columns of ${r.id} changed. Lost: ${lost.join(" and ") || "none"}. New: ${extra.join(" and ") || "none"}`);
  fields[`${f.columns}[]`] = known;
  fields.hidden_multiple_value = known.map((c) => `|${c}|`).join(""); // the page's own script keeps the chosen columns here, and the site reads them here

  const submit = Object.keys(second.buttons).find((id) => /^edit-feeds-\w+-next$/.test(id));
  const html = await site.page("/data-feeds", encode(second, fields, submit));
  const said = words(html);
  const [, criteria, answer] = /Search Criteria (.*?) ((?:There are|Please note|No records|No results).*)$/i.exec(said) ?? fail(`no summary came back for ${r.id}: ${said.slice(-200)}`);
  const right = `Type of Data: ${f.type[0].toUpperCase()}${f.type.slice(1)} Type of File: csv ${f.summary.replace("YEAR", r.year)}`;
  if (alike(criteria) !== alike(right)) fail(`the site understood something else for ${r.id}: ${criteria}`);
  if (/^(There are (0|no) (records|transactions)|No (records|results))\b/i.test(answer)) return { none: true };
  const now = /There are ([\d,]+) records/i.exec(answer);
  const third = readForm(html);
  if (now && third.buttons["edit-download"]) {
    const file = `${to}.csv`;
    await site.save("/data-feeds", file, encode(third, {}, "edit-download"));
    return { rows: count(now[1]), file };
  }
  const later = /([\d,]+) transactions/i.exec(answer);
  if (!later || !third.buttons["edit-confirm"]) fail(`the site's answer for ${r.id} is not one this version knows: ${answer.slice(0, 200)}`);
  const done = words(await site.page("/data-feeds", encode(third, {}, "edit-confirm")));
  const code = /tracking number (?:is )?(\w{8,14})\b/i.exec(done)?.[1] ?? fail(`no tracking number came back for ${r.id}: ${done.slice(-200)}`);
  return { rows: count(later[1]), code };
}

/** Where a file that was asked for is now: its path, or undefined while it is being made. */
export async function lookFor(site, { id, code }) {
  const html = await site.page(`/track-data-feed?code=${encodeURIComponent(code)}`);
  if (!new RegExp(`Tracking Number: ?${code}(?!\\w)`, "i").test(words(html))) throw new Lost(`the tracking page is not about ${id}`); // never another request's file
  const found = [...new Set([...html.matchAll(/\/sites\/default\/files\/datafeeds\/[\w./-]+\.(?:zip|csv)(?=["<\s])/g)].map((m) => m[0]))];
  if (found.length > 1) fail(`more than one file for ${id}`);
  return found[0];
}

// ─── A run ───────────────────────────────────────────────────────────────────

const plain = (s) => s.split("\n")[0].replaceAll(/[,()]/g, " ").replaceAll(/:\s/g, " - ").replaceAll(/\s+/g, " ").trim().slice(0, 300);
const readJson = async (path, other) => {
  const t = await readFile(path, "utf8").catch((e) => { if (e.code !== "ENOENT") throw e; });
  return t === undefined ? other : JSON.parse(t);
};
const writeJson = async (path, x) => {
  await writeFile(`${path}.new`, `${JSON.stringify(x, null, 2)}\n`);
  await rename(`${path}.new`, path);
};

async function run({ saved, work, only, max, today, site, note }) {
  const at = (...p) => join(work, ...p);
  let waiting = await readJson(at("waiting.json"), []);
  const asked = await readJson(at("asked.json"), {});
  const problems = [];
  let filed = 0;
  const forget = async (id) => writeJson(at("waiting.json"), (waiting = waiting.filter((w) => w.id !== id)));

  /** Files a download with the check of refresh.mjs. One that is not right is kept, and not filed. */
  async function file({ id, day, rows }, path) {
    const line = await refresh(["add", saved, id, ...(path ? [path] : []), "--rows", String(rows), "--day", day], today);
    if (line.startsWith("OK")) {
      filed += 1;
      note(`${id}: ${rows} records`);
      if (path) await rm(path); // our own second copy: SAVED has it now
      return;
    }
    problems.push(`${id} - ${line}`);
    if (path) {
      await mkdir(at("problems"), { recursive: true });
      await rename(path, at("problems", `${day}-${Date.now()}-${path.split("/").at(-1)}`));
    }
  }

  // First what was asked for before. The site makes the files in turn: when one is not ready, the later ones are not either.
  for (const w of [...waiting]) {
    let where;
    try {
      where = await lookFor(site, w);
      if (!where) {
        if ((Date.parse(today) - Date.parse(w.day)) / 86_400_000 < KEPT_DAYS) break;
        fail(`${w.id} was asked for on ${w.day} and never came`);
      }
      const path = at(`${w.id}${where.slice(where.lastIndexOf("."))}`);
      await site.save(where, path);
      await file(w, path);
      await forget(w.id);
    } catch (e) {
      if (e instanceof Stop) throw e;
      problems.push(e.message);
      // One the site has lost is forgotten the next day, so that it is asked for again.
      if ((Date.parse(today) - Date.parse(w.day)) / 86_400_000 >= (e instanceof Lost ? 1 : KEPT_DAYS)) await forget(w.id);
      if (problems.length > 1) break; // one bad file does not hold up the others; two are more than bad luck
    }
  }

  const have = await newest(saved, today);
  const wanted = only.length ? [...new Set(only)].map((id) => (Object.hasOwn(BY_HAND, id) ? fail(`${id} does not come from Checkbook NYC`) : requestOf(id, today)) ?? fail(`there is no request ${id}`)) : due(have, today);
  const todo = wanted.filter((r) => asked[r.id] !== today && !waiting.some((w) => w.id === r.id));
  for (const r of problems.length ? [] : todo.slice(0, max)) {
    asked[r.id] = today; // before it is sent: a run that dies does not ask again today
    await writeJson(at("asked.json"), asked);
    const current = r.year !== undefined && !requestOf(`${r.table}-${r.year + 1}`, today);
    const got = await askFor(site, { ...r, current }, at(r.id)).catch((e) => { if (e instanceof Stop) throw e; problems.push(`${r.id} - ${e.message}`); });
    if (!got) break; // the form is not what we know: do not try it sixteen times more
    if (got.none) {
      if (!r.year || countsFor(r, have)?.rows) problems.push(`the site has nothing for ${r.id} and had before`);
      else await file({ id: r.id, day: today, rows: 0 });
    } else if (got.code) {
      waiting = [...waiting, { id: r.id, code: got.code, rows: got.rows, day: today }];
      await writeJson(at("waiting.json"), waiting);
      note(`${r.id}: asked for, ${got.rows} records`);
    } else await file({ id: r.id, day: today, rows: got.rows }, got.file);
    if (problems.length) break; // what is wrong with one file may be wrong with all
  }

  if (problems.length) fail(problems.slice(0, 3).join("; "));
  const left = only.length ? 0 : due(await newest(saved, today), today).length - waiting.length;
  if (waiting.length || left > 0) return `WAITING (${filed} filed; ${waiting.length} being made; ${Math.max(left, 0)} still to ask for)`;
  return filed ? `OK (${filed} filed)` : "none due";
}

export async function main(argv, { today = newYork(), fetch, wait, note = (s) => process.stderr.write(`${s}\n`) } = {}) {
  let lock;
  try {
    const { positionals, values: v } = parseArgs({ args: argv, allowPositionals: true, options: { only: { type: "string", multiple: true, default: [] }, max: { type: "string", default: "40" } } });
    if (positionals.length !== 2 || !/^[1-9]\d*$/.test(v.max)) fail("use it as feeds.mjs SAVED WORK [--only ID]... [--max N]");
    const [saved, work] = positionals.map((p) => resolve(p));
    await mkdir(work, { recursive: true });
    const stopped = join(work, "stopped.json");
    const before = await readJson(stopped);
    if (before) return `STOPPED (since ${before.at} - ${plain(before.why)} - a person must look and move stopped.json away)`;
    await mkdir(join(work, ".running")).catch((e) => fail(e.code === "EEXIST" ? `another run is going or was killed: look at ${join(work, ".running")}` : e.message));
    lock = join(work, ".running");
    const { version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    const site = client({ fetch, wait, agent: `betanyc-checkbook-mcp/${version} (github.com/BetaNYC/nyc-checkbook-mcp)` });
    try {
      return await run({ saved, work, only: v.only, max: Number(v.max), today, site, note });
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      const mark = lock;
      lock = undefined; // if the note cannot be written, .running stays and keeps the next run from sending
      await writeJson(stopped, { at: new Date().toISOString(), why: e.message });
      lock = mark;
      return `STOPPED (${plain(e.message)} - nothing more is sent until a person has looked)`;
    }
  } catch (e) {
    return `FAIL (${plain(String(e?.message ?? e))})`;
  } finally {
    if (lock) await rmdir(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const line = await main(process.argv.slice(2));
  console.log(`checkbook feeds: ${line}`);
  if (/^(FAIL|STOPPED)/.test(line)) process.exitCode = 1;
}
