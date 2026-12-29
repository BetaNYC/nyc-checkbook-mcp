/**
 * What an AI app sees on the wire: starts the built server as its own process, sends it raw
 * JSON-RPC lines and keeps the raw lines it answers with, byte for byte, and the requests it
 * would have sent to Checkbook NYC (their order, time and body). No network.
 *
 * The recording in test/fixtures/wire.jsonl was made from the server before it moved to one
 * low-level handler (#76). test/wire.test.mjs plays the same lines to the server as it is now.
 * After a change that is meant to be seen, record again and read the diff:
 *   npm run build && node test/helpers/wire.mjs --write
 * To compare two builds on many more calls (it prints what differs):
 *   node test/helpers/wire.mjs --compare OTHER_REPO/dist/index.js
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { build, newDir, removeDir } from "./local-data.mjs";
import { buildBudgets, buildContracts, buildOtherSpending, buildPayroll } from "./local-tables.mjs";

export const FIXTURE = new URL("../fixtures/wire.jsonl", import.meta.url);
export const ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const PRELOAD = new URL("./wire-preload.mjs", import.meta.url).href;
const VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

/** The version changes with each release, and is not what this compares. */
const steady = (line) => line.replaceAll(VERSION, "VERSION");

/** A running server: answer(id) resolves to the raw line that answers that request. */
function start(entry, env) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CHECKBOOK_|BETANYC_|NODE_OPTIONS|NODE_TEST_CONTEXT)/.test(k)));
  const child = spawn(process.execPath, ["--import", PRELOAD, entry], { env: { ...inherited, BETANYC_NOTICES: "off", WIRE_REPLY: "ok", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  const order = []; // the id of each answer, in the order they came
  const extra = []; // lines nobody asked for, such as a second answer to one call
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id } = JSON.parse(line);
    order.push(id);
    if (!waiting.has(id)) {
      extra.push(line);
      return void child.kill(); // the answer it stands for may never come; stop() reports it
    }
    waiting.get(id)(steady(line));
    waiting.delete(id);
  });
  const tooLong = setTimeout(() => child.kill(), 120_000); // an answer that never comes
  let gone = false;
  const exited = new Promise((resolve) => child.on("close", resolve));
  exited.then(() => {
    gone = true;
    clearTimeout(tooLong);
    for (const done of waiting.values()) done(`SERVER EXITED: ${stderr.slice(-500)}`);
    waiting.clear();
  });
  return {
    order,
    write: (raw) => child.stdin.write(`${raw}\n`),
    answer: (id) => new Promise((resolve) => (gone ? resolve("SERVER EXITED") : waiting.set(id, resolve))),
    async stop() {
      child.stdin.end();
      child.kill();
      await exited;
      if (extra.length) throw new Error(`lines from the server that answer nothing: ${extra.join("\n").slice(0, 1000)}`);
      return stderr.split("\n").filter((l) => l.startsWith("REQUEST ")).map((l) => l.slice(8));
    },
  };
}

const HELLO = `{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"wire","version":"0"}}}`;
const call = (id, params) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":${params}}`;

/** A right value for a parameter, from its JSON Schema and name. */
function good(name, s) {
  if (s.enum) return s.enum[0];
  if (s.type === "boolean") return true;
  if (s.type === "integer") return 2;
  if (s.type === "number") return name.endsWith("_max") ? 200.5 : 1;
  if (/date|_from$|_to$|^since$/.test(name)) return name.endsWith("_to") ? "2025-06-30" : "2024-07-01";
  if (/year/.test(name)) return "2025";
  if (name === "agency_code") return "056";
  if (name === "tag") return "Correction";
  if (name === "topic") return "spending";
  return "ACME";
}
const wrong = (s) => (s.type === "string" ? 5 : "five");

