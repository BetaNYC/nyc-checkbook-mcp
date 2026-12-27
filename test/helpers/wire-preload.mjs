/**
 * Preload for the server process test/helpers/wire.mjs starts: no network, and nothing that
 * changes from run to run. fetch gives a made-up reply chosen by WIRE_REPLY and writes each
 * request to stderr; the time is fixed; the pacer runs on a clock that moves only when it waits.
 */
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RealDate = Date;
const NOW = RealDate.parse("2026-12-26T18:00:00Z");
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [NOW]));
  }
  static now() {
    return NOW;
  }
};
Math.random = () => 0.5;

const xml = (count, rows) =>
  `<response><status><result>success</result></status><result_records><record_count>${count}</record_count><t>${
    Array.from({ length: rows }, (_, i) => `<transaction><agency>A &amp; B</agency><n>${i + 1}</n></transaction>`).join("")
  }</t></result_records></response>`;
const REPLIES = {
  ok: () => new Response(xml(120, 2)),
  none: () => new Response(xml(0, 0)),
  "silent-empty": () => new Response(xml(399, 0)),
  refused: () => new Response("no", { status: 403 }),
  "server-error": () => new Response("<html>oops</html>", { status: 500 }),
  "not-xml": () => new Response("ERROR: canceling statement due to statement timeout"),
  "bad-value": () =>
    new Response("<response><status><result>failure</result><messages><message><code>1101</code><description>Bad &lt;value&gt;.</description></message></messages></status></response>"),
  network: () => {
    throw new TypeError("fetch failed");
  },
};
const NOTES = {
  version: 1,
  notices: [{ level: "urgent", servers: ["nyc-checkbook-mcp"], text: "Checkbook NYC is down.", start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" }],
  latest: {},
};
// Also what someone connecting is told, once: an info note and a newer version.
if (process.env.WIRE_NEWS) {
  NOTES.notices.push({ ...NOTES.notices[0], level: "info", text: "News." });
  NOTES.latest["nyc-checkbook-mcp"] = "999.0.0";
}

let t = 0;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (url.includes("mcp-notices")) return new Response(JSON.stringify(NOTES));
  process.stderr.write(`REQUEST ${JSON.stringify({ at: t, url, method: init?.method ?? "GET", body: String(init?.body ?? "") })}\n`);
  return REPLIES[process.env.WIRE_REPLY]();
};

// The waits between retries are on the same clock: these runs have no other timers.
if (["network", "server-error"].includes(process.env.WIRE_REPLY)) {
  globalThis.setTimeout = (fn, ms = 0) => {
    t += ms;
    return setImmediate(fn);
  };
}

const dist = dirname(realpathSync(process.argv[1]));
const { resetUpstreamForTests } = await import(pathToFileURL(join(dist, "checkbook.js")));
process.env.NODE_TEST_CONTEXT ??= "wire"; // the reset is for tests only; this process has no real fetch
resetUpstreamForTests({ now: () => t, sleep: async (ms) => void (t += Math.max(0, ms)) });
