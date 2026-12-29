// #91: publishing the data files as a release, and pulling them onto a server. No network: GitHub is a stub.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OTHER_COPIES } from "../dist/copy-answers.js";
import { failure, pull } from "../scripts/local-data/pull.mjs";
import { compareTags, isTag, readManifest, REPO, serverTables } from "../scripts/local-data/release.mjs";
import { build, newDir, removeDir, ROWS, row } from "./helpers/local-data.mjs";
import { buildBudgets, buildContracts, buildOtherSpending, buildPayroll, withCopies } from "./helpers/local-tables.mjs";

const script = (name) => fileURLToPath(new URL(`../scripts/local-data/${name}`, import.meta.url));
const run = (name, ...args) => spawnSync(process.execPath, [script(name), ...args], { encoding: "utf8" });
const readJson = (...path) => JSON.parse(readFileSync(join(...path), "utf8"));
const FIRST = "data-2026-12-20";
const SECOND = "data-2026-12-21";
const TABLES = 11;

let work, one, two; // the folder of everything; then two builds, the second with other spending, each with its manifest
before(() => {
  work = newDir();
  one = join(work, "one");
  two = join(work, "two");
  mkdirSync(one);
  build(one);
  buildContracts(one);
  buildBudgets(one);
  buildOtherSpending(one);
  cpSync(one, two, { recursive: true });
  let r = run("publish.mjs", one, "--previous", "none", "--out", one);
  assert.equal(r.status, 0, r.stderr);
  build(two, { rows: [...ROWS, row({ "Payee Name": "NEWER INC" })], date: "2026-12-21" });
  r = run("publish.mjs", two, "--previous", join(one, "manifest.json"), "--out", two);
  assert.equal(r.status, 0, r.stderr);
});
after(() => removeDir(work));

const manifestOf = (dir) => readJson(dir, "manifest.json");
const listed = (tag, o = {}) => ({ tag_name: tag, draft: false, prerelease: false, ...o });
/** A stub of GitHub. `releases` is tag → {files: name → Buffer or a function giving a Response, ...what the list says}. */
async function onGitHub(releases, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(url.replace(`https://github.com/${REPO}/releases/download/`, ""));
    const list = /^https:\/\/api\.github\.com\/repos\/BetaNYC\/nyc-checkbook-mcp\/releases\?per_page=100&page=(\d+)$/.exec(url);
    if (list) {
      const all = [listed("v1.10.0"), ...Object.entries(releases).map(([tag, { files, ...o }]) => listed(tag, o))];
      return Response.json(all.slice((list[1] - 1) * 100, list[1] * 100));
    }
    const [tag, name] = calls.at(-1).split("/");
    const file = releases[tag]?.files[name];
    return typeof file === "function" ? file() : file ? new Response(file) : new Response("no", { status: 404 });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}
/** The release a dry run of publish.mjs would make of `dir`. */
function releaseOf(dir, change = (m) => m) {
  const m = change(manifestOf(dir));
  const files = { "manifest.json": Buffer.from(`${JSON.stringify(m, null, 2)}\n`) };
  for (const [name, t] of Object.entries(m.tables)) if (t.release === m.release) files[t.asset] = readFileSync(join(dir, name, t.current.file));
  return { files };
}
const both = () => ({ [FIRST]: releaseOf(one), [SECOND]: releaseOf(two) });
const quiet = async (fn) => {
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    return await fn();
  } finally {
    process.stderr.write = write;
  }
};
/** The words after "checkbook copies: ". */
const pulled = (dataDir, o = {}) => quiet(() => pull({ dataDir, waits: [0, 0], ...o }).catch(failure));
const data = (calls) => calls.filter((c) => c.endsWith(".parquet"));
/** Every file under a folder and what is in it. */
const snapshot = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath ?? f.path, f.name)).sort().map((f) => [f.slice(dir.length), readFileSync(f, "base64")]));
async function inFolder(fn) {
  const d = newDir();
  try {
    return await fn(join(d, "data"));
  } finally {
    removeDir(d);
  }
}

test("release names: real days, and a second one of a day comes after the first", () => {
  for (const s of [FIRST, `${FIRST}.2`, `${FIRST}.12`]) assert.ok(isTag(s), s);
  for (const s of ["data-2026-02-30", "data-2026-12-20.1", "data-2026-12-20.02", "v1.10.0", "data-2026-12-20/../x", "", null]) assert.equal(isTag(s), false, String(s));
  assert.deepEqual([`${FIRST}.10`, SECOND, `${FIRST}.2`, FIRST].sort(compareTags), [FIRST, `${FIRST}.2`, `${FIRST}.10`, SECOND]);
});

