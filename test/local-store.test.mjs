// #32: the local data store: which files it accepts, how it changes files, and its limits. No network.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalStore, LocalStoreError, parseCurrent } from "../dist/local-store.js";
import { SPENDING_TABLE } from "../dist/local-spending.js";
import { build, newDir, readCurrent, removeDir, ROWS, row, writeCurrent } from "./helpers/local-data.mjs";

let base; // one built copy, copied for each test that changes it
before(() => {
  base = newDir();
  build(base);
});
after(() => removeDir(base));

async function withStore(opts, fn) {
  const dir = opts.dir ?? newDir();
  if (!opts.dir) {
    mkdirSync(join(dir, "spending"));
    for (const f of readdirSync(join(base, "spending"))) copyFileSync(join(base, "spending", f), join(dir, "spending", f));
  }
  const log = [];
  let now = 0;
  const store = new LocalStore(dir, [opts.spec ?? SPENDING_TABLE], { log: (l) => log.push(l), now: () => now, limits: opts.limits });
  try {
    await fn({ store, dir, log, later: () => (now += store.limits.recheckMs) });
  } finally {
    await store.close();
    removeDir(dir);
  }
}
const problem = (p) => (e) => e instanceof LocalStoreError && e.problem === p;
const count = async (store, t) => Number((await store.read(t, [{ sql: "select count(*) n from t" }]))[0][0].n);
/** Runs for minutes unless it is stopped. */
const SLOW = [{ sql: "select sum(a.range * b.range % 7) from range(10000000) a, range(1000000) b" }];
const settle = () => new Promise((r) => setTimeout(r, 20));

test("a good copy opens; its rows and date are the ones in current.json", () =>
  withStore({}, async ({ store, log }) => {
    assert.equal(store.peek("spending"), undefined);
    const t = await store.table("spending");
    assert.equal(t.rows, ROWS.length);
    assert.equal(t.dataDate, "2026-12-20");
    assert.equal(await count(store, t), ROWS.length);
    assert.equal(store.peek("spending"), t);
    assert.match(log[0], /using spending-2026-12-20-/);
  }));

test("parseCurrent refuses anything that is not a plain, complete record", () => {
  const good = readCurrent(base);
  assert.equal(parseCurrent(JSON.stringify(good), "spending").rows, ROWS.length);
  for (const bad of [
    { format: "other/1" }, { table: "budget" }, { file: "../x.parquet" }, { file: "/etc/x.parquet" }, { file: "a/b.parquet" }, { file: ".x.parquet" },
    { file: "x.csv" }, { file: 5 }, { rows: 0 }, { rows: "10" }, { rows: 1.5 }, { data_date: "2026-02-30" }, { data_date: "yesterday" }, { data_date: "2099-12-31" }, { data_date: "2026-12-19" }, { downloads: 0 }, { downloads: undefined }, { sha256: "0".repeat(64) }, { sha256: "abc" }, { sha256: undefined },
  ]) {
    assert.throws(() => parseCurrent(JSON.stringify({ ...good, ...bad }), "spending"), Error, JSON.stringify(bad));
  }
  assert.equal(parseCurrent(JSON.stringify({ ...good, data_date_to: "2026-12-21" }), "spending", new Date("2026-12-22")).dataDateTo, "2026-12-21");
  for (const data_date_to of ["2026-12-20", "2026-12-01", "2026-13-01", "2099-01-01", 5, null]) assert.throws(() => parseCurrent(JSON.stringify({ ...good, data_date_to }), "spending"), /data_date_to/);
  for (const edition of [null, 2, "1"]) assert.throws(() => parseCurrent(JSON.stringify({ ...good, edition }), "spending"), /edition/);
  assert.throws(() => parseCurrent("null", "spending"));
  assert.throws(() => parseCurrent("{", "spending"));
});

test("no folder, no current.json, or no data file: unavailable, never an empty answer", async () => {
  await withStore({ dir: "/nonexistent/ck" }, async ({ store }) => assert.rejects(store.table("spending"), problem("unavailable")));
  await withStore({}, async ({ store, dir }) => {
    rmSync(join(dir, "spending", readCurrent(dir).file));
    await assert.rejects(store.table("spending"), problem("unavailable"));
  });
});

