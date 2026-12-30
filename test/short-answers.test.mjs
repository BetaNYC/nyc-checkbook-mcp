// Shared module 1.7.0: answers small enough for every AI app. One app showed nothing for a 142 KB about_data answer, and the
// news and the new-version note were on it. Made on this repo's real DATA-SOURCES.json and WHATS-CHANGED.md. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { betanycTools, COPY_SOURCES, NPM_PACKAGE, REPO_URL, SERVER_NAME } from "../dist/betanyc.js";
import { BETANYC_TOOLS, createBetanycTools, createNotices, NOTICES_LARGE_ANSWER_BYTES, SHORT_ANSWER_MAX_BYTES, UPDATE_EXPLAINED, withNotices } from "../dist/betanyc-tools.js";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const DS = JSON.parse(read("DATA-SOURCES.json"));
const bytes = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v));
const copies = (date) => Object.fromEntries(COPY_SOURCES.map((id) => [id, () => date]));
/** The server without copies, and with all of them (the longest date a copy gives). */
const SERVERS = { "no copies": betanycTools({ smartSearch: false }), "all copies": betanycTools({ smartSearch: true, copyDates: copies("2026-12-26T23:59:59-05:00") }) };
const ajv = new AjvJsonSchemaValidator();
const valid = (name, v) => {
  const r = ajv.getValidator(BETANYC_TOOLS.find((t) => t.name === name).outputSchema)(v);
  assert.ok(r.valid, `${name}: ${r.errorMessage}`);
};
const small = (r, what) => {
  assert.equal(SHORT_ANSWER_MAX_BYTES, 8_000);
  assert.ok(bytes(r.content[0].text) <= 8_000, `${what}: ${bytes(r.content[0].text)} bytes of text`);
  assert.ok(bytes(r.structuredContent) <= 8_000, `${what}: ${bytes(r.structuredContent)} bytes of structuredContent`);
};

test("about_data with no topic: a short list under 8 KB with every source, and what tells them apart", async () => {
  for (const [what, tools] of Object.entries(SERVERS)) {
    for (const r of [tools.call("about_data", {}), await tools.callAsync("about_data", {})]) {
      small(r, what);
      const { structuredContent: s, content: [{ text }] } = r;
      valid("about_data", s);
      assert.equal(s.short_list, true);
      assert.match(text, /This is the short list\. For the full entry of a source .* with its topic/);
      assert.deepEqual(s.topics, DS.sources.map((x) => x.id));
      assert.deepEqual(s.sources.map((x) => [x.topic, x.title, x.publisher, x.source_url]), DS.sources.map((x) => [x.id, x.title, x.publisher.name, x.source_url]));
      for (const x of s.sources) {
        const line = text.split("\n- ").find((l) => l.includes(`[topic: ${x.topic}]`));
        for (const part of [x.title, `Publisher: ${x.publisher}. BetaNYC modified this data. Official record: ${x.source_url}\n`, `How current: ${x.as_of}`]) assert.ok(line.includes(part), `${x.topic}: ${part}`);
        // The same as in the full entry, which is as it was.
        const full = tools.call("about_data", { topic: x.topic }).structuredContent;
        assert.ok(!("short_list" in full));
        assert.equal(Object.keys(full.sources[0]).length, 20, "every field");
        for (const k of Object.keys(x)) assert.deepEqual(x[k], full.sources[0][k], `${x.topic}.${k}`);
      }
    }
  }
});

test("about_data with topic all: every source in full, whatever the size", () => {
  const { structuredContent: s, content: [{ text }] } = SERVERS["no copies"].call("about_data", { topic: "all" });
  valid("about_data", s);
  assert.ok(!("short_list" in s) && bytes(text) > SHORT_ANSWER_MAX_BYTES);
  assert.deepEqual(s.sources.map((x) => [x.topic, Object.keys(x).length]), DS.sources.map((x) => [x.id, 20]));
});

/** A server on another DATA-SOURCES.json: made from this one's sources. */
const withSources = (sources) => createBetanycTools({ serverName: SERVER_NAME, version: "1.0.0", repoUrl: REPO_URL, whatsChangedText: read("WHATS-CHANGED.md"), dataSourcesText: JSON.stringify({ ...DS, sources }) });