test("the scripts know the tables the server knows", async () => {
  assert.deepEqual([...(await serverTables()).specs.keys()].sort(), ["spending", ...OTHER_COPIES.map((t) => t.spec.name)].sort());
});

test("publish.mjs, dry: the manifest says all of each table, and a file that did not change stays where it is", () => {
  const [a, b] = [manifestOf(one), manifestOf(two)];
  assert.equal(a.release, FIRST);
  assert.equal(a.code_version, "1.10.0");
  assert.match(a.source.changes, /BetaNYC modified/);
  assert.equal(Object.keys(a.tables).length, TABLES);
  for (const [name, t] of Object.entries(a.tables)) {
    assert.deepEqual(t.current, readJson(one, name, "current.json"));
    assert.equal(t.bytes, statSync(join(one, name, t.asset)).size);
    assert.equal(t.release, FIRST);
  }
  assert.equal(a.tables.spending.columns.check_amount, "DECIMAL(18,2)");
  assert.equal(b.release, SECOND);
  assert.deepEqual(Object.entries(b.tables).filter(([, t]) => t.release === SECOND).map(([n]) => n), ["spending"]);
  const notes = readFileSync(join(two, "notes.md"), "utf8");
  assert.match(notes, /Checkbook NYC.*New York City Comptroller.*BetaNYC modified the data/s);
  assert.match(notes, /\| budget \| 8 \| 2026-12-20 \| .* \| not changed: in data-2026-12-20 \|/);
  const r = run("publish.mjs", two, "--previous", join(one, "manifest.json"), "--out", two);
  assert.match(r.stdout, /1 of 11 files to upload/);
  assert.match(r.stdout, /Dry run: nothing was sent\. With --publish it runs:\n {2}gh release create data-2026-12-21 .*--latest=false/);
});

test("publish.mjs stops: a table is missing or damaged, nothing changed, or the name is not after the last one", () =>
  inFolder((d) => {
    const why = (dir, ...args) => {
      const r = run("publish.mjs", dir, "--out", join(work, "out"), ...args);
      assert.equal(r.status, 1);
      return r.stderr;
    };
    const last = join(one, "manifest.json");
    assert.match(why(one, "--previous", last), /data-2026-12-20 is not after the last release/);
    assert.match(why(one, "--previous", last, "--release", `${FIRST}.2`), /nothing changed since/);
    assert.match(why(one, "--previous", join(two, "manifest.json"), "--release", "data-2026-12-22"), /spending was downloaded on 2026-12-20, before the last release's/);
    cpSync(one, d, { recursive: true });
    const { file } = readJson(d, "budget", "current.json");
    appendFileSync(join(d, "budget", file), "x");
    assert.match(why(d, "--previous", "none"), /budget-.* does not match its SHA-256/);
    renameSync(join(d, "budget"), join(d, "elsewhere"));
    assert.match(why(d, "--previous", "none"), /budget is missing/);
  }));

test("a first pull fills the folder, another user can read it, and the server answers from it", () =>
  inFolder(async (d) => {
    const mask = process.umask(0o077);
    try {
      await onGitHub(both(), async (calls) => {
        assert.equal(await pulled(d), `OK (${SECOND}, 11 tables)`);
        assert.equal(data(calls).length, TABLES);
        assert.equal(data(calls).filter((c) => c.startsWith(SECOND)).length, 1, "the others come from the release that has them");
        calls.length = 0;
        const now = snapshot(d);
        assert.equal(await pulled(d), `none newer (${SECOND}, 11 tables)`);
        assert.deepEqual(data(calls), []);
        assert.deepEqual(snapshot(d), now);
      });
    } finally {
      process.umask(mask);
    }
    for (const f of ["release.json", "spending/current.json", `spending/${readJson(d, "spending", "current.json").file}`]) assert.equal(statSync(join(d, f)).mode & 0o777, 0o644, f);
    for (const f of ["", "spending"]) assert.equal(statSync(join(d, f)).mode & 0o777, 0o755, f);
    await withCopies(d, async ({ ask, calls }) => {
      assert.equal((await ask("search_spending", { fiscal_year: "2025", payee_name: "newer inc" })).json.total_records, 1);
      assert.equal((await ask("sum_spending", { entity: "nycha" })).error, false);
      assert.equal(calls.length, 0);
    });
  }));

test("a newer release: only what changed is downloaded, and the older file stays and is counted", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const old = readJson(d, "spending", "current.json").file;
    // GitHub's own order, drafts and other names do not matter.
    await onGitHub({ [SECOND]: releaseOf(two), [FIRST]: releaseOf(one), "data-2026-12-25": { files: {}, draft: true }, "data-2026-12-26": { files: {}, prerelease: true }, "data-test": { files: {} } }, async (calls) => {
      assert.match(await pulled(d), /^OK \(data-2026-12-21, 11 tables, 1 changed, 1 old file 0\.1 MB\)$/);
      assert.equal(data(calls).length, 1);
    });
    assert.ok(existsSync(join(d, "spending", old)));
    assert.equal(readJson(d, "release.json").release, SECOND);
  }));

