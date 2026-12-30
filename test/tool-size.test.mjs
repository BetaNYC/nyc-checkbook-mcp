// #56: the tool list and the server instructions are sent to the model on every turn, so
// their size is a cost. Same measure as nyc-311-mcp's test/tool-size.test.mjs
// (toolListSize: JSON of tools/list plus the instructions), on the tools/list a client sees.
//
// Measured 2026-11-18 at 23,122 characters (13 tools, shared module 1.5.0, annotations on
// every tool); the budget is that plus about 4%. If a change needs more, raise it on purpose
// with a dated line here saying why, and put text several tools share in the server
// instructions rather than in each description.
// 2026-11-18, #59: shared text moved from the descriptions into the instructions, which also
// gained the fiscal-year rule and checked agency-code examples; 23,532 characters, budget kept.
// 2026-11-18, review of epic #49: short hints back on the tools that need them (agency code
// examples, vendor names, contract field names), because some AI apps ignore server
// instructions; 23,941 characters, budget kept.
// 2026-12-23, test bench fixes: spending_category lists Checkbook NYC's real codes (an enum),
// and search_nycha_contracts says fiscal_year alone is refused; 24,042 characters, budget
// raised from 24,000 to 24,100 (both are must-have hints on the tool itself).
// 2026-12-27, #77: about_data lists four more topics, one per local copy; 24,157 characters, budget
// raised from 24,100 to 24,300. #80: four more; #81: two more; 24,267 characters, 24,500.
// 2026-12-29, #99: one more tool, search_annual_payroll, with 13 inputs, and its topic; 25,524 characters, 25,800.
// 2026-12-29, shared module 1.7.0: about_data and whats_changed say that they give a short answer when nothing is asked for; 25,883 characters, 26,000.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";
import { SERVER_INSTRUCTIONS } from "../dist/betanyc.js";
import { toolListSize } from "../dist/betanyc-tools.js";

const BUDGET_CHARS = 26_000;

test("tools/list plus server instructions stay within the size budget", async () => {
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
  registerTools(server);
  const client = new Client({ name: "tool-size-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const { tools } = await client.listTools();
    const size = toolListSize(tools, SERVER_INSTRUCTIONS);
    assert.ok(size <= BUDGET_CHARS, `tools/list JSON + instructions is ${size} characters, over the ${BUDGET_CHARS} budget`);
  } finally {
    await client.close();
    await server.close();
  }
});