test("about_data: the three answers on official, a source left out is reported, and a small server keeps its full answer", () => {
  const [a, b, c, ...rest] = DS.sources;
  const asIs = { ...a, changes: { changed: false, steps: [], detail: null } };
  const r = withSources([asIs, { ...b, official: false }, { ...c, freshness: { kind: "from-the-future" } }, ...rest]).call("about_data", {});
  const text = r.content[0].text;
  assert.ok(text.includes(`BetaNYC did not modify it. Source: ${a.source_url}`));
  assert.ok(text.includes(`BetaNYC produced this. Built from: ${b.source_url}`));
  assert.deepEqual(r.structuredContent.sources.slice(0, 2).map((s) => [s.official, s.figures_official]), [[true, true], [false, false]]);
  assert.equal(r.structuredContent.short_list, true);
  assert.deepEqual(r.structuredContent.left_out.map((l) => l.topic), [c.id]);
  assert.ok(text.includes(c.id) && r.structuredContent.note.includes(c.id));
  assert.equal(r.structuredContent.sources.length, DS.sources.length - 1);
  valid("about_data", r.structuredContent);
  const one = withSources([a]).call("about_data", {});
  assert.ok(!("short_list" in one.structuredContent) && one.structuredContent.sources[0].coverage);
});

test("whats_changed with no filter: the newest that fit in 8 KB, a count of the rest and how to get them", () => {
  const tools = SERVERS["no copies"];
  const all = tools.call("whats_changed", { limit: 50 }).structuredContent;
  const r = tools.call("whats_changed", {});
  const s = r.structuredContent;
  small(r, "whats_changed");
  valid("whats_changed", s);
  assert.ok(s.returned >= 1 && s.returned < all.returned);
  assert.deepEqual(s.entries, all.entries.slice(0, s.returned), "each entry is whole");
  const rest = all.entries.slice(s.returned);
  const fixes = rest.filter((e) => e.tags.includes("Correction")).length;
  assert.ok(s.note.startsWith(`Showing the newest ${s.returned} of ${all.total_matching}. ${rest.length} older`), s.note);
  assert.ok(fixes > 1 && s.note.includes(`${fixes} of them are corrections`));
  assert.match(s.note, /limit \(max 50\)/);
  assert.match(s.note, /tag "Correction" and limit 50/);
  const fixed = tools.call("whats_changed", { tag: "Correction", limit: 50 }).structuredContent;
  assert.equal(fixed.returned, all.entries.filter((e) => e.tags.includes("Correction")).length, "what the note says to ask for gives them all");
  assert.ok(r.content[0].text.includes(s.note));
  // With a filter or a limit, as before.
  assert.equal(tools.call("whats_changed", { limit: 10 }).structuredContent.returned, Math.min(10, all.total_matching));
  assert.equal(tools.call("whats_changed", { tag: "MCP" }).structuredContent.returned, Math.min(10, all.total_matching));
  // One entry that is too long alone is still shown.
  const long = "x".repeat(4_500);
  const entry = (day) => `## 2026-01-0${day}: Change ${day}\n\n- **Tags:** MCP\n- **What changed:** ${long}\n- **Who it affects:** ${long}\n- **MCP version:** [t 1.0.${day}](CHANGELOG.md)\n`;
  const big = createBetanycTools({ serverName: SERVER_NAME, version: "1.0.0", repoUrl: REPO_URL, whatsChangedText: `# What's changed\n\n- **History begins:** 2026-01-01\n- **Data refresh:** None.\n\n${entry(2)}\n${entry(1)}` }).call("whats_changed", {}).structuredContent;
  assert.deepEqual([big.returned, big.total_matching], [1, 2]);
});