test("the newest data release is found behind a hundred others", () =>
  inFolder((d) => {
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`v0.0.${i}`, { files: {} }]));
    return onGitHub({ ...many, [FIRST]: releaseOf(one) }, async () => assert.match(await pulled(d), /^OK \(data-2026-12-20/));
  }));

test("a download that fails leaves every table as it is, and says why in one line", () =>
  inFolder(async (d) => {
    const name = manifestOf(two).tables.spending.asset;
    const good = readFileSync(join(two, "spending", name));
    const wrong = Buffer.from(good);
    wrong[100] ^= 1;
    const cut = () => new Response(new ReadableStream({ start: (c) => (c.enqueue(good.subarray(0, 1000)), c.error(new Error("cut"))) }));
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const was = snapshot(d);
    for (const [file, why, tries] of [
      [good.subarray(0, -1), /has \d+ bytes and should have \d+/, 3],
      [Buffer.concat([good, good]), /is larger than its manifest says/, 1],
      [wrong, /does not match its SHA-256/, 3],
      [cut, /stopped coming before its end/, 3],
      [() => new Response("secret words", { status: 403 }), /GitHub answered 403/, 1],
      [() => new Response("", { status: 503 }), /GitHub answered 503/, 3],
      [() => { throw new TypeError("fetch failed"); }, /no connection/, 3],
    ]) {
      const releases = both();
      releases[SECOND].files[name] = file;
      await onGitHub(releases, async (calls) => {
        const line = await pulled(d);
        assert.match(line, /^FAIL \([^,():]*; kept the files in use\)$/);
        assert.match(line, why);
        assert.equal(data(calls).length, tries, String(why));
      });
      assert.deepEqual(snapshot(d), was, "nothing changed, and no half file is left");
    }
    // A failure that passes is not one.
    const releases = both();
    let n = 0;
    releases[SECOND].files[name] = () => (n++ ? new Response(good) : cut());
    await onGitHub(releases, async () => assert.match(await pulled(d), /^OK/));
  }));

test("a release this version cannot read is refused before any download", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const was = snapshot(d);
    const change = (fn) => (m) => (fn(m.tables, m), (m.code_version = "1.11.0"), m);
    for (const [fn, why] of [
      [(t) => (t["spending-nycha"].current.edition = 3), /spending-nycha is edition 3 and this version reads edition 2 - it was made for version 1\.11\.0/],
      [(t) => delete t["contracts-nycha"].current.edition, /contracts-nycha is edition 1 and this version reads edition 2/],
      [(t) => delete t.spending.columns.payee_name, /spending lacks payee_name VARCHAR - it was made for version 1\.11\.0/],
      [(t) => (t.spending.columns.check_amount = "DOUBLE"), /spending lacks check_amount DECIMAL 18 2/],
      [(t) => (t.spending.current.file = "../../x.parquet"), /file name does not match/],
      [(t) => (t.spending.asset = "../x"), /no usable file name for spending/],
      [(t) => (t.spending.asset = t.budget.asset), /no usable file name for spending/],
      [(t) => (t.spending.release = "v1.0.0"), /no usable release for spending/],
      [(t) => (t.budget.release = "data-2026-12-30"), /no usable release for budget/],
      [(t) => (t.spending.bytes = 0), /no usable size for spending/],
      [(t) => (t.spending.bytes = 9e15), /the disk has .* free and this needs/],
      [(_, m) => (m.release = "data-2026-12-22"), /for another release/],
      [(_, m) => (m.format = "x"), /is not betanyc-data-release\/1/],
    ]) {
      const next = releaseOf(two);
      next.files["manifest.json"] = Buffer.from(JSON.stringify(change(fn)(manifestOf(two))));
      await onGitHub({ [FIRST]: releaseOf(one), [SECOND]: next }, async (calls) => {
        const line = await pulled(d);
        assert.match(line, why);
        assert.match(line, /^FAIL \([^,():]*; kept the files in use\)$/);
        assert.deepEqual(data(calls), []);
      });
      assert.deepEqual(snapshot(d), was);
    }
    await onGitHub({}, async () => assert.match(await pulled(d), /^FAIL \(no data release was found on GitHub; /));
  }));

