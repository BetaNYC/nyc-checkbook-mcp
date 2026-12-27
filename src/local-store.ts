/**
 * BetaNYC's local copies of Checkbook NYC tables (#32). Off unless CHECKBOOK_LOCAL_DATA_DIR is set.
 *
 * This file knows nothing about spending: it opens a table by name, keeps it fresh, and runs
 * read-only SQL on it within fixed limits. What a table means (its columns, its filters, its
 * answers) lives with that table, in src/local-spending.ts.
 *
 * On disk, one folder per table, which this server only reads:
 *   DATA_DIR/<table>/current.json                  {format, table, file, rows, data_date, sha256}
 *   DATA_DIR/<table>/<table>-<date>-<hash>.parquet
 * To replace a table, add the new data file, then replace current.json by a rename
 * (scripts/local-data/ does both). While questions come in, the server looks at current.json every few minutes.
 * It checks a new file in full before it uses it, and keeps the one it has if the check
 * fails. No restart is needed. A question already running finishes on the file it started with, so
 * leave the old file in place for a while.
 *
 * Limits, so that one server can hold this beside other tools: two questions at a time, a line of
 * at most 40, at most 20 seconds in line, 128 MB of memory for the engine and 256 MB of spill files.
 * The engine can read only the data folder, cannot reach the network, and cannot be reconfigured
 * by a query.
 *
 * DuckDB (@duckdb/node-api) is an optional peer dependency: it is about 65 MB, and a server with
 * no local data never loads it.
 */