const LIST = {
  version: 1,
  notices: [
    { level: "urgent", servers: ["all"], text: "The source is down.", start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
    { level: "info", servers: ["all"], text: "Come to Open Data Week.", start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
  ],
  latest: { [SERVER_NAME]: "999.0.0" },
};
/** A session: `ask(size)` gives the note on an answer of that many bytes. */
async function session({ list = LIST, ...config } = {}) {
  const sent = [];
  const transport = { send: async (m) => void sent.push(m), onmessage: undefined };
  const notices = createNotices({ serverName: SERVER_NAME, version: "1.10.0", repoUrl: REPO_URL, npmPackage: NPM_PACKAGE, setting: "all", fetchImpl: async () => new Response(JSON.stringify(list)), log: () => {}, ...config });
  withNotices(transport, notices);
  await notices.settled();
  transport.onmessage = () => {};
  transport.onmessage({ jsonrpc: "2.0", id: 0, method: "initialize" });
  let id = 0;
  return async (size, structured = 0) => {
    transport.onmessage({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "any_tool" } });
    const answer = { content: [{ type: "text", text: "x".repeat(size) }], ...(structured ? { structuredContent: { x: "x".repeat(structured) } } : {}) };
    await transport.send({ jsonrpc: "2.0", id, result: answer });
    const { content } = sent.at(-1).result;
    assert.deepEqual(content[0], answer.content[0], "the data is unchanged");
    return content[1]?.text ?? "";
  };
}
const NEWS = /Open Data Week/;
const VERSION = /999\.0\.0/;

test("the note on a large first answer, which may be lost, is shown again until one goes out on a smaller answer", async () => {
  const ask = await session();
  assert.equal(NOTICES_LARGE_ANSWER_BYTES, 40_000);
  // Text and structuredContent count together.
  for (const [text, structured] of [[70_000, 70_000], [25_000, 25_000]]) {
    const note = await ask(text, structured);
    assert.ok(NEWS.test(note) && VERSION.test(note), "on the large answer too: an app that shows it shows the news");
  }
  const third = await ask(500);
  assert.ok(NEWS.test(third) && VERSION.test(third));
  for (const size of [500, 90_000, 500]) {
    const later = await ask(size);
    assert.match(later, /The source is down/, "urgent on every answer");
    assert.ok(!NEWS.test(later) && !VERSION.test(later));
  }
});

test("the note counts in an answer's size: one that is large only with it is shown again", async () => {
  const ask = await session();
  assert.ok(NEWS.test(await ask(39_800)));
  assert.ok(NEWS.test(await ask(500)));
  assert.ok(!NEWS.test(await ask(500)));
});

test("a normal session shows news once, also when its answers are of a usual size", async () => {
  const ask = await session();
  const notes = [];
  for (const size of [15_000, 30_000, 500, 60_000]) notes.push(await ask(size));
  assert.deepEqual(notes.map((n) => NEWS.test(n)), [true, false, false, false]);
  // Nothing to show on a large first answer: news that starts later does not pop up in the middle of a session.
  let list = { ...LIST, notices: [], latest: {} };
  let clock = 0;
  const quiet = await session({ fetchImpl: async () => new Response(JSON.stringify(list)), ticks: () => clock });
  assert.equal(await quiet(90_000), "");
  list = LIST;
  clock = 2 * 60 * 60 * 1000;
  await quiet(10); // starts the hourly read
  await new Promise((r) => setTimeout(r, 20));
  const after = await quiet(10);
  assert.match(after, /The source is down/);
  assert.doesNotMatch(after, NEWS);
});

test("the shared tools' own answers are never large, so news on them counts", () => {
  for (const tools of Object.values(SERVERS)) for (const name of ["about_data", "whats_changed", "about_betanyc"]) assert.ok(bytes(tools.call(name, {})) < NOTICES_LARGE_ANSWER_BYTES);
});

test("the new-version note says how to update, only for a server that is on npm", async () => {
  assert.equal(NPM_PACKAGE, JSON.parse(read("package.json")).name);
  assert.ok(read("src/index.ts").includes("npmPackage: NPM_PACKAGE"));
  const how = UPDATE_EXPLAINED.replace("<npm package>", NPM_PACKAGE);
  assert.ok(how.includes(`${NPM_PACKAGE}@latest`));
  assert.ok((await (await session())(10)).includes(`This copy is 1.10.0. ${how} What's new: ${REPO_URL}/`));
  const notOnNpm = await (await session({ npmPackage: undefined }))(10);
  assert.ok(notOnNpm.includes(`This copy is 1.10.0. What's new: ${REPO_URL}/`));
  assert.doesNotMatch(notOnNpm, /npm|@latest|To update/);
});

test("the shared module's stamp is right", () => {
  const lines = read("src/betanyc-tools.ts").split("\n");
  const [stamp] = lines.splice(1, 1);
  assert.equal(stamp, `// betanyc-shared-sha256: ${createHash("sha256").update(lines.join("\n")).digest("hex")}`);
});