test("a table this version does not know is left out, and one the release lacks is named", () =>
  inFolder((d) =>
    onGitHub({ [FIRST]: releaseOf(one, (m) => ((m.tables.payroll = { ...m.tables.budget, release: "data-2026-12-19" }), delete m.tables["budget-nycha"], m)) }, async () => {
      assert.equal(await pulled(d), `OK (${FIRST}, 10 tables, none for budget-nycha)`);
      assert.equal(existsSync(join(d, "payroll")), false);
    })
  ));

test("the yearly payroll: carried on by a release whose folder lacks it, pulled, and left out by a version that does not know it", async () => {
  const [with1, without2, old3] = ["p1", "p2", "p3"].map((x) => join(work, x));
  cpSync(one, with1, { recursive: true });
  buildPayroll(with1);
  let r = run("publish.mjs", with1, "--previous", "none", "--out", with1);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /12 of 12 files to upload/);
  const first = manifestOf(with1);
  const payroll = first.tables["payroll-annual"];
  assert.deepEqual([payroll.source.publisher, payroll.source.url], ["Office of Payroll Administration (OPA)", "https://data.cityofnewyork.us/d/k397-673e"]);
  assert.match(readFileSync(join(with1, "notes.md"), "utf8"), /One table is not from Checkbook NYC: \[Citywide Payroll Data/);
  // The next week's folder has no payroll, or an older one.
  cpSync(two, without2, { recursive: true });
  cpSync(two, old3, { recursive: true });
  buildPayroll(old3, { date: "2026-12-01" });
  for (const d of [without2, old3]) {
    r = run("publish.mjs", d, "--previous", join(with1, "manifest.json"), "--out", d);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(manifestOf(d).tables["payroll-annual"], payroll);
    assert.match(r.stdout, /1 of 12 files to upload/);
  }
  const releases = { [FIRST]: releaseOf(with1), [SECOND]: releaseOf(without2) };
  await inFolder((d) =>
    onGitHub(releases, async (calls) => {
      assert.equal(await pulled(d), `OK (${SECOND}, 12 tables)`);
      assert.ok(calls.includes(`${FIRST}/${payroll.asset}`));
    }));
  // 1.10.0 has the same readManifest and no such table.
  const server = await serverTables();
  const specs = new Map([...server.specs].filter(([name]) => name !== "payroll-annual"));
  const read = readManifest(readFileSync(join(without2, "manifest.json"), "utf8"), { ...server, specs }, SECOND);
  assert.deepEqual([read.unknown, read.tables.length, read.lacks], [["payroll-annual"], 11, []]);
});

test("a person who goes back to an older file is not overruled until a newer release comes", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const earlier = readFileSync(join(d, "spending", "current.json"));
    await onGitHub(both(), async () => {
      await pulled(d);
      writeFileSync(join(d, "spending", "current.json"), earlier);
      assert.match(await pulled(d), /^none newer \(data-2026-12-21, 11 tables, kept spending, 1 old file/);
      assert.deepEqual(readFileSync(join(d, "spending", "current.json")), earlier);
      // Put back by a person whose files are closed to others: the server must be able to read it.
      chmodSync(join(d, "spending", "current.json"), 0o600);
      await pulled(d);
      assert.equal(statSync(join(d, "spending", "current.json")).mode & 0o777, 0o644);
    });
    const third = releaseOf(two, (m) => ((m.release = "data-2026-12-22"), m));
    await onGitHub({ ...both(), "data-2026-12-22": third }, async (calls) => {
      assert.match(await pulled(d), /^OK \(data-2026-12-22, 11 tables, 1 changed/);
      assert.deepEqual(data(calls), [], "the file is here already");
    });
  }));