/** The tools/call params for one tool, as raw JSON. */
function callsFor({ name, inputSchema: { properties: props = {}, required = [] } }, wide) {
  const n = JSON.stringify(name);
  const args = (o) => `{"name":${n},"arguments":${typeof o === "string" ? o : JSON.stringify(o)}}`;
  const all = Object.fromEntries(Object.entries(props).map(([k, s]) => [k, good(k, s)]));
  const need = Object.fromEntries(required.map((k) => [k, all[k]]));
  const year = "fiscal_year" in props ? { fiscal_year: "2025" } : {};
  // keyword is for NYCEDC and NYCHA only, and all_fields not with live: calls of their own below, so the City's keep their coverage.
  if (/spending$/.test(name)) for (const k of ["entity", "keyword", "all_fields"]) delete all[k];
  const { vendor_name: _, ...most } = all; // search_contracts refuses a vendor name
  const out = [
    args({}),
    args({ ...need, ...year }),
    args({ ...most, ...need }),
    args(all),
    args(Object.fromEntries(Object.entries(props).map(([k, s]) => [k, wrong(s)]))), // each of the wrong type
    args({ ...need, ...year, bogus: 1, vendor: "ACME" }), // not parameters
    args(`{"__proto__":{"bogus":1},"constructor":1}`),
  ];
  if ("entity" in props) out.push(args({ entity: "nycha" }), args({ entity: "nycha", keyword: "red hook" }), args({ entity: "nycedc", keyword: "ferry" }));
  if ("all_fields" in props) out.push(args({ ...need, ...year, all_fields: true }));
  if ("page" in props) out.push(args({ ...need, ...year, page: 0, page_size: 20001 }), args({ ...need, ...year, page: 1.5, page_size: null }));
  if (!wide) return out;
  out.push(args("null"), args("[]"), args(`"x"`), args("7"), `{"name":${n},"arguments":{},"task":{"ttl":1000}}`, `{"name":${n},"arguments":{},"_meta":{"progressToken":1}}`);
  for (const [k, s] of Object.entries(props)) {
    for (const v of [null, "", " ", "five", "5", 5, -1, 0, 1.5, 1e9, 1e21, true, false, [], ["2025"], {}, { a: 1 }, good(k, s)]) out.push(args({ ...need, ...year, [k]: v }));
    if (required.includes(k)) out.push(args({ ...all, [k]: undefined }));
  }
  return out;
}

const OTHER_LINES = [
  `{"name":"no_such_tool","arguments":{}}`,
  `{"name":"no_such_tool"}`,
  `{"name":""}`,
  `{"name":7}`,
  `{}`,
].map((p) => ["tools/call", p]).concat([
  ["ping", "{}"], ["resources/list", "{}"], ["prompts/list", "{}"], ["completion/complete", `{"ref":{"type":"ref/prompt","name":"x"},"argument":{"name":"a","value":"b"}}`], ["logging/setLevel", `{"level":"info"}`], ["no/such", "{}"],
]);

/** Answers that quote WHATS-CHANGED.md, DATA-SOURCES.json or data/council/ at length change with those files, so
 * they are compared between two builds, not recorded. */
const quotesFiles = (params, line) => /"name":"(whats_changed|about_betanyc|about_data|follow_the_money)"/.test(params) && !line.includes(`"isError":true`);
const SHARED = /^(whats_changed|about_betanyc|about_data)$/;

/** The run that is not recorded: what McpServer did with a call that leaves `arguments` out
 * depended on the SDK installed. Here each such call is followed by the same one with `{}`. */
export const NO_ARGUMENTS = "no arguments";

/** The runs: each starts its own server. `few` sends two good calls for each tool, not all of them. */
const RUNS = (dir) => [
  { run: "live" },
  { run: "copy", env: { CHECKBOOK_LOCAL_DATA_DIR: dir } },
  { run: "copy missing", env: { CHECKBOOK_LOCAL_DATA_DIR: `${dir}/none` }, few: true },
  { run: "notes", env: { BETANYC_NOTICES: "urgent" }, few: true },
  { run: "smart search on", env: { CHECKBOOK_ENABLE_SMART_SEARCH: "1" }, few: true },
  ...["none", "silent-empty", "refused", "server-error", "not-xml", "bad-value", "network"].map((r) => ({ run: r, env: { WIRE_REPLY: r }, few: true })),
  { run: "all at once", few: true, together: true },
  { run: "two at once", env: { BETANYC_NOTICES: "all", WIRE_NEWS: "1" }, few: true, pairs: true },
  { run: NO_ARGUMENTS, few: true, bare: true },
];

/** Calls answered without asking Checkbook NYC: refused in each way, and answered. The first two
 * are sent first of all, when the news for someone connecting is still to be told. */
const QUICK = {
  "smart_search refused": `{"name":"smart_search","arguments":{}}`,
  about_betanyc: `{"name":"about_betanyc","arguments":{}}`,
  "smart_search off": `{"name":"smart_search","arguments":{"query":"a"}}`,
  "unknown tool": `{"name":"no_such_tool","arguments":{}}`,
  "about_betanyc refused": `{"name":"about_betanyc","arguments":{"x":1}}`,
  about_data: `{"name":"about_data","arguments":{}}`,
  whats_changed: `{"name":"whats_changed","arguments":{}}`,
  "whats_changed refused": `{"name":"whats_changed","arguments":{"tag":5}}`,
  "no filter": `{"name":"search_nycha_contracts","arguments":{}}`,
  "get_contract refused": `{"name":"get_contract","arguments":{}}`,
  "vendor refused": `{"name":"search_contracts","arguments":{"vendor_name":"A"}}`,
  "search_spending refused": `{"name":"search_spending","arguments":{"fiscal_year":5,"bogus":1}}`,
};

