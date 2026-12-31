// What publish.mjs and pull.mjs share: the names of the data releases, their manifest, and the tables this
// version of the server reads. Node built-ins only, and the built server (dist/), so that it runs where
// DuckDB is not installed.
//
// A data release is a GitHub release of this repository, tagged data-YYYY-MM-DD (a second one of that day:
// data-YYYY-MM-DD.2). It has manifest.json and the data files that changed. manifest.json is
//   {format, release, code_version, source, tables: {<table>: {current, bytes, columns, release, asset}}}
// where `current` is the table's current.json, `columns` its columns and their types, and `release` and
// `asset` say which release has the file and under which name: an earlier one when the file did not change.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export const REPO = "BetaNYC/nyc-checkbook-mcp";
export const MANIFEST_FORMAT = "betanyc-data-release/1";
/** The oldest version of the server that reads the files built now. Raise it with a table's edition or columns. */
export const READS_FROM = "1.10.0";
/** Tables a release can be without: a person files them by hand, once a year (BY_HAND in requests.mjs). */
export const OPTIONAL = ["payroll-annual"];
const AGENT = { "User-Agent": "nyc-checkbook-mcp-data" };

const TAG = /^data-(\d{4}-\d{2}-\d{2})(?:\.([2-9]|[1-9]\d))?$/;
export const isTag = (s) => typeof s === "string" && TAG.test(s) && new Date(`${s.slice(5, 15)}T00:00:00Z`).toJSON()?.slice(0, 10) === s.slice(5, 15);
/** Below 0 when `a` is the older release. */
export function compareTags(a, b) {
  const [, dayA, nA = "1"] = TAG.exec(a);
  const [, dayB, nB = "1"] = TAG.exec(b);
  return dayA < dayB ? -1 : dayA > dayB ? 1 : Number(nA) - Number(nB);
}

/** The tables this version reads, as the server itself knows them: a map of name to spec, and its own check of current.json. */
export async function serverTables() {
  let parts;
  try {
    parts = await Promise.all(["local-store", "local-spending", "local-contracts", "local-budget", "local-other-spending", "local-payroll"].map((f) => import(new URL(`../../dist/${f}.js`, import.meta.url))));
  } catch (e) {
    throw new Error(`the server is not built: run npm install and npm run build in this clone (${e.code ?? e.name})`);
  }
  const [store, spending, contracts, budget, other, payroll] = parts;
  const specs = [spending.SPENDING_TABLE, ...[...contracts.CONTRACT_TABLES, ...budget.BUDGET_TABLES, ...other.OTHER_SPENDING_TABLES, payroll.ANNUAL_PAYROLL].map((t) => t.spec)];
  return { specs: new Map(specs.map((s) => [s.name, s])), parseCurrent: store.parseCurrent, lastDownload: store.lastDownload };
}

/** One current.json, by the server's own rules, with a plain reason when it was built for another version. */
export function readCurrent(server, name, json, needs) {
  const spec = server.specs.get(name);
  const [has, reads] = [json?.edition ?? 1, spec.edition ?? 1];
  if (has !== reads) throw new Error(`${name} is edition ${String(has)} and this version reads edition ${reads}${needs ? `: it was made for version ${needs}` : ""}`);
  try {
    return server.parseCurrent(JSON.stringify(json), name, undefined, reads);
  } catch (e) {
    throw new Error(`${name}: ${e.message}`);
  }
}

/** What is wrong with a file's columns for this version, or undefined. */
export function wrongColumns(spec, columns) {
  const bad = Object.entries(spec.columns).filter(([c, type]) => !Object.hasOwn(columns, c) || columns[c] !== type);
  return bad.length ? `${spec.name} lacks ${bad.slice(0, 3).map(([c, type]) => `${c} ${type}`).join(" and ")}` : undefined;
}

const isObject = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

/** manifest.json, checked against this version. Tables this version does not know are left out: `unknown`.
 * Throws when it cannot read one of the others. */
