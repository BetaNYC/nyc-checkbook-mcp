/**
 * BetaNYC's local copies of Checkbook NYC tables (#32). Off unless CHECKBOOK_LOCAL_DATA_DIR is set.
 *
 * This file knows nothing about what is in a table: it opens a table by name, keeps it fresh, and runs
 * read-only SQL on it within fixed limits. What a table means (its columns, its filters, its
 * answers) lives with that table: src/local-spending.ts, src/local-contracts.ts.
 *
 * On disk, one folder per table, which this server only reads:
 *   DATA_DIR/<table>/current.json                  {format, table, file, rows, data_date, sha256, downloads}, and for some edition and data_date_to
 *   DATA_DIR/<table>/<table>-<data_date>-<first 8 of sha256>.parquet
 * To replace a table, add the new data file, then replace current.json by a rename
 * (scripts/local-data/ does both). While questions come in, the server looks at current.json every few minutes.
 * It checks a new file in full before it uses it, and keeps the one it has if the check
 * fails. Every answer is then read from that same file: if the file on disk was changed or replaced
 * under its name, the answer is dropped and the file is checked again. No restart is needed. A question already running finishes on the file it started with, so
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
import { open, readFile, realpath, stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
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
  /** Longest one question may wait, in line and for a table's first check together. */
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
  /** Which edition of the table's build rules this server reads, 1 when left out. A file built by other
   * rules is refused: it can have the same columns and other values in them. */
  edition?: number;
  /** Read once, when a file is checked, and kept as LocalTable.facts: what the file covers. */
  facts?: readonly LocalQuery[];
}

/** The file in use for one table. */
export interface LocalTable {
  name: string;
  file: string;
  rows: number;
  /** The day the data was downloaded from its publisher, YYYY-MM-DD. */
  dataDate: string;
  /** The last of those days, when the downloads were made on more than one: dataDate is the first. */
  dataDateTo?: string;
  sha256: string;
  /** How many of the publisher's downloads were joined to make the file. */
  downloads: number;
  /** The rows of each of the spec's `facts`. */
  facts: readonly LocalRow[][];
}

export type LocalProblem =
  /** No usable file: ask the live source instead. */
  | "unavailable"
  /** The file is still being checked. */
  | "starting"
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

const canceled = () => new LocalStoreError("canceled", "the question was canceled");
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
/** Which file this is, and whether it was written to: a new file under the same name differs. */
const identity = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const isDate = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
/** The first line of an error, for stderr only: it can hold a file path. */
const firstLine = (e: unknown) => String(e instanceof Error ? e.message : e).split("\n")[0].slice(0, 300);

/** What went wrong, for the log: the cause when there is one, since our own message is made for the answer. */
const reason = (e: unknown) => firstLine(e instanceof Error && e.cause ? e.cause : e);

/** current.json, checked. Throws with a plain reason. */
export function parseCurrent(text: string, table: string, today: Date = new Date(), edition = 1): LocalTable {
  const j = JSON.parse(text) as Record<string, unknown> | null;
  if (j === null || typeof j !== "object" || j.format !== LOCAL_TABLE_FORMAT) throw new Error(`current.json is not ${LOCAL_TABLE_FORMAT}`);
  if (j.table !== table) throw new Error("current.json is for another table");
  const built = j.edition === undefined ? 1 : j.edition;
  if (built !== edition) throw new Error(`current.json is for edition ${String(built)} of the table, and this server reads edition ${edition}: build it again with this version's script`);
  if (!Number.isSafeInteger(j.rows) || (j.rows as number) <= 0) throw new Error("current.json has no usable row count");
  if (!isDate(j.data_date)) throw new Error("current.json has no usable data_date");
  // One day of room, for a server in another time zone.
  if (Date.parse(j.data_date) > today.getTime() + 86_400_000) throw new Error("current.json has a data_date in the future");
  const to = j.data_date_to;
  if (to !== undefined && (!isDate(to) || to <= j.data_date || Date.parse(to) > today.getTime() + 86_400_000)) throw new Error("current.json has no usable data_date_to");
  if (typeof j.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(j.sha256)) throw new Error("current.json has no usable sha256");
  if (!Number.isSafeInteger(j.downloads) || (j.downloads as number) < 1) throw new Error("current.json has no usable downloads count");
  // The name repeats the date and the hash, so a changed date does not pass, and it is a bare
  // name, so current.json can never point outside its own folder.
  const file = `${table}-${j.data_date}-${j.sha256.slice(0, 8)}.parquet`;
  if (j.file !== file) throw new Error("current.json's file name does not match its data_date and sha256");
  return { name: table, file, rows: j.rows as number, dataDate: j.data_date, ...(to === undefined ? {} : { dataDateTo: to }), sha256: j.sha256, downloads: j.downloads as number, facts: [] };
}

