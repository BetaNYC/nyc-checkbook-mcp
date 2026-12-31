#!/usr/bin/env node
// Ask Checkbook NYC's live API once for each kind of contract search, and check that each returns a record (#68).
// The third check before a release; see README.md, "Releases".
//
//   npm run check:shapes
//
// Run it once, alone, with no MCP client running: it makes LIVE requests, nine of them, and the limit is for the whole network. Never run
// by the tests or CI. It asks through this server's own tools, so the columns, the pacing and the User-Agent are the ones people get.
//
// Stricter than the server: one request for each search and none tried again, and it stops at the first reply that is not HTTP 200 (or is
// the bot-check page), as probe-api-spec.sh does. Then wait it out, and do NOT run it again to check.
//
// Why: a column the API accepts can still make it return no records (scripts/README.md, defect 8). Only a call that returns one shows that.
// Exit codes: 0 every search returned a record; 1 one did not, or the run was stopped.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { upstreamLocked } from "../dist/checkbook.js";
import { registerTools } from "../dist/tools.js";

/** Between two searches: as long as probe-api-spec.sh waits, on top of the server's own pacing. */
const PAUSE_MS = 1_500;

// NYCHA refuses a search by year alone, so its two searches have a vendor. The year is one that vendor has a record in: a fixed
// year goes wrong when the vendor has none in it (2025, seen 2026-12-31: a true 0).
const NYCHA_VENDOR = { vendor_name: "HOME DEPOT" };
/** A year the record is listed in, or undefined. An empty year would be left out, and the search would pass as the one without a year. */
const yearOf = (r) => [r.start_date, r.approved_date].map((d) => /^\d{4}(?=-)/.exec(d ?? "")?.[0]).find(Boolean);

/** Every search, in order. `from` makes the arguments from the records an earlier search returned, or none when they lack what it needs. */
export const SHAPES = [
  { name: "registered expense", tool: "search_contracts", args: { status: "registered", category: "expense" } },
  // Without fiscal_year: with it, the API is known to return no records (#42).
  { name: "registered revenue", tool: "search_contracts", args: { status: "registered", category: "revenue" } },
  { name: "registered all", tool: "search_contracts", args: { status: "registered", category: "all" } },
  { name: "pending", tool: "search_contracts", args: { status: "pending" } },
  { name: "one revenue contract", tool: "get_contract", from: "registered revenue", args: ([r]) => ({ contract_id: r.contract_id, category: "revenue" }) },
  { name: "NYCHA without fiscal_year", tool: "search_nycha_contracts", args: NYCHA_VENDOR },
  { name: "NYCHA with fiscal_year", tool: "search_nycha_contracts", from: "NYCHA without fiscal_year", args: ([r]) => yearOf(r) && { fiscal_year: yearOf(r), ...NYCHA_VENDOR } },
  { name: "NYCEDC with fiscal_year", tool: "search_nycedc_contracts", args: { fiscal_year: "2025" } },
  { name: "NYCEDC without fiscal_year", tool: "search_nycedc_contracts", args: {} },
];

/** Runs the searches one after another. Gives a line for each to `say`; true when every one returned a record. */
export async function checkShapes({ say = console.log, pause = () => wait(PAUSE_MS) } = {}) {
  const server = new Server({ name: "check-contract-shapes", version: "0" });
  registerTools(server, null); // null: no local copies, whatever the environment says
  const client = new Client({ name: "check-contract-shapes", version: "0" });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  const found = {};
  let failed = 0;
  // The server tries a 5xx again; here a second request for one search is never sent.
  const realFetch = globalThis.fetch;
  let status; // of this search's one request; undefined while none was sent
  globalThis.fetch = async (...request) => {
    if (status !== undefined) throw new Error("one request for each search");
    status = "no reply";
    try {
      const reply = await realFetch(...request);
      await reply.clone().text(); // the whole of it: one cut off in the middle counts as no reply
      status = `HTTP ${reply.status}`;
      return reply;
    } catch (e) {
      status = `no whole reply (${e.message})`;
      throw e;
    }
  };
  try {
    for (const [i, { name, tool, from, args }] of SHAPES.entries()) {
      if (from && !found[from]?.length) {
        failed++;
        say(`FAIL  ${name}: not asked, because "${from}" returned no record to ask about`);
        continue;
      }
      const asked = from ? args(found[from]) : args;
      if (!asked) {
        failed++;
        say(`FAIL  ${name}: not asked, because the record from "${from}" has no date to take the year from`);
        continue;
      }
      if (i) await pause();
      const input = { ...asked, ...(tool === "get_contract" ? {} : { page_size: 1 }) };
      status = undefined;
      const r = await client.callTool({ name: tool, arguments: input }, undefined, { timeout: 180_000 });
      const { text } = r.content[0];
      if (upstreamLocked() || (status !== undefined && status !== "HTTP 200")) {
        // Not the server's words for a 5xx or no reply: they say to try again.
        say(`FAIL  ${name}: ${upstreamLocked() ? text : status}`);
        say(`STOPPED after ${i + 1} of ${SHAPES.length}: that was not a normal reply. Stop, wait it out, and do not run this again to check.`);
        return false;
      }
      // An answer is JSON, then a blank line and the source in words.
      const answer = r.isError ? undefined : JSON.parse(text.slice(0, text.lastIndexOf("\n}\n") + 2));
      found[name] = answer?.records ?? [];
      const ok = found[name].length > 0;
      if (!ok) failed++;
      say(`${ok ? "PASS" : "FAIL"}  ${name}: ${answer ? `${answer.total_records} match, ${found[name].length} returned` : text}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    await client.close();
    await server.close();
  }
  say(failed ? `${failed} of ${SHAPES.length} did not return a record. Look for the cause before asking again.` : `OK: all ${SHAPES.length} returned a record.`);
  return failed === 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = (await checkShapes()) ? 0 : 1;