async function playRun(entry, { run, env, few, together, pairs, bare }, wide) {
  const server = start(entry, env);
  const out = [];
  let id = 0;
  const ask = async (sent) => {
    const answer = server.answer(id);
    server.write(sent);
    out.push({ run, sent, got: await answer });
    id++;
  };
  try {
    await ask(HELLO);
    server.write(`{"jsonrpc":"2.0","method":"notifications/initialized"}`);
    await ask(`{"jsonrpc":"2.0","id":${id},"method":"tools/list"}`);
    const { tools } = JSON.parse(out.at(-1).got).result;
    if (few) out.length = 0; // the same as in the first run
    const params = tools.filter((t) => !few || wide || run === "notes" || !SHARED.test(t.name)).flatMap((t) => (few ? callsFor(t, false).slice(1, 3) : callsFor(t, wide)));
    if (pairs) {
      // Which of two calls sent together is answered first, and which answers tell the news.
      const quick = Object.entries(QUICK);
      const all = quick.flatMap((a) => quick.map((b) => [a, b]));
      const [, firstPair] = all;
      for (const [[a, one], [b, two]] of [firstPair, ...all]) {
        const from = server.order.length;
        const [x, y] = [id++, id++];
        const answers = [server.answer(x), server.answer(y)];
        server.write(`${call(x, one)}\n${call(y, two)}`);
        const told = (await Promise.all(answers)).map((got) => got.includes("- News."));
        out.push({ run, sent: `${a} + ${b}`, got: `first: ${server.order[from] === x ? a : b}; news: ${[told[0] && a, told[1] && b].filter(Boolean).join(", ") || "none"}` });
      }
    } else if (bare) {
      for (const { name } of tools) for (const p of [{ name }, { name, arguments: {} }]) await ask(call(id, JSON.stringify(p)));
    } else if (together) {
      const first = id;
      const answers = params.map(() => server.answer(id++));
      server.write(params.map((p, i) => call(first + i, p)).join("\n")); // in one piece, so the server reads them together
      // Not the order they came back in: Node versions differ in how fast they read a reply. The
      // order they were sent to Checkbook NYC is in the requests below.
      for (const [i, got] of (await Promise.all(answers)).entries()) out.push({ run, sent: call(first + i, params[i]), got });
    } else {
      for (const p of params) {
        const answer = server.answer(id);
        server.write(call(id, p));
        const got = await answer;
        if (wide || !quotesFiles(p, got)) out.push({ run, sent: call(id, p), got });
        id++;
      }
      if (!few) for (const [method, p] of OTHER_LINES) await ask(`{"jsonrpc":"2.0","id":${id},"method":"${method}","params":${p}}`);
    }
  } finally {
    const requests = await server.stop();
    // Whole in the full runs; in the others the body as a hash, to keep the recording small.
    const short = (r) => r.replace(/"body":(".*")/, (_, b) => `"body_sha256":"${createHash("sha256").update(b).digest("hex").slice(0, 16)}"`);
    out.push({ run, sent: "(requests to Checkbook NYC)", got: requests.map((r) => (few && !wide ? short(r) : r)).join("\n") });
  }
  return out.map((x) => ({ ...x, got: x.got.replaceAll(env?.CHECKBOOK_LOCAL_DATA_DIR ?? "\0", "DIR") }));
}

/** Plays every run and returns [{run, sent, got}], always in the same order. */
export async function play(entry = ENTRY, { wide = false } = {}) {
  const dir = newDir();
  try {
    build(dir);
    buildContracts(dir);
    buildBudgets(dir);
    buildOtherSpending(dir);
    buildPayroll(dir);
    const runs = RUNS(dir);
    const out = [];
    // A few servers at a time.
    for (let i = 0; i < runs.length; i += 5) out.push(...(await Promise.all(runs.slice(i, i + 5).map((r) => playRun(entry, r, wide)))).flat());
    return out;
  } finally {
    removeDir(dir);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [flag, other] = process.argv.slice(2);
  if (flag === "--write") {
    const all = (await play(other)).filter((x) => x.run !== NO_ARGUMENTS);
    writeFileSync(FIXTURE, all.map((x) => `${JSON.stringify(x)}\n`).join(""));
    console.log(`${all.length} lines recorded`);
  } else if (flag === "--compare" && other) {
    const [a, b] = await Promise.all([play(other, { wide: true }), play(ENTRY, { wide: true })]);
    const differ = Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).filter(([x, y]) => JSON.stringify(x) !== JSON.stringify(y));
    for (const [x, y] of differ.slice(0, 20)) console.log(`${x?.run}: ${x?.sent}\n  other: ${x?.got.slice(0, 600)}\n  this:  ${y?.got.slice(0, 600)}`);
    console.log(`${a.length} and ${b.length} lines compared, ${differ.length} differ`);
    process.exitCode = differ.length ? 1 : 0;
  } else {
    console.error("usage: node test/helpers/wire.mjs --write [DIST_INDEX] | --compare OTHER_DIST_INDEX");
    process.exitCode = 2;
  }
}