/** The day of the download, or the first and the last. */
/** The last day a download was made: the copy can be asked about any day up to it. */
export const lastDownload = (t: Pick<LocalTable, "dataDate" | "dataDateTo">) => t.dataDateTo ?? t.dataDate;
export const downloadedOn = (t: Pick<LocalTable, "dataDate" | "dataDateTo">) => (t.dataDateTo ? `${t.dataDate} to ${t.dataDateTo}` : t.dataDate);

interface Slot {
  spec: LocalTableSpec;
  table?: LocalTable;
  checkedAt?: number;
  checking?: Promise<void>;
  problem?: string;
  /** The log lines written since the copy last changed or recovered: each is written once. */
  said: Set<string>;
  /** The last question could not read the file. */
  failed?: boolean;
  /** The last check ran out of time: nothing is known to be wrong with the file. */
  unfinished?: boolean;
}

export class LocalStore {
  readonly limits: LocalLimits;
  private readonly slots: Map<string, Slot>;
  private readonly spillDir = join(tmpdir(), `checkbook-spill-${randomBytes(8).toString("hex")}`);
  private engine?: Promise<{ db: DuckDBInstance; dir: string }>;
  private running = 0;
  private readonly waiting: { start: () => void }[] = [];
  /** The identity of each checked file, as it was when it was hashed. */
  private readonly checked = new WeakMap<LocalTable, string>();
  private realDir?: string;

  constructor(
    private readonly dir: string,
    specs: readonly LocalTableSpec[],
    opts: { limits?: Partial<LocalLimits>; now?: () => number; log?: (line: string) => void } = {}
  ) {
    this.limits = { ...DEFAULT_LOCAL_LIMITS, ...opts.limits };
    this.slots = new Map(specs.map((spec) => [spec.name, { spec, said: new Set<string>() }]));
    this.now = opts.now ?? (() => performance.now());
    // stdout is the protocol's.
    this.log = opts.log ?? ((line) => void process.stderr.write(`${line}\n`));
  }
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  /** The tables this store was made for, whether or not a usable file is there. */
  get names(): string[] {
    return [...this.slots.keys()];
  }

  /** The file in use, without looking for a newer one. For about_data. */
  peek(name: string): LocalTable | undefined {
    return this.slot(name).table;
  }