test("a damaged file, a wrong row count or a wrong column is refused", async () => {
  await withStore({}, async ({ store, dir, log }) => {
    appendFileSync(join(dir, "spending", readCurrent(dir).file), "x");
    await assert.rejects(store.table("spending"), problem("unavailable"));
    assert.match(log.join(), /does not match its sha256/);
  });
  await withStore({}, async ({ store, dir, log }) => {
    writeCurrent(dir, { ...readCurrent(dir), rows: 3 });
    await assert.rejects(store.table("spending"), problem("unavailable"));
    assert.match(log.join(), /has 10 rows, not 3/);
  });
  for (const columns of [{ nope: "VARCHAR" }, { check_amount: "DOUBLE" }]) {
    await withStore({ spec: { name: "spending", columns } }, async ({ store, log }) => {
      await assert.rejects(store.table("spending"), problem("unavailable"));
      assert.match(log.join(), /column (nope|check_amount) is/);
    });
  }
});

test("a new copy is taken without a restart, only when due, and a running question keeps its own file", () =>
  withStore({}, async ({ store, dir, later }) => {
    const old = await store.table("spending");
    build(dir, { rows: [...ROWS, row()], date: "2026-12-25" });
    assert.equal(await store.table("spending"), old, "not due yet");
    later();
    assert.equal(await store.table("spending"), old, "answers from the old file while it checks the new one");
    while (store.peek("spending") === old) await settle();
    const next = await store.table("spending");
    assert.equal(next.dataDate, "2026-12-25");
    assert.equal(await count(store, next), ROWS.length + 1);
    assert.equal(await count(store, old), ROWS.length, "the old file still answers");
  }));

test("a bad new copy is refused and the one in use stays; a later good one is taken", () =>
  withStore({}, async ({ store, dir, log, later }) => {
    const old = await store.table("spending");
    const good = build(dir, { rows: [...ROWS, row()], date: "2026-12-25" });
    writeCurrent(dir, { ...good, sha256: "0".repeat(64) });
    for (let i = 0; i < 2; i++) {
      later();
      await store.table("spending");
      while (!log.some((l) => /kept .* refused/.test(l))) await settle();
      await settle();
    }
    assert.equal(store.peek("spending"), old);
    assert.equal(log.filter((l) => /refused/.test(l)).length, 1, "the same problem is logged once");
    writeCurrent(dir, good);
    later();
    await store.table("spending");
    while (store.peek("spending") === old) await settle();
    assert.equal(store.peek("spending").dataDate, "2026-12-25");
  }));

test("a file that goes away while in use is unavailable, and the next question looks again", () =>
  withStore({}, async ({ store, dir }) => {
    const t = await store.table("spending");
    rmSync(join(dir, "spending", t.file));
    await assert.rejects(count(store, t), problem("unavailable"));
    assert.equal(store.peek("spending"), undefined);
    build(dir);
    assert.equal(await count(store, await store.table("spending")), ROWS.length);
  }));

test("two run, the line is capped, and a wait that is too long is 'busy'", () =>
  withStore({ limits: { line: 1, waitMs: 1500 } }, async ({ store }) => {
    const t = await store.table("spending");
    const stop = new AbortController();
    const running = [1, 2].map(() => store.read(t, SLOW, stop.signal));
    const ended = Promise.allSettled(running);
    const waiting = store.read(t, [{ sql: "select 1" }]);
    waiting.catch(() => {});
    const t0 = performance.now();
    await assert.rejects(store.read(t, [{ sql: "select 1" }]), problem("busy"));
    assert.ok(performance.now() - t0 < 500, "over the cap: told at once");
    await assert.rejects(waiting, problem("busy"));
    stop.abort();
    for (const r of await ended) assert.ok(problem("canceled")(r.reason), String(r.reason));
    assert.equal(await count(store, t), ROWS.length, "the lanes are free again");
  }));

test("a canceled question leaves the line, and a finished one hands its lane to the next", () =>
  withStore({ limits: { lanes: 1 } }, async ({ store }) => {
    const t = await store.table("spending");
    const first = new AbortController();
    const second = new AbortController();
    const running = assert.rejects(store.read(t, SLOW, first.signal), problem("canceled"));
    const gone = assert.rejects(store.read(t, SLOW, second.signal), problem("canceled"));
    const last = count(store, t);
    second.abort();
    await gone;
    first.abort();
    await running;
    assert.equal(await last, ROWS.length);
    const already = AbortSignal.abort();
    await assert.rejects(store.read(t, SLOW, already), problem("canceled"));
    assert.equal(await count(store, t), ROWS.length);
  }));

test("a question that runs too long is stopped", () =>
  withStore({ limits: { runMs: 300 } }, async ({ store }) => {
    const t = await store.table("spending");
    const t0 = performance.now();
    await assert.rejects(store.read(t, SLOW), problem("too-slow"));
    assert.ok(performance.now() - t0 < 3000);
    assert.equal(await count(store, t), ROWS.length);
  }));