export function readManifest(text, server, tag) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("manifest.json is not JSON");
  }
  if (!isObject(j) || j.format !== MANIFEST_FORMAT || !isTag(j.release) || !isObject(j.tables)) throw new Error(`manifest.json is not ${MANIFEST_FORMAT}`);
  if (tag !== undefined && j.release !== tag) throw new Error("manifest.json is for another release");
  const needs = typeof j.code_version === "string" && /^\d+\.\d+\.\d+$/.test(j.code_version) ? j.code_version : undefined;
  const names = Object.keys(j.tables);
  const tables = [];
  for (const name of names.filter((n) => server.specs.has(n))) {
    const t = j.tables[name];
    if (!isObject(t) || !isObject(t.columns)) throw new Error(`manifest.json has no usable ${name}`);
    const table = readCurrent(server, name, t.current, needs);
    const wrong = wrongColumns(server.specs.get(name), t.columns);
    if (wrong) throw new Error(`${wrong}: ${needs ? `it was made for version ${needs}` : "it was made for another version"}`);
    if (!Number.isSafeInteger(t.bytes) || t.bytes <= 0) throw new Error(`manifest.json has no usable size for ${name}`);
    // A release never points at a later one, and a file's name says what is in it.
    if (!isTag(t.release) || compareTags(t.release, j.release) > 0) throw new Error(`manifest.json has no usable release for ${name}`);
    if (typeof t.asset !== "string" || !/^[a-z-]+-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.parquet$/.test(t.asset) || !t.asset.startsWith(`${name}-2`) || !t.asset.endsWith(`-${table.sha256.slice(0, 8)}.parquet`)) {
      throw new Error(`manifest.json has no usable file name for ${name}`);
    }
    tables.push({ name, current: t.current, table, bytes: t.bytes, release: t.release, asset: t.asset });
  }
  if (!tables.length) throw new Error("manifest.json has none of the tables this version reads");
  return { release: j.release, needs, tables, unknown: names.filter((n) => !server.specs.has(n)), lacks: [...server.specs.keys()].filter((n) => !names.includes(n)) };
}

export const assetUrl = (tag, name) => `https://github.com/${REPO}/releases/download/${tag}/${name}`;

/** A GET that must answer 200. What the site wrote is never repeated: only the number. */
export async function get(url, what, signal = AbortSignal.timeout(60_000), headers = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { ...AGENT, ...headers }, signal });
  } catch (e) {
    throw Object.assign(new Error(`${what} could not be downloaded: ${e.name === "TimeoutError" ? "no answer in time" : "no connection"}`), { again: true });
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`${what} could not be downloaded: GitHub answered ${res.status}`), { again: res.status >= 500, status: res.status });
  }
  return res;
}

/** The same, with its whole text, which is JSON: an answer cut short can be asked for again too. */
export async function getText(url, what, headers) {
  const res = await get(url, what, undefined, headers);
  let text;
  try {
    text = await res.text();
  } catch {
    throw Object.assign(new Error(`${what} stopped coming before its end`), { again: true });
  }
  try {
    JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`${what} is not whole JSON`), { again: true });
  }
  return text;
}

/** Runs `job` up to three times, when it failed in a way that can pass. */
export async function retry(job, waits = [2_000, 10_000]) {
  for (let i = 0; ; i++) {
    try {
      return await job();
    } catch (e) {
      if (!e.again || i >= waits.length) throw e;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** Only the daily check on GitHub's own machines sets this: they share addresses, and without a token GitHub limits each address. */
const token = process.env.CHECKBOOK_DATA_GITHUB_TOKEN;
const HEADERS = { Accept: "application/vnd.github+json", ...(token && { Authorization: `Bearer ${token}` }) };
const api = (path, what, waits) => retry(() => getText(`https://api.github.com/repos/${REPO}/${path}`, what, HEADERS), waits);
/** What one release has: name → {size, digest}. Undefined when there is no such release. */
export async function assetsOf(tag, waits) {
  try {
    const { assets } = JSON.parse(await api(`releases/tags/${tag}`, `the release ${tag}`, waits));
    return new Map(assets.map((a) => [a.name, a]));
  } catch (e) {
    if (e.status === 404) return undefined;
    throw e;
  }
}
/** Whether a release's list of files has this one, whole. GitHub gives the SHA-256 of newer files only. */
export const hasAsset = (assets, name, bytes, sha256) => {
  const a = assets?.get(name);
  return a?.size === bytes && (!a.digest || a.digest === `sha256:${sha256}`);
};

/** The newest data release's tag, or undefined when there is none. By its name: GitHub sorts by the day of the commit. */
export async function newestTag(waits) {
  let newest;
  for (let page = 1; page <= 20; page++) {
    const list = JSON.parse(await api(`releases?per_page=100&page=${page}`, "the list of releases", waits));
    if (!Array.isArray(list)) throw new Error("GitHub's list of releases is not a list");
    for (const r of list) {
      if (r.draft === false && r.prerelease === false && isTag(r.tag_name) && (!newest || compareTags(r.tag_name, newest) > 0)) newest = r.tag_name;
    }
    if (list.length < 100) return newest;
  }
  throw new Error("GitHub's list of releases does not end");
}
export const manifestText = (tag, waits) => retry(() => getText(assetUrl(tag, "manifest.json"), `${tag}'s manifest.json`), waits);

export async function sha256Of(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest("hex");
}
export const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(bytes / 1e6, 0.1).toFixed(bytes >= 1e7 ? 0 : 1)} MB`);
