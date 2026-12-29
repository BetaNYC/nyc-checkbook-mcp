// Print the names of every tool the built server lists, as a JSON array, for
// `whats_changed.py about-data check --tools-file` (CI and the release workflow).
// Runs the real registration in memory: no network, no stdio. Needs `npm run build` first.
// sum_spending and follow_the_money are registered only where there are local copies (#32), so this passes them
// (an empty folder: nothing is read from it) to get every tool the server can have.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OTHER_COPIES, registerTools } from "../dist/tools.js";
import { LocalSpending, SPENDING_TABLE } from "../dist/local-spending.js";
import { LocalStore } from "../dist/local-store.js";

const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
registerTools(server, new LocalSpending(new LocalStore("/nonexistent", [SPENDING_TABLE, ...OTHER_COPIES.map((t) => t.spec)], { log: () => {} })));
const client = new Client({ name: "list-tools", version: "0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
const { tools } = await client.listTools();
console.log(JSON.stringify(tools.map((t) => t.name)));
await client.close();
await server.close();