test("a file built here later than the release's stays", () =>
  inFolder(async (d) => {
    cpSync(two, d, { recursive: true });
    await onGitHub({ [FIRST]: releaseOf(one) }, async () => assert.match(await pulled(d), /^none newer \(data-2026-12-20, 11 tables, kept spending/));
    assert.equal(readJson(d, "spending", "current.json").data_date, "2026-12-21");
  }));

test("a damaged or missing file is fetched again, and the damaged one is renamed, not deleted", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, async (calls) => {
      await pulled(d);
      const path = join(d, "budget", readJson(d, "budget", "current.json").file);
      const good = readFileSync(path);
      writeFileSync(path, "broken");
      calls.length = 0;
      assert.match(await pulled(d), /^OK \(data-2026-12-20, 11 tables, 1 changed, 1 old file/);
      assert.equal(data(calls).length, 1);
      assert.deepEqual(readFileSync(path), good);
      const aside = readdirSync(join(d, "budget")).find((f) => f.includes(".bad-"));
      assert.equal(readFileSync(join(d, "budget", aside), "utf8"), "broken");
      writeFileSync(join(d, "budget", "current.json"), "{");
      assert.match(await pulled(d), /^OK \(data-2026-12-20, 11 tables, 1 changed/);
    });
  }));

test("every run checks the files in use; one that cannot be repaired is a FAIL with the table's name", () =>
  inFolder(async (d) => {
    await onGitHub(both(), () => pulled(d));
    const was = snapshot(d);
    const fileOf = (name) => join(d, name, readJson(one, name, "current.json").file);
    const offline = (fn) => onGitHub({}, () => ((globalThis.fetch = async () => { throw new TypeError("fetch failed"); }), fn()));
    const breaks = {
      "a flipped byte": () => { const b = readFileSync(fileOf("revenue")); b[100] ^= 1; writeFileSync(fileOf("revenue"), b); },
      "no file": () => renameSync(fileOf("revenue"), join(d, "revenue", "moved")),
      "no current.json": () => renameSync(join(d, "revenue", "current.json"), join(d, "revenue", "moved")),
      "half a current.json": () => writeFileSync(join(d, "revenue", "current.json"), "{"),
      "no folder": () => renameSync(join(d, "revenue"), join(d, "moved")),
      "a file that is a folder": () => (renameSync(fileOf("revenue"), join(d, "revenue", "moved")), mkdirSync(fileOf("revenue"))),
    };
    for (const [what, damage] of Object.entries(breaks)) {
      damage();
      await offline(async () => assert.match(await pulled(d), /^FAIL \([^,():]*no connection; revenue missing or damaged\)$/, what));
      // A release without the table cannot repair it either, and says so.
      const lacks = releaseOf(two, (m) => (delete m.tables.revenue, m));
      await onGitHub({ ...both(), [SECOND]: lacks }, async () => assert.equal(await pulled(d), "FAIL (the release has no file to repair it with; revenue missing or damaged)", what));
      await onGitHub(both(), async (calls) => {
        assert.match(await pulled(d), /^OK \(data-2026-12-21, 11 tables, 1 changed/, what);
        assert.ok(data(calls).length <= 1, what);
        assert.match(await pulled(d), /^none newer/, what);
      });
      const now = snapshot(d);
      for (const f of Object.keys(was)) if (f !== "/release.json") assert.equal(now[f], was[f], `${what}: ${f}`);
    }
    await offline(async () => assert.match(await pulled(d), /; kept the files in use\)$/, "all in order"));
  }));

test("an older file a person went back to is checked too: kept when good, the release's when damaged", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const earlier = readFileSync(join(d, "spending", "current.json"));
    await onGitHub(both(), async () => {
      await pulled(d);
      writeFileSync(join(d, "spending", "current.json"), earlier);
      assert.match(await pulled(d), /^none newer \(.*kept spending/);
      writeFileSync(join(d, "spending", JSON.parse(earlier).file), "broken");
      assert.match(await pulled(d), /^OK \(.*1 changed/);
      assert.equal(readJson(d, "spending", "current.json").file, manifestOf(two).tables.spending.current.file);
    });
  }));

