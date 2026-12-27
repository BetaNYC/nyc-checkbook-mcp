// #32: the local data store: which files it accepts, how it changes files, and its limits. No network.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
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
    { file: "x.csv" }, { file: 5 }, { rows: 0 }, { rows: "10" }, { rows: 1.5 }, { data_date: "2026-02-30" }, { data_date: "yesterday" }, { sha256: "abc" }, { sha256: undefined },
  ]) {
    assert.throws(() => parseCurrent(JSON.stringify({ ...good, ...bad }), "spending"), Error, JSON.stringify(bad));
  }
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
