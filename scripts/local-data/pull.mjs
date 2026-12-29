// Put BetaNYC's newest data files for Checkbook NYC into a server's data folder (#91).
//
//   node scripts/local-data/pull.mjs DATA_DIR [--from DIR]
//
// Run it from a clone of the version the server runs, after npm run build. It needs Node 18.15 or newer and nothing
// else. It finds the newest data-* release of this repository on GitHub, downloads the files DATA_DIR
// lacks, checks each one's size and SHA-256, and only when all are there points each table's
// current.json at its new file, by a rename. A running server takes them without a restart. If anything
// fails before that, every table keeps the file it has.
//
// Every run first reads all the files in use, also when there is nothing newer: a current.json or a data file
// that is missing or damaged is fetched again. When it cannot be, the result is FAIL with the table's name.
//
// --from takes a folder instead of GitHub: one made by the build scripts (DIR/<table>/current.json), or
// one that also has a manifest.json, as publish.mjs --out writes.
//
// The last line on stdout is the result:
//   checkbook copies: OK (data-2026-12-27, 11 tables)
//   checkbook copies: none newer (data-2026-12-27, 11 tables)
//   checkbook copies: FAIL (why; kept the files in use)      and exit code 1
//   checkbook copies: FAIL (why; budget and spending missing or damaged)      the same
// Everything else is on stderr.
//
// It never deletes a data file. Older ones stay, and the last line gives their number and size. A file with the right
// name and the wrong content gets another name once a good one is there. DATA_DIR/release.json remembers the last release
// put in place: when a person then points current.json back at an older file, the next run leaves it so,
// until a newer release comes.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, link, mkdir, open, readdir, readFile, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assetUrl, compareTags, get, isTag, manifestText, newestTag, OPTIONAL, readCurrent, readManifest, retry, serverTables, sha256Of, size } from "./release.mjs";