import { createHash, randomBytes } from "node:crypto";
import { open, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";

export const LOCAL_TABLE_FORMAT = "betanyc-local-table/1";

export interface LocalLimits {
  /** The engine's own memory limit, as DuckDB writes it. */
  memory: string;
  threads: number;
  /** Most disk space for spill files, as DuckDB writes it. */
  spill: string;
  /** Questions running at once. */
  lanes: number;
  /** Most questions waiting. */
  line: number;
  /** Longest wait in line, and longest wait for a table's first check. */
  waitMs: number;
  /** Longest one question may run. With waitMs it stays under the usual 60 s client timeout. */
  runMs: number;
  /** How often current.json is looked at while questions come in. */
  recheckMs: number;
}

export const DEFAULT_LOCAL_LIMITS: Readonly<LocalLimits> = Object.freeze({
  memory: "128MB",
  threads: 1,
  spill: "256MB",
  lanes: 2,
  line: 40,
  waitMs: 20_000,
  runMs: 30_000,
  recheckMs: 5 * 60_000,
});

/** What the store needs to know about a table to check a new file of it. */
export interface LocalTableSpec {
  name: string;
  /** Column name → DuckDB type. A file that lacks one, or has another type, is refused. */
  columns: Readonly<Record<string, string>>;
}

/** The file in use for one table. */
export interface LocalTable {
  name: string;
  file: string;
  rows: number;
  /** The day the data was downloaded from its publisher, YYYY-MM-DD. */
  dataDate: string;
  sha256: string;
}

export type LocalProblem =
  /** No usable file: ask the live source instead. */
  | "unavailable"
  /** Too many questions at once. */
  | "busy"
  /** The question needs more memory or disk than allowed. */
  | "too-big"
  /** The question ran too long. */
  | "too-slow"
  /** The app canceled it. */
  | "canceled";

export class LocalStoreError extends Error {
  constructor(readonly problem: LocalProblem, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export type LocalRow = Record<string, unknown>;
export interface LocalQuery {
  /** SQL that reads the table as `t`. Values go in `values` ($1, $2, …), never in the text. */
  sql: string;
  values?: (string | number)[];
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const isDate = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
/** The first line of an error, for stderr only: it can hold a file path. */
const firstLine = (e: unknown) => String(e instanceof Error ? e.message : e).split("\n")[0].slice(0, 300);

/** current.json, checked. Throws with a plain reason. */
export function parseCurrent(text: string, table: string): LocalTable {
  const j = JSON.parse(text) as Record<string, unknown> | null;
  if (j === null || typeof j !== "object" || j.format !== LOCAL_TABLE_FORMAT) throw new Error(`current.json is not ${LOCAL_TABLE_FORMAT}`);
  if (j.table !== table) throw new Error("current.json is for another table");
  // A bare file name: current.json can never point outside its own folder.
  if (typeof j.file !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._-]*\.parquet$/.test(j.file)) throw new Error("current.json has no usable file name");
  if (!Number.isSafeInteger(j.rows) || (j.rows as number) <= 0) throw new Error("current.json has no usable row count");
  if (!isDate(j.data_date)) throw new Error("current.json has no usable data_date");
  if (typeof j.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(j.sha256)) throw new Error("current.json has no usable sha256");
  return { name: table, file: j.file, rows: j.rows as number, dataDate: j.data_date, sha256: j.sha256 };
}

interface Slot {
  spec: LocalTableSpec;
  table?: LocalTable;
  checkedAt?: number;
  checking?: Promise<void>;
  problem?: string;
}

export class LocalStore {
  readonly limits: LocalLimits;
  private readonly slots: Map<string, Slot>;
  private readonly spillDir = join(tmpdir(), `checkbook-spill-${randomBytes(8).toString("hex")}`);
  private engine?: Promise<{ db: DuckDBInstance; dir: string }>;
  private running = 0;
  private readonly waiting: { start: () => void }[] = [];

  constructor(
    private readonly dir: string,
    specs: readonly LocalTableSpec[],
    opts: { limits?: Partial<LocalLimits>; now?: () => number; log?: (line: string) => void } = {}
  ) {
    this.limits = { ...DEFAULT_LOCAL_LIMITS, ...opts.limits };
    this.slots = new Map(specs.map((spec) => [spec.name, { spec }]));
    this.now = opts.now ?? (() => performance.now());
    // stdout is the protocol's.
    this.log = opts.log ?? ((line) => void process.stderr.write(`${line}\n`));
  }
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  /** The file in use, without looking for a newer one. For about_data. */
  peek(name: string): LocalTable | undefined {
    return this.slot(name).table;
  }

  /** The table to answer from. The first call checks the file and waits for that; later calls
   * return at once and look for a newer file in the background. */
  async table(name: string): Promise<LocalTable> {
    const slot = this.slot(name);
    const due = slot.checkedAt === undefined || this.now() - slot.checkedAt >= this.limits.recheckMs;
    if (due && !slot.checking) {
      slot.checkedAt = this.now();
      slot.checking = this.check(slot).finally(() => (slot.checking = undefined));
    }
    if (!slot.table && slot.checking) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([slot.checking, new Promise((r) => (timer = setTimeout(r, this.limits.waitMs)))]);
      clearTimeout(timer);
    }
    if (!slot.table) {
      throw new LocalStoreError("unavailable", slot.checking ? "the copy is still being checked" : "no usable copy was found");
    }
    return slot.table;
  }

  /** Runs the queries one after another on one file of the table, as one question in the line. */
  async read(table: LocalTable, queries: readonly LocalQuery[], signal?: AbortSignal): Promise<LocalRow[][]> {
    try {
      return await this.inLine((run) => this.query(table, queries, run), signal);
    } catch (e) {
      if (!(e instanceof LocalStoreError) || e.problem !== "unavailable") throw e;
      // The file broke or went away while in use: check it again on the next question.
      const slot = this.slot(table.name);
      if (slot.table === table) {
        slot.table = undefined;
        slot.checkedAt = undefined;
      }
      this.log(`Local ${table.name} data: ${table.file} could not be read: ${firstLine(e.cause)}`);
      throw e;
    }
  }

  /** Closes the engine. For tests; a server just exits. */
  async close(): Promise<void> {
    await Promise.all([...this.slots.values()].map((s) => s.checking));
    (await this.engine?.catch(() => undefined))?.db.closeSync();
    this.engine = undefined;
  }

  private slot(name: string): Slot {
    const slot = this.slots.get(name);
    if (!slot) throw new Error(`no local table named ${name}`);
    return slot;
  }

  // ─── Checking a file ───────────────────────────────────────────────────────

  private async check(slot: Slot): Promise<void> {
    const name = slot.spec.name;
    try {
      const next = parseCurrent(await readFile(join(this.dir, name, "current.json"), "utf8"), name);
      const same = slot.table && next.file === slot.table.file && next.sha256 === slot.table.sha256;
      if (!same) {
        await this.verify(slot.spec, next);
        this.log(`Local ${name} data: using ${next.file} (${next.rows} rows, downloaded ${next.dataDate})`);
      }
      slot.table = next;
      slot.problem = undefined;
    } catch (e) {
      const problem = firstLine(e);
      if (problem !== slot.problem) {
        this.log(`Local ${name} data: ${slot.table ? `kept ${slot.table.file}; the newer copy was refused` : "no usable copy"}: ${problem}`);
      }
      slot.problem = problem;
    }
  }

  /** The whole file by its hash, then its row count and columns as the engine reads them. */
  private async verify(spec: LocalTableSpec, table: LocalTable): Promise<void> {
    const hash = createHash("sha256");
    const file = await open(join(this.dir, table.name, table.file));
    try {
      // One buffer for the whole file: a stream makes a new one per piece, hundreds of MB in all.
      const buffer = Buffer.allocUnsafeSlow(1 << 20);
      for (let n; (n = (await file.read(buffer, 0, buffer.length)).bytesRead) > 0; ) hash.update(buffer.subarray(0, n));
    } finally {
      await file.close();
    }
    if (hash.digest("hex") !== table.sha256) throw new Error(`${table.file} does not match its sha256`);
    const [columns, [count]] = await this.inLine((run) =>
      this.query(table, [{ sql: "select column_name, column_type from (describe select * from t)" }, { sql: "select count(*) n from t" }], run)
    );
    const types = new Map(columns.map((c) => [c.column_name, c.column_type]));
    for (const [column, type] of Object.entries(spec.columns)) {
      if (types.get(column) !== type) throw new Error(`${table.file}: column ${column} is ${types.get(column) ?? "missing"}, not ${type}`);
    }
    if (Number(count.n) !== table.rows) throw new Error(`${table.file} has ${String(count.n)} rows, not ${table.rows}`);
  }

  // ─── Running a question ────────────────────────────────────────────────────

  private start(): Promise<{ db: DuckDBInstance; dir: string }> {
    this.engine ??= (async () => {
      const { DuckDBInstance } = await import("@duckdb/node-api");
      const dir = await realpath(this.dir);
      const db = await DuckDBInstance.create(":memory:", {
        memory_limit: this.limits.memory,
        threads: String(this.limits.threads),
        temp_directory: this.spillDir, // made only when a question spills, and removed after
        max_temp_directory_size: this.limits.spill,
        autoinstall_known_extensions: "false",
        autoload_known_extensions: "false",
      });
      const c = await db.connect();
      try {
        await c.run(`set allowed_directories = [${quote(dir + sep)}, ${quote(this.spillDir + sep)}]`);
        await c.run("set enable_external_access = false");
        await c.run("set lock_configuration = true");
      } finally {
        c.closeSync();
      }
      return { db, dir };
    })();
    // A failed start (DuckDB not installed, say) is tried again at the next check.
    this.engine.catch(() => (this.engine = undefined));
    return this.engine;
  }

  private async query(table: LocalTable, queries: readonly LocalQuery[], run: Run): Promise<LocalRow[][]> {
    let c: DuckDBConnection | undefined;
    try {
      const { db, dir } = await this.start();
      c = await db.connect();
      run.onStop(() => c?.interrupt());
      // `row_no` is the row's place in the file: a stable last sort key, so pages never overlap.
      const source = `read_parquet(${quote(join(dir, table.name, table.file))}, file_row_number = true)`;
      await c.run(`create temp view t as select * exclude (file_row_number), file_row_number as row_no from ${source}`);
      const out: LocalRow[][] = [];
      for (const q of queries) {
        run.check();
        // Dates and decimals come back as text, so no cent is lost.
        out.push((await c.runAndReadAll(q.sql, q.values)).getRowObjectsJson() as LocalRow[]);
      }
      return out;
    } catch (e) {
      run.check(); // stopped on purpose: say why
      if (e instanceof LocalStoreError) throw e;
      if (/^Out of Memory Error|max_temp_directory_size/i.test(firstLine(e))) {
        throw new LocalStoreError("too-big", "the question needs more memory than this server allows", { cause: e });
      }
      if (/^(IO|Invalid Input|Invalid|HTTP|Permission|Serialization) Error|snappy|zstd|No files found|Cannot find (package|module)/i.test(firstLine(e))) {
        throw new LocalStoreError("unavailable", "the copy could not be read", { cause: e });
      }
      throw e; // a bug in this server
    } finally {
      run.onStop(undefined);
      c?.closeSync();
    }
  }

  /** Waits for a free lane, then runs the job, with a limit on each. */
  private async inLine<T>(job: (run: Run) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const canceled = () => new LocalStoreError("canceled", "the question was canceled");
    if (signal?.aborted) throw canceled();
    if (this.running >= this.limits.lanes) {
      if (this.waiting.length >= this.limits.line) throw new LocalStoreError("busy", "too many questions are waiting");
      await new Promise<void>((resolve, reject) => {
        const leave = (e: Error) => {
          this.waiting.splice(this.waiting.indexOf(entry), 1);
          done();
          reject(e);
        };
        const onAbort = () => leave(canceled());
        const timer = setTimeout(() => leave(new LocalStoreError("busy", "the wait in line was too long")), this.limits.waitMs);
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        // The lane is handed over, not freed and taken again, so nobody can slip in between.
        const entry = { start: () => (done(), resolve()) };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiting.push(entry);
      });
    } else {
      this.running++;
    }
    const run = new Run();
    const onAbort = () => run.stop(canceled());
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => run.stop(new LocalStoreError("too-slow", "the question took too long")), this.limits.runMs);
    try {
      return await job(run);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const next = this.waiting.shift();
      if (next) next.start();
      else this.running--;
    }
  }
}

/** One running question, which can be stopped from outside. */
class Run {
  private reason?: Error;
  private interrupt?: () => void;
  private again?: NodeJS.Timeout;
  onStop(interrupt: (() => void) | undefined): void {
    this.interrupt = interrupt;
    if (!interrupt) clearInterval(this.again);
  }
  stop(reason: Error): void {
    if (this.reason) return;
    this.reason = reason;
    this.interrupt?.();
    // An interrupt sent between two statements is lost, so repeat it until the question ends.
    this.again = setInterval(() => this.interrupt?.(), 50);
    this.again.unref();
  }
  check(): void {
    if (this.reason) throw this.reason;
  }
}
