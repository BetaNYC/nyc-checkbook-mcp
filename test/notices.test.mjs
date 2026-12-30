// #73: notes from BetaNYC on this server's own tools. The rules themselves (levels, times, broken
// lists, the hourly read) are tested with the shared module; here: every tool gets the note, errors
// included, and the real server process wires it in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { registerTools } from "../dist/tools.js";
import { createNotices, withNotices, NOTICES_EXPLAINED } from "../dist/betanyc-tools.js";

const LIST = {
  version: 1,
  notices: [
    { level: "urgent", servers: ["nyc-checkbook-mcp"], text: "Checkbook NYC is down.", start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
    { level: "info", servers: ["all"], text: "Come to Open Data Week.", start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
  ],
  latest: { "nyc-checkbook-mcp": "999.0.0" },
};
const URGENT = "- Checkbook NYC is down.";

async function connect({ notes }) {
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" }, { instructions: "own words" });
  registerTools(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const notices = createNotices({
    serverName: "nyc-checkbook-mcp", version: "1.9.0", repoUrl: "https://github.com/BetaNYC/nyc-checkbook-mcp",
    setting: notes ? "all" : "off", fetchImpl: async () => new Response(JSON.stringify(LIST)),
  });
  const transport = withNotices(st, notices);
  await notices.settled();
  const client = new Client({ name: "notices-test", version: "0" });
  await Promise.all([server.connect(transport), client.connect(ct)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test("every tool's answer ends with the urgent note, and the rest of the answer is unchanged", async () => {
  const a = await connect({ notes: true });
  const b = await connect({ notes: false });
  try {
    assert.equal(a.client.getInstructions(), "own words", "notes stay out of the instructions, which outlive them");
    const first = await a.client.callTool({ name: "about_data", arguments: {} });
    assert.match(first.content.at(-1).text, /^Note from BetaNYC[\s\S]*Checkbook NYC is down\.[\s\S]*999\.0\.0[\s\S]*Open Data Week/);
    const { tools } = await a.client.listTools();
    assert.ok(tools.length >= 13);
    for (const { name } of tools) {
      // An argument no tool has: the SDK refuses it, so nothing is sent, and the refusal is an error answer.
      const args = { no_such_argument: 1 };
      const withNote = await a.client.callTool({ name, arguments: args });
      const without = await b.client.callTool({ name, arguments: args });
      assert.equal(withNote.isError, true, name);
      assert.ok(withNote.content.at(-1).text.includes(URGENT), `${name}: no urgent note`);
      assert.deepEqual({ ...withNote, content: withNote.content.slice(0, -1) }, without, name);
      assert.equal(withNote.content.at(-1).text.includes("Open Data Week"), name === "about_betanyc", `${name}: info note`);
    }
    // Good answers too, with the note in structuredContent as well.
    for (const name of ["about_betanyc", "about_data", "whats_changed"]) {
      const withNote = await a.client.callTool({ name, arguments: {} });
      const without = await b.client.callTool({ name, arguments: {} });
      assert.ok(!withNote.isError && withNote.structuredContent, name);
      assert.ok(withNote.content.at(-1).text.includes(URGENT), name);
      const { note_from_betanyc: said, ...data } = withNote.structuredContent;
      assert.equal(said, withNote.content.at(-1).text, `${name}: some AI apps read only structuredContent`);
      assert.deepEqual({ ...withNote, content: withNote.content.slice(0, -1), structuredContent: data }, without, name);
    }
    const unknown = await a.client.callTool({ name: "no_such_tool", arguments: {} }).then((r) => r.content.at(-1).text, (e) => e.message);
    assert.ok(unknown.includes(URGENT), "an unknown tool");
  } finally {
    await a.close();
    await b.close();
  }
});

/** Start the built server with a pretend list, call about_betanyc twice, and return what it wrote. */
async function run(setting) {
  const preload = `data:text/javascript,${encodeURIComponent(
    `globalThis.fetch = async (u) => { process.stderr.write("FETCH " + u + "\\n"); return new Response(${JSON.stringify(JSON.stringify(LIST))}); };`
  )}`;
  const env = { ...process.env };
  delete env.BETANYC_NOTICES;
  if (setting !== undefined) env.BETANYC_NOTICES = setting;
  const child = spawn(process.execPath, ["--import", preload, new URL("../dist/index.js", import.meta.url).pathname], { env });
  let out = "";
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const answer = (id) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer ${id}: ${out.slice(0, 300)} ${err.slice(0, 300)}`)), 15_000);
    const look = () => {
      const hit = out.split("\n").slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === id); // throws if stdout is not all JSON
      if (hit) { clearTimeout(timer); child.stdout.off("data", look); resolve(hit); }
    };
    child.stdout.on("data", look);
  });
  child.stdout.on("data", (d) => (out += d));
  const ask = (id, method, params) => { const a = answer(id); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); return a; };
  try {
    await ask(1, "initialize", { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const about = await ask(2, "tools/call", { name: "about_betanyc", arguments: {} });
    return { err, text: about.result.content.map((c) => c.text).join("\n") };
  } finally {
    child.kill();
  }
}

test("the real server reads the list by itself; BETANYC_NOTICES turns it down or off", async () => {
  const [normal, urgent, off, odd] = await Promise.all([run(undefined), run("urgent"), run("off"), run("loud")]);
  assert.match(normal.err, /FETCH https:\/\/betanyc\.github\.io\/mcp-notices\/notices\.json/);
  assert.equal(normal.err.match(/FETCH/g).length, 1, "read once");
  assert.ok(normal.err.includes(NOTICES_EXPLAINED));
  assert.match(normal.text, /Checkbook NYC is down[\s\S]*999\.0\.0[\s\S]*Open Data Week/);
  for (const r of [urgent, odd]) {
    assert.match(r.text, /Checkbook NYC is down[\s\S]*999\.0\.0/);
    assert.doesNotMatch(r.text, /Open Data Week/);
  }
  assert.match(odd.err, /BETANYC_NOTICES must be all, urgent or off/);
  assert.equal(off.err, "", "off: no request, and nothing said");
  assert.doesNotMatch(off.text, /Note from BetaNYC/);
});

/** Start the built server, do `during` to it, send initialize, and hang up. Returns its answer, exit code and how long it took to end. */
async function hangUp(fetchBody, during = () => {}) {
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(`globalThis.fetch = ${fetchBody};`)}`, new URL("../dist/index.js", import.meta.url).pathname], { env: { ...process.env, BETANYC_NOTICES: "all" } });
  during(child);
  let out = "";
  const answered = new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => { out += d; if (out.includes("\n")) resolve(); });
    child.on("exit", (code) => reject(new Error(`ended with ${code} before it answered`)));
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
  await answered;
  const t = Date.now();
  const code = await new Promise((resolve) => { child.on("exit", resolve); child.stdin.end(); });
  return { answer: JSON.parse(out), code, ms: Date.now() - t };
}

test("an AI app that closes the server's stderr still gets its answers", async () => {
  const r = await hangUp("async () => new Response('{}')", (child) => child.stderr.destroy());
  assert.ok(r.answer.result.serverInfo);
  assert.equal(r.code, 0);
});

test("a download that hangs does not keep the server running after the AI app hangs up", async () => {
  // The interval stands for the open connection: it ends only when the download is given up.
  const r = await hangUp("(u, { signal }) => new Promise((_, no) => { const open = setInterval(() => {}, 1e6); signal.addEventListener('abort', () => { clearInterval(open); no(signal.reason); }); })", (child) => child.stderr.resume());
  assert.equal(r.code, 0);
  assert.ok(r.ms < 3_000, `ended after ${r.ms} ms; the download's own limit is 5,000`);
});

test("the README uses the approved words", () => {
  assert.ok(readFileSync(new URL("../README.md", import.meta.url), "utf8").includes(NOTICES_EXPLAINED));
});
