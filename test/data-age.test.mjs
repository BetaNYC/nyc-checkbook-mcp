// #93: the alarm for old data files. No network: GitHub is a stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { age } from "../scripts/local-data/age.mjs";
import { MANIFEST_FORMAT, OPTIONAL, serverTables } from "../scripts/local-data/release.mjs";

const server = await serverTables();
const SHA = "ab".repeat(32);
const WEEKLY = "data-2026-12-07";
const PAYROLL = "data-2026-12-14";

/** A release of `tag` whose files are all in WEEKLY but payroll's. `days` gives a table another day: [from, to]. */
function github({ tag = PAYROLL, days = {}, without = [], change = () => {} } = {}) {
  const tables = {};
  const releases = { [WEEKLY]: [], [PAYROLL]: [] };
  for (const [name, spec] of server.specs) {
    if (without.includes(name)) continue;
    const release = OPTIONAL.includes(name) ? tag : WEEKLY;
    const [from, to] = days[name] ?? [OPTIONAL.includes(name) ? "2026-01-05" : "2026-12-07"];
    const file = `${name}-${from}-${SHA.slice(0, 8)}.parquet`;
    const current = { format: "betanyc-local-table/1", table: name, file, rows: 1, data_date: from, ...(to && { data_date_to: to }), sha256: SHA, downloads: 1, ...(spec.edition && { edition: spec.edition }) };
    tables[name] = { current, bytes: 10, columns: spec.columns, release, asset: file };
    releases[release].push({ name: file, size: 10, digest: `sha256:${SHA}` });
  }
  change(releases);
  return async (url) => {
    if (url.includes("/releases?")) return Response.json(Object.keys(releases).map((tag_name) => ({ tag_name, draft: false, prerelease: false })));
    if (url.endsWith(`/${tag}/manifest.json`)) return Response.json({ format: MANIFEST_FORMAT, release: tag, code_version: "1.10.0", tables });
    const assets = releases[url.split("/releases/tags/")[1]];
    return assets ? Response.json({ assets }) : new Response("no", { status: 404 });
  };
}
async function check(today, o) {
  const original = globalThis.fetch;
  globalThis.fetch = github(o);
  try {
    return await age({ today, waits: [] });
  } finally {
    globalThis.fetch = original;
  }
}

test("nine days is fine, and the yearly payroll may be older", async () => {
  assert.match(await check("2026-12-16"), /^OK \(data-2026-12-14, 12 tables/);
});

test("a new release with only payroll in it does not hide old weekly tables", async () => {
  // The release is three days old, the weekly tables ten.
  await assert.rejects(check("2026-12-17"), (e) => {
    assert.equal(e.late, true);
    for (const name of server.specs.keys()) assert.equal(e.message.includes(`${name} is from 2026-12-07, 10 days ago`), !OPTIONAL.includes(name), name);
    return true;
  });
});

test("one old table is enough, and a table of several downloads has the day of the newest", async () => {
  const days = Object.fromEntries([...server.specs.keys()].filter((n) => !OPTIONAL.includes(n)).map((n) => [n, ["2026-12-01", "2026-12-14"]]));
  assert.match(await check("2026-12-17", { days }), /^OK/);
  await assert.rejects(check("2026-12-17", { days: { ...days, revenue: ["2026-12-01"] } }), { message: `${PAYROLL}: revenue is from 2026-12-01, 16 days ago`, late: true });
});

test("a file that is gone or changed, a release that is gone, or a weekly table left out fails", async () => {
  const fails = (o, message) => assert.rejects(check("2026-12-08", o), (e) => e.late === false && message.test(e.message));
  await fails({ change: (r) => r[WEEKLY].shift() }, /data-2026-12-07 does not have spending-2026-12-07-abababab\.parquet/);
  await fails({ change: (r) => { r[WEEKLY][0].digest = `sha256:${"0".repeat(64)}`; } }, /does not have spending-/);
  await fails({ change: (r) => { delete r[WEEKLY]; } }, /does not have revenue-2026/);
  await fails({ without: ["budget"] }, /budget is not in the release/);
  assert.match(await check("2026-12-08", { without: OPTIONAL }), /^OK \(data-2026-12-14, 11 tables/);
});