const note = (line) => process.stderr.write(`${line}\n`);
const unique = () => `${process.pid}-${Date.now().toString(36)}`;
const missing = (e) => {
  if (e.code === "ENOENT") return undefined;
  throw e;
};
const json = async (path) => {
  const text = await readFile(path, "utf8").catch(missing);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Makes a folder another user can read, whatever the umask is. One that is there stays as it is. */
const openFolder = (dir) =>
  mkdir(dir).then(() => chmod(dir, 0o755), (e) => {
    if (e.code !== "EEXIST") throw e;
  });

/** Writes a file another user can read, in full and on the disk, before it gets its name. On failure
 * the half-written one is removed. `chunks` gives its content; `check` can refuse it. */
async function put(path, chunks, check = () => {}) {
  const temp = join(path, "..", `.pull-${unique()}-${basename(path)}`);
  const file = await open(temp, "wx", 0o644);
  try {
    try {
      for await (const chunk of chunks) {
        for (let at = 0; at < chunk.length; ) at += (await file.write(chunk, at)).bytesWritten;
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await check();
    await chmod(temp, 0o644); // whatever the umask is
    return { temp, commit: () => rename(temp, path) };
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
}
const putText = async (path, text) => (await put(path, [Buffer.from(text)])).commit();

/** The body of a download, stopped when nothing comes for a minute. */
async function* download(url, what, stallMs = 60_000) {
  const stop = new AbortController();
  let timer = setTimeout(() => stop.abort(), stallMs);
  try {
    const res = await get(url, what, stop.signal);
    try {
      for await (const chunk of res.body) {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), stallMs);
        yield chunk;
      }
    } catch {
      throw Object.assign(new Error(`${what} stopped coming before its end`), { again: true });
    }
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/** Lets another user read what is here already. Only when needed: a server drops a file that was touched. */
async function openUp(path, bits) {
  const { mode } = await stat(path);
  if ((mode & bits) !== bits) await chmod(path, (mode & 0o777) | bits);
}

/** One pull at a time in a data folder. Gives the function that ends it. */
async function lock(root) {
  const path = join(root, ".pull.lock");
  const mine = JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now(), id: unique() });
  for (let i = 0; ; i++) {
    try {
      await writeFile(path, mine, { flag: "wx" });
      return async () => {
        if ((await readFile(path, "utf8").catch(missing)) === mine) await rm(path, { force: true });
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw new Error(`the data folder cannot be written to (${e.code})`);
    }
    // Left by one that was killed: its process is gone, or it is from another day.
    const found = await stat(path).catch(missing);
    const held = await json(path);
    if (!i && (!found || held === undefined)) continue; // it is gone by now: nothing to take away
    let running = held?.at > Date.now() - 86_400_000;
    if (running && held.host === hostname()) {
      try {
        process.kill(held.pid, 0);
      } catch (e) {
        running = e.code === "EPERM";
      }
    }
    // A lock without its text yet was made this moment.
    if (held === null && found?.mtimeMs > Date.now() - 60_000) running = true;
    if (running || i) throw new Error("another pull is running on this data folder");
    await takeAway(path, found);
  }
}

/** Removes the lock of a pull that was stopped. Two runs can find it at the same moment, and the second must
 * not remove the first one's new lock: only one at a time gets here, and it looks again before it removes. */
async function takeAway(path, found) {
  const turn = `${path}.turn`;
  try {
    await writeFile(turn, "", { flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    // Left by a run that was stopped right here: the next run can go on.
    if ((await stat(turn).catch(missing))?.mtimeMs < Date.now() - 60_000) await rm(turn, { force: true });
    throw new Error("another pull is running on this data folder");
  }
  try {
    const now = await stat(path).catch(missing);
    if (now?.ino !== found.ino || now.mtimeMs !== found.mtimeMs) throw new Error("another pull is running on this data folder");
    note("The last pull was stopped before its end: going on.");
    await rm(path, { force: true });
  } finally {
    await rm(turn, { force: true });
  }
}

/** Copies `source()` to `path`, if it has the size and SHA-256 the table says. What is at `path` stays until then. */
async function place(path, t, source) {
  const hash = createHash("sha256");
  let bytes = 0;
  async function* counted() {
    for await (const chunk of source()) {
      bytes += chunk.length;
      if (bytes > t.bytes) throw new Error(`${t.asset} is larger than its manifest says`);
      hash.update(chunk);
      yield chunk;
    }
  }
  const { commit } = await put(path, counted(), () => {
    if (bytes !== t.bytes) throw Object.assign(new Error(`${t.asset} has ${bytes} bytes and should have ${t.bytes}`), { again: true });
    if (hash.digest("hex") !== t.table.sha256) throw Object.assign(new Error(`${t.asset} does not match its SHA-256`), { again: true });
  });
  // The file that was there is known to be bad. It gets another name, and there is no moment without a file.
  const aside = `${path}.bad-${unique()}`;
  await link(path, aside).catch((e) => (e.code === "ENOENT" ? undefined : rename(path, aside))); // some disks have no links
  if (await stat(aside).catch(missing)) note(`${basename(path)} had the wrong content: it is now ${basename(aside)}.`);
  await commit();
}

/** Whether a file has this SHA-256. False also when there is none, or the disk cannot read it. */
async function isGood(path, sha256) {
  try {
    return (await stat(path)).isFile() && (await sha256Of(path)) === sha256;
  } catch {
    return false;
  }
}

/** The tables in the data folder, each file read in full: `inUse` has the good ones, and `bad` the others, with
 * what their current.json says. A table that was never here is in neither: `installed` are the ones that were. */
async function filesInUse(server, root, installed) {
  const inUse = new Map();
  const bad = new Map();
  for (const name of server.specs.keys()) {
    const files = await readdir(join(root, name)).catch(missing);
    if (!installed.includes(name) && !files?.some((f) => f === "current.json" || f.endsWith(".parquet"))) continue;
    let table;
    try {
      const current = await json(join(root, name, "current.json"));
      if (!current) throw new Error(`${name}'s current.json is ${current === undefined ? "missing" : "damaged"}`);
      table = readCurrent(server, name, current);
      if (!(await isGood(join(root, name, table.file), table.sha256))) throw new Error(`${table.file} is missing or damaged`);
      inUse.set(name, table);
    } catch (e) {
      note(`Not usable: ${e.message}.`);
      bad.set(name, table);
    }
  }
  return { inUse, bad };
}

/** What a folder made by the build scripts has, as a manifest would say it. */
async function folderTables(server, dir) {
  const tables = [];
  for (const name of server.specs.keys()) {
    const current = await json(join(dir, name, "current.json"));
    if (current === undefined) continue;
    const table = readCurrent(server, name, current);
    const s = await stat(join(dir, name, table.file)).catch(missing);
    if (!s?.isFile()) throw new Error(`${name} has no ${table.file}`);
    tables.push({ name, current, table, bytes: s.size, asset: table.file });
  }
  if (!tables.length) throw new Error("the folder has no table this version reads");
  return { tables, unknown: [], lacks: [...server.specs.keys()].filter((n) => !tables.some((t) => t.name === n)) };
}

/** `waits` are the pauses before a second and a third try. */
export async function pull({ dataDir, from, waits }) {
  const server = await serverTables();
  // Only the last folder is made: a disk that is not mounted must not be filled in its place.
  await openFolder(dataDir).catch((e) => {
    throw new Error(`the data folder cannot be made (${e.code})`);
  });
  const root = await realpath(dataDir);
  if (!(await stat(root)).isDirectory()) throw new Error("the data folder is not a folder");
  const source = from === undefined ? undefined : await realpath(from).catch(() => { throw new Error("the --from folder is not there"); });
  if (source === root) throw new Error("--from is the data folder itself");
  const unlock = await lock(root);
  try {
    const marker = await json(join(root, "release.json"));
    const last = { release: marker?.release, tables: Array.isArray(marker?.tables) ? marker.tables : [] };
    const { inUse, bad } = await filesInUse(server, root, last.tables);
    try {
      return await update(server, root, source, waits, last, inUse, bad);
    } catch (e) {
      throw Object.assign(e, { bad: [...bad.keys()] });
    }
  } finally {
    await unlock();
  }
}

/** `bad` loses a table once it is in order again. */
async function update(server, root, source, waits, last, inUse, bad) {
  // 1. What there is to have.
  let release;
  if (source === undefined) {
    const tag = await newestTag(waits);
    if (!tag) throw new Error("no data release was found on GitHub");
    release = readManifest(await manifestText(tag, waits), server, tag);
  } else {
    const text = await readFile(join(source, "manifest.json"), "utf8").catch(missing);
    if (text !== undefined) release = readManifest(text, server);
    else {
      release = await folderTables(server, source);
      note("No manifest.json in the folder: the columns were not checked. The server checks them before it uses a file.");
    }
  }
  if (release.unknown.length) note(`This version does not read ${release.unknown.join(", ")}: left out.`);
  if (release.lacks.length) note(`The release has no ${release.lacks.join(", ")}.`);

  // 2. What to change. A table in good order stays when it is the release's, when a person went back
  // from this very release, and when it was downloaded from Checkbook NYC later than the release's.
  const seen = source === undefined && isTag(last.release) && compareTags(release.release, last.release) <= 0;
  const todo = [];
  const kept = [];
  for (const t of release.tables) {
    const table = inUse.get(t.name);
    if (table && ["file", "sha256", "rows", "downloads", "dataDateTo"].every((k) => table[k] === t.table[k])) continue;
    if (table && source === undefined && (seen || server.lastDownload(table) > server.lastDownload(t.table))) {
      kept.push(t.name);
      note(`${t.name}: kept ${table.file}, ${seen ? "put back after this release was installed" : "newer than the release's"}.`);
    } else todo.push(t);
  }

  // 3. The files, each checked before it gets its name.
  const files = [];
  for (const t of todo) {
    const path = join(root, t.name, t.table.file);
    if (!(await isGood(path, t.table.sha256))) files.push({ t, path });
  }
  const need = 2 * files.reduce((n, { t }) => n + t.bytes, 0);
  const disk = await statfs(root);
  const free = disk.bavail * disk.bsize;
  if (need > free) throw new Error(`the disk has ${size(free)} free and this needs ${size(need)}`);
  for (const { t, path } of files) {
    const dir = join(root, t.name);
    await openFolder(dir);
    // The same content under an earlier date is here already when only the day of the download changed.
    const same = (await readdir(dir)).filter((f) => f.endsWith(`-${t.table.sha256.slice(0, 8)}.parquet`) && !f.startsWith("."));
    let twin;
    for (const f of same) if (await isGood(join(dir, f), t.table.sha256)) twin = join(dir, f);
    if (twin) await place(path, t, () => createReadStream(twin));
    else if (source === undefined) {
      note(`Downloading ${t.asset} (${size(t.bytes)}) from ${t.release}.`);
      await retry(() => place(path, t, () => download(assetUrl(t.release, t.asset), t.asset)), waits);
    } else {
      let found;
      for (const p of [join(source, t.name, t.table.file), join(source, t.name, t.asset), join(source, t.asset)]) if (!found && (await stat(p).catch(missing))) found = p;
      if (!found) throw new Error(`the folder has no ${t.asset}`);
      await place(path, t, () => createReadStream(found));
    }
    const was = bad.get(t.name);
    if (was?.file === t.table.file && was.sha256 === t.table.sha256) bad.delete(t.name); // its current.json is right
  }

  // Files that were here before can be closed to other users.
  for (const [name, table] of [...inUse, ...todo.map((t) => [t.name, t.table])]) {
    await openUp(join(root, name), 0o555);
    await openUp(join(root, name, table.file), 0o444);
    if (inUse.has(name)) await openUp(join(root, name, "current.json"), 0o444);
  }

  // 4. All the files are there: now the switch, and a note of which release it was.
  let switched = 0;
  try {
    for (const t of todo) {
      await putText(join(root, t.name, "current.json"), `${JSON.stringify(t.current, null, 2)}\n`);
      switched++;
      bad.delete(t.name);
      note(`${t.name}: now ${t.table.file}`);
    }
    // Also the tables that were ever put here, so that one whose whole folder is lost is missed.
    const tables = [...new Set([...last.tables, ...release.tables.map((t) => t.name)])];
    if (source === undefined && (!seen || tables.length > last.tables.length)) {
      await putText(join(root, "release.json"), `${JSON.stringify({ release: seen ? last.release : release.release, tables }, null, 2)}\n`);
    }
  } catch (e) {
    throw Object.assign(e, { switched, of: todo.length });
  }

  if (bad.size) throw Object.assign(new Error("the release has no file to repair it with"), { switched, of: todo.length });

  // 5. What is left lying around, for a person to clean up.
  const old = { n: 0, bytes: 0 };
  for (const name of server.specs.keys()) {
    const used = (await json(join(root, name, "current.json")))?.file;
    for (const f of await readdir(join(root, name)).catch((e) => missing(e) ?? [])) {
      if (f === "current.json" || f === used) continue;
      const s = await stat(join(root, name, f)).catch(missing);
      if (!s?.isFile()) continue;
      old.n++;
      old.bytes += s.size;
    }
  }
  const tables = release.tables.length;
  // One that a release can be without is only in the notes above.
  const lacks = release.lacks.filter((n) => !OPTIONAL.includes(n));
  const parts = [
    release.release ?? "from a folder",
    `${tables} table${tables === 1 ? "" : "s"}`,
    ...(todo.length && todo.length < tables ? [`${todo.length} changed`] : []),
    ...(kept.length ? [`kept ${kept.join(" and ")}`] : []),
    ...(lacks.length ? [`none for ${lacks.join(" and ")}`] : []),
    ...(old.n ? [`${old.n} old file${old.n === 1 ? "" : "s"} ${size(old.bytes)}`] : []),
  ];
  return `${todo.length ? "OK" : "none newer"} (${parts.join(", ")})`;
}

/** One line, with nothing in it that the nightly summary reads as another result. */
export function failure(e) {
  const why = String(e?.message ?? e).split("\n")[0].replaceAll(/[,()]/g, " ").replaceAll(/:\s/g, " - ").replaceAll(/\s+/g, " ").trim().slice(0, 200);
  const state = [...(e?.switched ? [`${e.switched} of ${e.of} tables switched`] : []), ...(e?.bad?.length ? [`${e.bad.join(" and ")} missing or damaged`] : [])];
  return `FAIL (${why}; ${state.join("; ") || "kept the files in use"})`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  try {
    let args;
    try {
      args = parseArgs({ allowPositionals: true, options: { from: { type: "string" } } });
    } catch {
      args = { positionals: [] };
    }
    if (args.positionals.length !== 1 || !args.positionals[0] || args.values.from === "") throw new Error("use it as pull.mjs DATA_DIR [--from DIR]");
    console.log(`checkbook copies: ${await pull({ dataDir: args.positionals[0], from: args.values.from })}`);
  } catch (e) {
    console.log(`checkbook copies: ${failure(e)}`);
    process.exitCode = 1;
  }
}