  /** The table to answer from. The first call checks the file and waits for that; later calls
   * return at once and look for a newer file in the background. */
  async table(name: string, signal?: AbortSignal, waitedMs = 0): Promise<LocalTable> {
    const slot = this.slot(name);
    if (signal?.aborted) throw canceled();
    const due = slot.checkedAt === undefined || this.now() - slot.checkedAt >= this.limits.recheckMs;
    if (due && !slot.checking) {
      slot.checkedAt = this.now();
      slot.checking = this.check(slot).finally(() => (slot.checking = undefined));
    }
    if (!slot.table && slot.checking) {
      let stop = () => {};
      const stopped = new Promise<void>((resolve) => (stop = resolve));
      const timer = setTimeout(stop, Math.max(0, this.limits.waitMs - waitedMs));
      signal?.addEventListener("abort", stop, { once: true });
      await Promise.race([slot.checking, stopped]);
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) throw canceled();
    }
    if (!slot.table) {
      if (slot.checking || slot.unfinished) throw new LocalStoreError("starting", "the copy is still being checked");
      throw new LocalStoreError("unavailable", "no usable copy was found");
    }
    return slot.table;
  }

  /** One question: waits for the table, then for its turn, then runs the queries `make` gives for
   * that table. All its waits share one limit, and so do its runs. What `make` throws is thrown before any waiting in line. */
  async ask(name: string, make: (table: LocalTable) => readonly LocalQuery[], signal?: AbortSignal): Promise<{ table: LocalTable; results: LocalRow[][] }> {
    const used: Used = { waitMs: 0, runMs: 0 };
    const find = async () => {
      const from = performance.now();
      const table = await this.table(name, signal, used.waitMs);
      used.waitMs += performance.now() - from;
      return table;
    };
    const table = await find();
    const queries = make(table);
    try {
      return { table, results: await this.read(table, queries, signal, used) };
    } catch (e) {
      if (!(e instanceof LocalStoreError) || e.problem !== "unavailable") throw e;
      // The file was touched or replaced: check what is there now, and ask once more, in the time left.
      const again = await find();
      return { table: again, results: await this.read(again, make(again), signal, used) };
    }
  }

  /** Runs the queries one after another on one file of the table, as one question in the line. */
  async read(table: LocalTable, queries: readonly LocalQuery[], signal?: AbortSignal, used?: Used): Promise<LocalRow[][]> {
    const slot = this.slot(table.name);
    try {
      const results = await this.inLine((run) => this.query(table, queries, run), signal, used);
      if (slot.failed) slot.said.clear(); // it works again: a later problem is news
      slot.failed = false;
      return results;
    } catch (e) {
      if (!(e instanceof LocalStoreError) || e.problem !== "unavailable") throw e;
      // The file broke or went away while in use: check it again on the next question.
      slot.failed = true;
      this.say(slot, `${table.file} could not be read: ${reason(e)}`);
      if (slot.table === table) {
        slot.table = undefined;
        slot.checkedAt = undefined;
      }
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

  /** One line for whoever runs the server, once, not at every question. */
  private say(slot: Slot, line: string): void {
    if (slot.said.has(line)) return;
    if (slot.said.size >= 100) slot.said.clear(); // the engine's words can hold parts of a question
    slot.said.add(line);
    this.log(`Local ${slot.spec.name} data: ${line}`);
  }

  /** The data folder's real path, found once. Everything, the engine too, reads by this path: if
   * the setting is a link and the link moves, this server stays with the folder it started with. */
  private async root(): Promise<string> {
    return (this.realDir ??= await realpath(this.dir));
  }

  // ─── Checking a file ───────────────────────────────────────────────────────

  private async check(slot: Slot): Promise<void> {
    const name = slot.spec.name;
    try {
      const next = parseCurrent(await readFile(join(await this.root(), name, "current.json"), "utf8"), name, undefined, slot.spec.edition);
      const now = slot.table;
      // The file name holds the date and the hash.
      const same = now && next.file === now.file && next.sha256 === now.sha256 && next.rows === now.rows && next.downloads === now.downloads && next.dataDateTo === now.dataDateTo;
      if (!same) {
        slot.table = await this.verify(slot.spec, next);
        if (slot.problem !== undefined) slot.said.clear(); // it works again: a later problem is news
        this.say(slot, `using ${next.file} (${next.rows} rows, downloaded ${downloadedOn(next)})`);
      }
      slot.problem = undefined;
      slot.unfinished = false;
    } catch (e) {
      slot.unfinished = e instanceof LocalStoreError && (e.problem === "busy" || e.problem === "too-slow");
      if (slot.unfinished && !slot.table) slot.checkedAt = undefined; // try again at the next question
      slot.problem = reason(e);
      this.say(slot, `${slot.table ? `kept ${slot.table.file}; the newer copy was refused` : "no usable copy"}: ${slot.problem}`);
    }
  }

  /** The whole file by its hash, then its row count and columns as the engine reads them. */
  private async verify(spec: LocalTableSpec, table: LocalTable): Promise<LocalTable> {
    const hash = createHash("sha256");
    const file = await open(join(await this.root(), table.name, table.file));
    let id: string;
    try {
      id = identity(await file.stat({ bigint: true }));
      // One buffer for the whole file: a stream makes a new one per piece, hundreds of MB in all.
      const buffer = Buffer.allocUnsafeSlow(1 << 20);
      for (let n; (n = (await file.read(buffer, 0, buffer.length)).bytesRead) > 0; ) hash.update(buffer.subarray(0, n));
      if (identity(await file.stat({ bigint: true })) !== id) throw new Error(`${table.file} changed while it was checked`);
    } finally {
      await file.close();
    }
    if (hash.digest("hex") !== table.sha256) throw new Error(`${table.file} does not match its sha256`);
    this.checked.set(table, id);
    const [columns, [count]] = await this.inLine((run) =>
      this.query(table, [{ sql: "select column_name, column_type from (describe select * from t)" }, { sql: "select count(*) n from t" }], run)
    );
    const types = new Map(columns.map((c) => [c.column_name, c.column_type]));
    for (const [column, type] of Object.entries(spec.columns)) {
      if (types.get(column) !== type) throw new Error(`${table.file}: column ${column} is ${types.get(column) ?? "missing"}, not ${type}`);
    }
    if (Number(count.n) !== table.rows) throw new Error(`${table.file} has ${String(count.n)} rows, not ${table.rows}`);
    if (!spec.facts?.length) return table;
    const facts = await this.inLine((run) => this.query(table, spec.facts!, run));
    const full = { ...table, facts };
    this.checked.set(full, id);
    return full;
  }

  // ─── Running a question ────────────────────────────────────────────────────

  private start(): Promise<{ db: DuckDBInstance; dir: string }> {
    this.engine ??= (async () => {
      const { DuckDBInstance } = await import("@duckdb/node-api");
      const dir = await this.root();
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
    // The engine opens the file by its name, so make sure, before and after, that the name still
    // means the file that was checked.
    const sameFile = async () => {
      const id = await stat(join(await this.root(), table.name, table.file), { bigint: true }).then(identity, () => undefined);
      if (id === undefined || id !== this.checked.get(table)) {
        const cause = new Error(id === undefined ? "the file is gone" : "the file changed after it was checked");
        throw new LocalStoreError("unavailable", "the copy could not be read", { cause });
      }
    };
    try {
      run.check();
      await sameFile();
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
      await sameFile();
      run.check(); // stopped as the last rows came in: still stopped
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
      // A bug in this server. The engine's words can hold a file path, so they go to stderr only.
      this.say(this.slot(table.name), `a question failed: ${firstLine(e)}`);
      throw new Error(`the question to BetaNYC's ${table.name} copy failed`, { cause: e });
    } finally {
      run.onStop(undefined);
      c?.closeSync();
    }
  }

  /** Waits for a free lane, then runs the job, with a limit on each. Adds the time to `used`. */
  private async inLine<T>(job: (run: Run) => Promise<T>, signal?: AbortSignal, used: Used = { waitMs: 0, runMs: 0 }): Promise<T> {
    if (signal?.aborted) throw canceled();
    const from = performance.now();
    if (this.running >= this.limits.lanes) {
      if (this.waiting.length >= this.limits.line) throw new LocalStoreError("busy", "too many questions are waiting");
      await new Promise<void>((resolve, reject) => {
        const leave = (e: Error) => {
          this.waiting.splice(this.waiting.indexOf(entry), 1);
          done();
          reject(e);
        };
        const onAbort = () => leave(canceled());
        const timer = setTimeout(() => leave(new LocalStoreError("busy", "the wait in line was too long")), Math.max(0, this.limits.waitMs - used.waitMs));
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
    const started = performance.now();
    used.waitMs += started - from;
    const run = new Run();
    const onAbort = () => run.stop(canceled());
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => run.stop(new LocalStoreError("too-slow", "the question took too long")), Math.max(0, this.limits.runMs - used.runMs));
    try {
      return await job(run);
    } finally {
      used.runMs += performance.now() - started;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      run.onStop(undefined);
      const next = this.waiting.shift();
      if (next) next.start();
      else this.running--;
    }
  }
}

/** The time one question has used so far, over all its tries. */
interface Used {
  waitMs: number;
  runMs: number;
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