test("a question that needs too much memory fails cleanly, and the next one works", () =>
  withStore({ limits: { memory: "30MB", spill: "1MB" } }, async ({ store }) => {
    const t = await store.table("spending");
    await assert.rejects(store.read(t, [{ sql: "select range r, md5(range::varchar) m from range(3000000) order by m" }]), problem("too-big"));
    assert.equal(await count(store, t), ROWS.length);
  }));

test("the engine reads only the data folder, installs nothing and keeps its settings", () =>
  withStore({}, async ({ store }) => {
    const t = await store.table("spending");
    for (const sql of [
      "select * from read_csv('/etc/hosts')",
      "select * from read_text('/etc/hosts')",
      "copy (select 1) to '/tmp/ck-should-not-exist.csv'",
      "select * from read_parquet('https://example.com/x.parquet')",
      "install httpfs",
      "set enable_external_access = true",
      "set memory_limit = '9GB'",
    ]) {
      await assert.rejects(store.read(t, [{ sql }]), undefined, sql);
    }
  }));

// ─── Review of #75 ───────────────────────────────────────────────────────────

/** Another good file, for putting under the first one's name. */
function otherFile() {
  const dir = newDir();
  const { file } = build(dir, { rows: [row({ "Check Amount": "550.00" })] });
  return { path: join(dir, "spending", file), remove: () => removeDir(dir) };
}

test("a file replaced under its own name is never read as the checked one", () =>
  withStore({}, async ({ store, dir }) => {
    const other = otherFile();
    const t = await store.table("spending");
    const path = join(dir, "spending", t.file);
    copyFileSync(other.path, `${path}.new`);
    renameSync(`${path}.new`, path);
    await assert.rejects(count(store, t), problem("unavailable"));
    await assert.rejects(store.table("spending"), problem("unavailable"), "the new content fails its hash");
    other.remove();
  }));

test("a file replaced between its hash and its first read is refused", () =>
  withStore({}, async ({ store, dir, log }) => {
    const other = otherFile();
    const path = join(dir, "spending", readCurrent(dir).file);
    const query = store.query.bind(store);
    store.query = async (...a) => {
      copyFileSync(other.path, `${path}.new`);
      renameSync(`${path}.new`, path);
      return query(...a);
    };
    await assert.rejects(store.table("spending"), problem("unavailable"));
    assert.match(log.join(), /no usable copy: the file changed after it was checked/);
    other.remove();
  }));

test("current.json changed under the same file is checked again: a wrong row count keeps the good one", () =>
  withStore({}, async ({ store, dir, log, later }) => {
    const t = await store.table("spending");
    writeCurrent(dir, { ...readCurrent(dir), rows: 999 });
    later();
    await store.table("spending");
    while (!log.some((l) => /has 10 rows, not 999/.test(l))) await settle();
    assert.equal(store.peek("spending"), t);
  }));

test("current.json with another last day is taken, and with another edition is refused, under the same file", () =>
  withStore({}, async ({ store, dir, log, later }) => {
    await store.table("spending");
    const good = readCurrent(dir);
    writeCurrent(dir, { ...good, data_date_to: "2026-12-22" });
    later();
    await store.table("spending");
    while (store.peek("spending").dataDateTo === undefined) await settle();
    const taken = store.peek("spending");
    assert.deepEqual([taken.dataDate, taken.dataDateTo], ["2026-12-20", "2026-12-22"]);
    writeCurrent(dir, { ...good, edition: 2 });
    later();
    await store.table("spending");
    while (!log.some((l) => /kept .* refused: current\.json is for edition 2 .* reads edition 1/.test(l))) await settle();
    assert.equal(store.peek("spending"), taken);
  }));

test("while the first check runs: 'starting' after the wait, 'canceled' at once when canceled, and it finishes for the next question", () =>
  withStore({ limits: { waitMs: 100 } }, async ({ store }) => {
    let go;
    const gate = new Promise((r) => (go = r));
    const verify = store.verify.bind(store);
    store.verify = async (...a) => (await gate, verify(...a));
    const stop = new AbortController();
    const t0 = performance.now();
    const canceled = assert.rejects(store.table("spending", stop.signal), problem("canceled")).then(() => performance.now() - t0);
    stop.abort();
    assert.ok((await canceled) < 80);
    await assert.rejects(store.table("spending"), problem("starting"));
    await assert.rejects(store.table("spending", AbortSignal.abort()), problem("canceled"));
    go();
    while (!store.peek("spending")) await settle();
    assert.equal((await store.table("spending")).rows, ROWS.length);
  }));

