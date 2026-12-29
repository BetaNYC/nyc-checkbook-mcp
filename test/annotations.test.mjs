// #50: every tool says it only reads (readOnlyHint) and whether it reaches outside
// (openWorldHint), so an AI app can tell the user without asking. Checked on the real
// tools/list a client sees, so a tool registered without annotations fails here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";
import { assertEveryToolAnnotated, BETANYC_TOOL_NAMES } from "../dist/betanyc-tools.js";

async function listTools() {
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
  registerTools(server);
  const client = new Client({ name: "annotations-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

test("every tool is annotated read-only, with openWorldHint and a title", async () => {
  const tools = await listTools();
  assertEveryToolAnnotated(tools);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true, t.name);
  // The check itself fails on a tool without annotations.
  assert.throws(() => assertEveryToolAnnotated([...tools, { name: "bare_tool" }]), /bare_tool/);
  // Shared module 1.5.1: readOnlyHint must be true, and every tool needs a title.
  const t = tools[0];
  assert.throws(() => assertEveryToolAnnotated([{ ...t, annotations: { ...t.annotations, readOnlyHint: false } }]), /readOnlyHint is not true/);
  assert.throws(() => assertEveryToolAnnotated([{ ...t, title: undefined, annotations: { ...t.annotations, title: undefined } }]), /no title/);
});

test("every Checkbook tool calls the live API (openWorldHint true) and has a title; the yearly payroll has only the copy", async () => {
  for (const t of (await listTools()).filter((t) => !BETANYC_TOOL_NAMES.includes(t.name))) {
    assert.equal(t.annotations.openWorldHint, t.name !== "search_annual_payroll", t.name);
    assert.ok(t.annotations.title, t.name);
  }
});
