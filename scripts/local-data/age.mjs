// The outside alarm for the weekly refresh (#93): are the data files people can download now too old?
//
//   node scripts/local-data/age.mjs
//
// It reads the newest data release on GitHub and looks at the day each table was downloaded, not at the day of the
// release: one with only a new yearly payroll is new, and its weekly tables can still be old. It also looks whether
// every file is still there, with the right size and SHA-256. It downloads no data file and changes nothing.
// .github/workflows/data-age.yml runs it every day, away from the Mac that does the refresh. Needs npm ci and npm run build.
//
// The last line on stdout is "checkbook data age: OK (...)", or "LATE" or "FAIL" with exit code 1.
// ponytail: one day for each table, that of its newest download, is all the manifest has. When only some of a table's
// years were missed, `refresh.mjs check` on the Mac sees it and this does not. To see it here, put each request's day in the manifest.
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { newYork } from "./refresh.mjs";
import { assetsOf, hasAsset, manifestText, newestTag, OPTIONAL, readManifest, serverTables } from "./release.mjs";

/** A week, and two days for the refresh to finish. */
export const MOST_DAYS = 9;

/** The result line's text. Throws, with `late` when the only trouble is the age. `waits` are the pauses before a second and a third try. */
export async function age({ today = newYork(), waits } = {}) {
  const server = await serverTables();
  const tag = await newestTag(waits);
  if (!tag) throw new Error("no data release was found on GitHub");
  const release = readManifest(await manifestText(tag, waits), server, tag);
  const wrong = release.lacks.filter((n) => !OPTIONAL.includes(n)).map((n) => `${n} is not in the release`);
  const late = [];
  const assets = new Map();
  for (const t of release.tables) {
    if (!assets.has(t.release)) assets.set(t.release, await assetsOf(t.release, waits));
    if (!hasAsset(assets.get(t.release), t.asset, t.bytes, t.table.sha256)) wrong.push(`${t.release} does not have ${t.asset} as it should be`);
    if (OPTIONAL.includes(t.name)) continue; // once a year, by hand
    const day = server.lastDownload(t.table);
    const days = Math.round((Date.parse(today) - Date.parse(day)) / 86_400_000);
    if (days > MOST_DAYS) late.push(`${t.name} is from ${day}, ${days} days ago`);
  }
  if (wrong.length || late.length) throw Object.assign(new Error(`${tag}: ${[...wrong, ...late].join("; ")}`), { late: !wrong.length });
  return `OK (${tag}, ${release.tables.length} tables, none of the weekly ones over ${MOST_DAYS} days old)`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  try {
    console.log(`checkbook data age: ${await age()}`);
  } catch (e) {
    console.log(`checkbook data age: ${e.late ? "LATE" : "FAIL"} (${e.message})`);
    process.exitCode = 1;
  }
}