test("a first check that runs out of time is 'starting', and the next question tries again", () =>
  withStore({}, async ({ store }) => {
    const verify = store.verify.bind(store);
    store.verify = async () => {
      throw new LocalStoreError("too-slow", "x");
    };
    await assert.rejects(store.table("spending"), problem("starting"));
    store.verify = verify;
    assert.equal((await store.table("spending")).rows, ROWS.length);
  }));

test("the wait for the check and the wait in line share one limit", () =>
  withStore({ limits: { waitMs: 400, lanes: 1 } }, async ({ store }) => {
    const t = await store.table("spending");
    const stop = new AbortController();
    const running = store.read(t, SLOW, stop.signal);
    running.catch(() => {});
    const table = store.table.bind(store);
    store.table = async (...a) => (await new Promise((r) => setTimeout(r, 300)), table(...a));
    const t0 = performance.now();
    await assert.rejects(store.ask("spending", () => [{ sql: "select 1" }]), problem("busy"));
    const ms = performance.now() - t0;
    assert.ok(ms >= 380 && ms < 600, `${ms} ms`);
    stop.abort();
    await assert.rejects(running, problem("canceled"));
  }));

test("a question stopped as its last rows arrive is stopped, not answered", () =>
  withStore({}, async ({ store }) => {
    const t = await store.table("spending");
    const stop = new AbortController();
    const { db } = await store.start();
    const connect = db.connect.bind(db);
    db.connect = async () => {
      const c = await connect();
      const run = c.runAndReadAll.bind(c);
      c.runAndReadAll = async (...a) => {
        const r = await run(...a);
        stop.abort();
        return r;
      };
      return c;
    };
    await assert.rejects(store.read(t, [{ sql: "select 1" }], stop.signal), problem("canceled"));
  }));

test("45 first questions at once: the file is checked once, and none looks anything up on its own", () =>
  withStore({}, async ({ store }) => {
    let checks = 0;
    const verify = store.verify.bind(store);
    store.verify = (...a) => (checks++, verify(...a));
    let queries = 0;
    const query = store.query.bind(store);
    store.query = (...a) => (queries++, query(...a));
    const rs = await Promise.allSettled(Array.from({ length: 45 }, () => store.ask("spending", () => [{ sql: "select count(*) n from t" }])));
    const answered = rs.filter((r) => r.status === "fulfilled").length;
    assert.equal(answered, 42, "two run, 40 wait");
    assert.ok(rs.filter((r) => r.status === "rejected").every((r) => problem("busy")(r.reason)));
    assert.equal(checks, 1);
    assert.equal(queries, 42 + 2, "the check's own two, then one per question");
  }));

test("the build repairs a damaged file of the same name before it points at it", () =>
  withStore({}, async ({ store, dir }) => {
    const first = readCurrent(dir);
    writeFileSync(join(dir, "spending", first.file), "damaged");
    build(dir, { rows: [row()], date: "2026-12-25" });
    assert.deepEqual(build(dir), first);
    assert.equal(await count(store, await store.table("spending")), ROWS.length);
  }));

test("second review of #75: a data folder that is a link stays the folder it was at the start, for the check and the read", async () => {
  const [a, b, holder] = [newDir(), newDir(), newDir()];
  const link = join(holder, "data");
  build(a);
  symlinkSync(a, link);
  const store = new LocalStore(link, [SPENDING_TABLE], { log: () => {} });
  try {
    const t = await store.table("spending");
    build(b, { rows: [row({ "Check Amount": "550.00" })] });
    unlinkSync(link);
    symlinkSync(b, link);
    assert.equal(await count(store, t), ROWS.length);
    store.slots.get("spending").checkedAt = undefined;
    await store.table("spending");
    await store.slots.get("spending").checking;
    assert.equal(await count(store, store.peek("spending")), ROWS.length);
  } finally {
    await store.close();
    [a, b, holder].forEach(removeDir);
  }
});

test("second review of #75: a file that was only touched is checked again and answers the same question", () =>
  withStore({}, async ({ store, dir }) => {
    const t = await store.table("spending");
    chmodSync(join(dir, "spending", t.file), 0o444);
    const { results } = await store.ask("spending", () => [{ sql: "select count(*) n from t" }]);
    assert.equal(Number(results[0][0].n), ROWS.length);
  }));