test("one table repaired and another not: only the other is named", () =>
  inFolder(async (d) => {
    await onGitHub(both(), () => pulled(d));
    const m = manifestOf(one).tables;
    for (const name of ["budget", "revenue"]) writeFileSync(join(d, name, m[name].current.file), "broken");
    const releases = both();
    const [first, second] = Object.keys(m).filter((n) => n === "budget" || n === "revenue"); // the order they are fetched in
    delete releases[FIRST].files[m[second].asset];
    await onGitHub(releases, async () => assert.ok((await pulled(d)).endsWith(`; ${second} missing or damaged)`)));
    // A file that is good again does not help a table whose current.json is wrong.
    const pointer = readJson(d, first, "current.json");
    pointer.sha256 = pointer.sha256.slice(0, -4) + (pointer.sha256.endsWith("0000") ? "1111" : "0000");
    writeFileSync(join(d, first, "current.json"), JSON.stringify(pointer));
    writeFileSync(join(d, first, m[first].current.file), "broken");
    await onGitHub(releases, async () => {
      const line = await pulled(d);
      for (const name of [first, second]) assert.ok(line.split(";")[1].includes(name), line);
    });
    assert.deepEqual(readFileSync(join(d, first, m[first].current.file)), readFileSync(join(one, first, m[first].current.file)));
  }));

test("the same content downloaded on a later day is not downloaded again", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const later = releaseOf(one, (m) => {
      m.release = SECOND;
      for (const t of Object.values(m.tables)) t.release = FIRST;
      const c = m.tables.budget.current;
      c.data_date = SECOND.slice(5);
      c.file = c.file.replace(FIRST.slice(5), SECOND.slice(5));
      return m;
    });
    // The helper reads files by the new name: only the manifest is needed.
    await onGitHub({ [FIRST]: releaseOf(one), [SECOND]: later }, async (calls) => {
      assert.match(await pulled(d), /^OK \(data-2026-12-21, 11 tables, 1 changed, 1 old file/);
      assert.deepEqual(data(calls), []);
    });
    assert.equal(readJson(d, "budget", "current.json").data_date, "2026-12-21");
  }));

