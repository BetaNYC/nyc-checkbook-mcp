// #68: the release check that asks once for each kind of contract search. Offline: fetch is a fake.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkShapes, SHAPES } from "../scripts/check-contract-shapes.mjs";
import { build, newDir, removeDir } from "./helpers/local-data.mjs";
import { buildContracts } from "./helpers/local-tables.mjs";
import { freshUpstream, withFetch } from "./helpers/upstream.mjs";

beforeEach(() => void freshUpstream());

const xml = (rows) => `<response><status><result>success</result></status><result_records><record_count>${rows}</record_count><t>${rows ? "<transaction><contract_id>RCT1</contract_id><start_date>2016-05-20</start_date></transaction>" : ""}</t></result_records></response>`;
/** Runs the check with a fake API; `reply` gets the request's number, from 1, and its body. */
async function run(reply) {
  const [sent, lines] = [[], []];
  let pauses = 0;
  const fake = async (_url, init) => (sent.push(String(init.body)), reply(sent.length, String(init.body)));
  const ok = await withFetch(fake, () => checkShapes({ say: (l) => lines.push(l), pause: async () => void pauses++ }));
  return { ok, sent, lines, pauses };
}

test("nine searches, one request each, with a pause between, and all pass when each returns a record", async () => {
  const dir = newDir();
  try {
    // A good copy on this machine must not answer.
    build(dir);
    buildContracts(dir);
    process.env.CHECKBOOK_LOCAL_DATA_DIR = dir;
    const { ok, sent, lines, pauses } = await run(() => new Response(xml(1)));
    assert.equal(ok, true, lines.join("\n"));
    assert.deepEqual([SHAPES.length, sent.length, pauses], [9, 9, 8]);
    assert.equal(lines.filter((l) => l.startsWith("PASS")).length, 9);
    const domains = sent.map((b) => b.match(/<type_of_data>(\w+)</)[1]);
    assert.deepEqual(domains, [...Array(5).fill("Contracts"), ...Array(2).fill("Contracts_NYCHA"), ...Array(2).fill("Contracts_OGE")]);
    assert.deepEqual(sent.map((b) => b.includes("<name>fiscal_year</name>")), [false, false, false, false, false, false, true, true, false]);
    const asked = (name) => sent.slice(0, 5).map((b) => b.match(new RegExp(`<name>${name}</name>\\s*<type>value</type>\\s*<value>(\\w+)<`))?.[1]);
    assert.deepEqual(asked("status"), ["registered", "registered", "registered", "pending", "registered"]);
    assert.deepEqual(asked("category"), ["expense", "revenue", "all", "expense", "revenue"]);
    assert.match(sent[4], /<value>RCT1<\/value>/, "the contract the revenue search found");
    assert.match(sent[6], /<name>fiscal_year<\/name>\s*<type>value<\/type>\s*<value>2016</, "a year the vendor has a record in");
  } finally {
    delete process.env.CHECKBOOK_LOCAL_DATA_DIR;
    removeDir(dir);
  }
});

test("any reply but a 200, the bot-check page and no reply stop it at once, and nothing is asked twice", async () => {
  for (const reply of [() => new Response("no", { status: 403 }), () => new Response("no", { status: 429 }), () => new Response("<html>_Incapsula_Resource</html>", { headers: { "content-type": "text/html" } }),
    () => new Response("<html>_Incapsula_Resource</html>", { status: 503 }), () => new Response("busy", { status: 500 }), () => new Response("", { status: 302 }), () => { throw new TypeError("fetch failed"); },
    () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("<html>_Incapsula_Resource")), pull: (c) => c.error(new TypeError("terminated")) }), { headers: { "content-type": "text/html" } })]) {
    freshUpstream();
    const { ok, sent, lines } = await run((n) => (n < 3 ? new Response(xml(1)) : reply()));
    assert.deepEqual([ok, sent.length], [false, 3]);
    assert.match(lines.at(-1), /^STOPPED after 3 of 9.*do not run this again to check/);
    assert.match(lines.at(-2), /HTTP \d{3}|no whole reply \((fetch failed|terminated)\)/);
    assert.doesNotMatch(lines.join(), /one request for each search|Try again/);
  }
});

test("a search without a record fails, and the others are still asked", async () => {
  // The revenue search returns nothing, so there is no contract to look up.
  const { ok, sent, lines } = await run((n) => new Response(xml(n === 2 ? 0 : 1)));
  assert.deepEqual([ok, sent.length], [false, 8]);
  assert.deepEqual(lines.filter((l) => l.startsWith("FAIL")).map((l) => l.slice(0, 40)), ["FAIL  registered revenue: 0 match, 0 ret", "FAIL  one revenue contract: not asked, b"]);
  // The API counts records and sends none (#42): the server's own error says so.
  const silent = await run((n) => new Response(n === 1 ? readFileSync(new URL("./fixtures/contracts-revenue-silent-empty.xml", import.meta.url), "utf8") : xml(1)));
  assert.equal(silent.ok, false);
  assert.match(silent.lines[0], /^FAIL {2}registered expense: .*12,?293/);
});

test("the NYCHA search by year is never sent without a year", async () => {
  const dated = (dates) => run((n) => new Response(n === 6 ? xml(1).replace("<start_date>2016-05-20</start_date>", dates) : xml(1)));
  const approved = await dated("<start_date/><approved_date>2022-06-27</approved_date>");
  assert.equal(approved.ok, true, approved.lines.join("\n"));
  assert.match(approved.sent[6], /<name>fiscal_year<\/name>\s*<type>value<\/type>\s*<value>2022</);
  for (const none of ["", "<start_date/><approved_date/>", "<start_date>-</start_date>"]) {
    const { ok, sent, lines } = await dated(none);
    assert.deepEqual([ok, sent.length], [false, 8], none);
    assert.match(lines[6], /^FAIL {2}NYCHA with fiscal_year: not asked.*no date/);
  }
});

test("the README names the command, and nothing runs it by itself", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(read("README.md"), /npm run check:shapes/);
  const { scripts } = JSON.parse(read("package.json"));
  assert.match(scripts["check:shapes"], /check-contract-shapes\.mjs/);
  for (const [name, command] of Object.entries(scripts)) if (name !== "check:shapes") assert.doesNotMatch(command, /check[:-](contract-)?shapes/, name);
  for (const f of ["ci", "data-age", "publish-mcp", "release"]) assert.doesNotMatch(read(`.github/workflows/${f}.yml`), /check[:-](contract-)?shapes/);
});