test("Neon's review of #75: an error of the engine's own never shows a file path in the answer", () =>
  withStore({}, async ({ store, dir, log }) => {
    const t = await store.table("spending");
    await assert.rejects(store.read(t, [{ sql: `select "${dir}/x.parquet" from t` }]), (e) => {
      assert.doesNotMatch(e.message, /parquet|ck-local/);
      return true;
    });
    assert.match(log.at(-1), /a question failed: Binder Error/);
  }));

test("final review of #75: a second try after a touched file gets only the time the first one left", () =>
  withStore({ limits: { runMs: 1000 } }, async ({ store, dir }) => {
    const t = await store.table("spending");
    const query = store.query.bind(store);
    let tries = 0;
    let second;
    store.query = async (table, queries, run) => {
      if (queries !== SLOW) return query(table, queries, run);
      if (++tries === 1) {
        await new Promise((r) => setTimeout(r, 800));
        chmodSync(join(dir, "spending", t.file), 0o444);
        return query(table, [{ sql: "select 1" }], run); // refused: the file was touched
      }
      second = performance.now();
      return query(table, queries, run);
    };
    await assert.rejects(store.ask("spending", () => SLOW), problem("too-slow"));
    assert.equal(tries, 2);
    assert.ok(performance.now() - second < 700, "not a whole new second");
    assert.equal(store.running, 0);
  }));

test("staging test of #75: the log says why there is no usable copy, once for each cause, and says it again after a recovery", () =>
  withStore({ dir: newDir() }, async ({ store, dir, log, later }) => {
    const ask = async () => {
      later();
      return store.table("spending").then((t) => t.rows, (e) => {
        assert.ok(problem("unavailable")(e));
        assert.equal(e.message, "no usable copy was found", "no path, no detail");
      });
    };
    const twice = async () => (await ask(), await ask());
    await twice(); // no file
    build(dir);
    const good = readCurrent(dir);
    writeCurrent(dir, { ...good, sha256: "0".repeat(64), file: good.file.replace(/[0-9a-f]{8}\.parquet$/, "00000000.parquet") });
    copyFileSync(join(dir, "spending", good.file), join(dir, "spending", readCurrent(dir).file));
    await twice(); // wrong checksum
    unlinkSync(join(dir, "spending", "current.json"));
    await twice(); // the first cause again: already said
    assert.equal(log.length, 2, log.join("\n"));
    assert.match(log[0], /no usable copy: ENOENT.*current\.json/);
    assert.match(log[1], /no usable copy: .* does not match its sha256/);
    writeCurrent(dir, good);
    assert.equal(await ask(), ROWS.length);
    assert.match(log[2], /using spending-/);
    store.slots.get("spending").table = undefined;
    unlinkSync(join(dir, "spending", "current.json"));
    await twice();
    assert.equal(log.length, 4, "it worked in between, so it is said once more");
  }));

test("staging test of #75: with the engine missing, the log names it, once", () =>
  withStore({}, async ({ store, log, later }) => {
    // What Node throws when the package is not installed; the real one was tried from the packed package.
    store.start = async () => {
      throw Object.assign(new Error("Cannot find package '@duckdb/node-api' imported from /srv/dist/local-store.js"), { code: "ERR_MODULE_NOT_FOUND" });
    };
    for (let i = 0; i < 3; i++) {
      await assert.rejects(store.table("spending"), problem("unavailable"));
      later();
    }
    assert.equal(log.length, 1, log.join("\n"));
    assert.match(log[0], /no usable copy: Cannot find package '@duckdb\/node-api'/);
  }));

test("staging test of #75: a file that opens but cannot be read is logged once, not at every question", () =>
  withStore({}, async ({ store, log }) => {
    const query = store.query.bind(store);
    const mine = [{ sql: "select 1" }];
    store.query = async (table, queries, run) => {
      if (queries === mine) throw new LocalStoreError("unavailable", "the copy could not be read", { cause: new Error("IO Error: disk") });
      return query(table, queries, run);
    };
    for (let i = 0; i < 3; i++) await assert.rejects(store.ask("spending", () => mine), problem("unavailable"));
    assert.equal(log.filter((l) => /could not be read: IO Error: disk/.test(l)).length, 1);
    assert.equal(log.length, 2, log.join("\n"));
    await store.ask("spending", () => [{ sql: "select 2" }]);
    for (let i = 0; i < 2; i++) await assert.rejects(store.ask("spending", () => mine), problem("unavailable"));
    assert.equal(log.filter((l) => /could not be read: IO Error: disk/.test(l)).length, 2, "it worked in between, so it is said once more");
  }));