test("--from: a built folder, with or without a manifest; it does not count as a release", () =>
  inFolder(async (d) => {
    assert.equal(await pulled(d, { from: two }), `OK (${SECOND}, 11 tables)`);
    assert.match(await pulled(d, { from: one }), /^OK \(data-2026-12-20, 11 tables, 1 changed/, "a person can go back with it");
    assert.equal(existsSync(join(d, "release.json")), false);
    const plain = `${d}-plain`;
    cpSync(one, plain, { recursive: true, filter: (f) => !f.endsWith("manifest.json") });
    assert.match(await pulled(d, { from: plain }), /^none newer \(from a folder, 11 tables/);
    const nycha = readJson(plain, "budget-nycha", "current.json");
    delete nycha.edition;
    writeFileSync(join(plain, "budget-nycha", "current.json"), JSON.stringify(nycha));
    assert.match(await pulled(d, { from: plain }), /^FAIL \(budget-nycha is edition 1 and this version reads edition 2;/);
    assert.match(await pulled(d, { from: d }), /^FAIL \(--from is the data folder itself;/);
    assert.match(await pulled(d, { from: `${d}-none` }), /^FAIL \(the --from folder is not there;/);
    assert.match(await pulled(join(d, "a", "b")), /^FAIL \(the data folder cannot be made ENOENT;/);
  }));

test("as a program: Node alone is enough, the last line is the result, and only FAIL exits 1", () =>
  inFolder((d) => {
    const clone = `${d}-clone`;
    for (const f of ["dist", "scripts/local-data/pull.mjs", "scripts/local-data/release.mjs", "package.json"]) cpSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), join(clone, f), { recursive: true });
    const go = (...args) => spawnSync(process.execPath, [join(clone, "scripts/local-data/pull.mjs"), ...args], { encoding: "utf8" });
    let r = go(d, "--from", one);
    assert.deepEqual([r.status, r.stdout], [0, `checkbook copies: OK (${FIRST}, 11 tables)\n`]);
    r = go(d, "--from", one);
    assert.deepEqual([r.status, r.stdout], [0, `checkbook copies: none newer (${FIRST}, 11 tables)\n`]);
    for (const args of [[], ["a", "b"], [d, "--nope"], [d, "--from"]]) {
      r = go(...args);
      assert.deepEqual([r.status, r.stdout], [1, "checkbook copies: FAIL (use it as pull.mjs DATA_DIR [--from DIR]; kept the files in use)\n"]);
    }
    renameSync(join(clone, "dist"), join(clone, "gone"));
    r = go(d, "--from", one);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^checkbook copies: FAIL \(the server is not built - run npm install and npm run build/);
  }));

test("a switch that stops half way says how far it came", { skip: process.getuid?.() === 0 }, () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    // Both files are here already, and one folder cannot be written.
    const next = releaseOf(two, (m) => ((m.tables.budget.current.downloads = 5), m));
    await onGitHub({ [FIRST]: releaseOf(one), [SECOND]: next }, async () => {
      chmodSync(join(d, "budget"), 0o555);
      try {
        assert.match(await pulled(d), /^FAIL \(.*; 1 of 2 tables switched\)$/);
      } finally {
        chmodSync(join(d, "budget"), 0o755);
      }
      assert.match(await pulled(d), /^OK \(data-2026-12-21, 11 tables, 1 changed/, "the next run finishes it");
    });
  }));

/** publish.mjs with a stub of GitHub: `site` is URL → text, and anything else is a 404. */
function publishOn(site, dir, ...args) {
  const at = join(work, "site.json");
  writeFileSync(at, JSON.stringify(site));
  const stub = `import { readFileSync } from "node:fs"; const site = JSON.parse(readFileSync(${JSON.stringify(at)}, "utf8")); globalThis.fetch = async (u) => new Response(site[u] ?? "", { status: site[u] === undefined ? 404 : 200 });`;
  return spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, script("publish.mjs"), dir, ...args], { encoding: "utf8" });
}
const API = `https://api.github.com/repos/${REPO}/releases`;
const siteOf = (dir, assets) => ({
  [`${API}?per_page=100&page=1`]: JSON.stringify([listed(manifestOf(dir).release)]),
  [`https://github.com/${REPO}/releases/download/${manifestOf(dir).release}/manifest.json`]: JSON.stringify(manifestOf(dir)),
  [`${API}/tags/${manifestOf(dir).release}`]: JSON.stringify({ assets }),
});
const assetsIn = (dir) => Object.values(manifestOf(dir).tables).map((t) => ({ name: t.asset, size: t.bytes, digest: `sha256:${t.current.sha256}` }));

test("publish.mjs asks GitHub for the files it does not upload, and uploads again one that is gone or different", () =>
  inFolder((out) => {
    let r = publishOn(siteOf(one, assetsIn(one)), two, "--out", out);
    assert.match(r.stdout, /The last release is data-2026-12-20\.\ndata-2026-12-21: 1 of 11 files/, r.stderr);
    const budget = manifestOf(one).tables.budget.asset;
    const assets = assetsIn(one).filter((a) => a.name !== budget).map((a) => (a.name.startsWith("revenue-2") ? { ...a, digest: `sha256:${"0".repeat(64)}` } : a));
    r = publishOn(siteOf(one, assets), two, "--out", out);
    assert.match(r.stdout, /3 of 11 files/, r.stderr);
    assert.deepEqual(Object.entries(manifestOf(out).tables).filter(([, t]) => t.release === SECOND).map(([n]) => n).sort(), ["budget", "revenue", "spending"]);
  }));

test("the same content downloaded on a later day can be published, without a file, and pulled", () =>
  inFolder(async (d) => {
    const later = `${d}-later`;
    cpSync(one, later, { recursive: true });
    build(later, { date: "2026-12-21" });
    const r = run("publish.mjs", later, "--previous", join(one, "manifest.json"), "--out", later);
    assert.match(r.stdout, /data-2026-12-21: 0 of 11 files to upload/, r.stderr);
    assert.equal(manifestOf(later).tables.spending.current.data_date, "2026-12-21");
    await onGitHub({ [FIRST]: releaseOf(one), [SECOND]: releaseOf(later) }, async (calls) => {
      assert.equal(await pulled(d), `OK (${SECOND}, 11 tables)`);
      assert.equal(data(calls).length, TABLES);
    });
    assert.equal(readJson(d, "spending", "current.json").data_date, "2026-12-21");
  }));

test("a file in use stays where it is until a good one is there, whatever the manifest says", () =>
  inFolder(async (d) => {
    await onGitHub({ [FIRST]: releaseOf(one) }, () => pulled(d));
    const spending = join(d, "spending", readJson(d, "spending", "current.json").file);
    // A manifest with the wrong size: the file here has the right SHA-256, so it is good.
    const next = releaseOf(one, (m) => ((m.release = SECOND), (m.tables.spending.current.downloads = 9), m.tables.spending.bytes++, m));
    await onGitHub({ [FIRST]: releaseOf(one), [SECOND]: next }, async (calls) => {
      assert.match(await pulled(d), /^OK/);
      assert.deepEqual(data(calls), []);
    });
    // A damaged one that cannot be fetched keeps its name.
    writeFileSync(spending, "broken");
    const gone = releaseOf(one);
    delete gone.files[manifestOf(one).tables.spending.asset];
    await onGitHub({ [FIRST]: gone }, async () => assert.match(await pulled(d), /^FAIL \(.*GitHub answered 404/));
    assert.equal(readFileSync(spending, "utf8"), "broken");
    assert.equal(readdirSync(join(d, "spending")).length, 2);
  }));

test("one pull at a time; a lock left by a stopped one does not hold the next", () =>
  inFolder(async (d) => {
    const first = releaseOf(one);
    const name = manifestOf(one).tables.contracts.asset;
    const body = first.files[name];
    let second;
    first.files[name] = async () => ((second ??= await pulled(d)), new Response(body));
    await onGitHub({ [FIRST]: first }, async () => {
      assert.match(await pulled(d), /^OK/);
      assert.match(second, /^FAIL \(another pull is running on this data folder;/);
      assert.equal(existsSync(join(d, ".pull.lock")), false);
      const { pid } = spawnSync(process.execPath, ["-e", "0"]);
      writeFileSync(join(d, ".pull.lock"), JSON.stringify({ pid, host: hostname(), at: Date.now() }));
      assert.match(await pulled(d), /^none newer/);
      assert.equal(existsSync(join(d, ".pull.lock")), false);
      // Several find the same old lock at once: never two at work, and none removes another's.
      for (let i = 0; i < 10; i++) {
        writeFileSync(join(d, ".pull.lock"), JSON.stringify({ pid, host: hostname(), at: Date.now(), id: i }));
        const lines = await Promise.all(Array.from({ length: 5 }, () => pulled(d)));
        assert.ok(lines.some((l) => l.startsWith("none newer")), lines.join("\n"));
        for (const l of lines) assert.match(l, /^none newer|^FAIL \(another pull is running/);
        assert.deepEqual(readdirSync(d).filter((f) => f.startsWith(".pull")), []);
      }
      // One stopped while it took a lock away holds up one run at most.
      writeFileSync(join(d, ".pull.lock"), JSON.stringify({ pid, host: hostname(), at: Date.now() }));
      writeFileSync(join(d, ".pull.lock.turn"), "");
      utimesSync(join(d, ".pull.lock.turn"), 1, 1);
      assert.match(await pulled(d), /^FAIL \(another pull/);
      assert.match(await pulled(d), /^none newer/);
    });
  }));

test("files that were here before are opened to other users; a data folder that cannot be written to changes nothing", { skip: process.getuid?.() === 0 }, () =>
  inFolder(async (d) => {
    cpSync(one, d, { recursive: true });
    const { file } = readJson(d, "budget", "current.json");
    for (const f of [file, "current.json"]) chmodSync(join(d, "budget", f), 0o600);
    chmodSync(join(d, "budget"), 0o700);
    await onGitHub({ [FIRST]: releaseOf(one) }, async () => assert.match(await pulled(d), /^none newer/));
    for (const f of [file, "current.json"]) assert.equal(statSync(join(d, "budget", f)).mode & 0o777, 0o644);
    assert.equal(statSync(join(d, "budget")).mode & 0o777, 0o755);
    const was = snapshot(d);
    chmodSync(d, 0o555);
    try {
      await onGitHub(both(), async () => assert.match(await pulled(d), /^FAIL \(the data folder cannot be written to EACCES; kept the files in use\)$/));
    } finally {
      chmodSync(d, 0o755);
    }
    assert.deepEqual(snapshot(d), was);
  }));

for (const how of ["with an error", "with no error"]) test(`a list or a manifest cut short ${how} is asked for again`, () =>
  inFolder((d) =>
    onGitHub({ [FIRST]: releaseOf(one) }, async (calls) => {
      const whole = globalThis.fetch;
      const seen = new Set();
      globalThis.fetch = async (url) => {
        const res = await whole(url);
        if (url.endsWith(".parquet") || seen.has(url)) return res;
        seen.add(url);
        if (how === "with no error") return new Response((await res.text()).slice(0, -5));
        return new Response(new ReadableStream({ start: (c) => (c.enqueue(Buffer.from("{")), c.error(new Error("cut"))) }));
      };
      assert.match(await pulled(d), /^OK/);
      assert.equal(calls.filter((c) => !c.endsWith(".parquet")).length, 4);
    })
  ));
