#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./tools.js";
import { REPO_URL, SERVER_INSTRUCTIONS, SERVER_NAME } from "./betanyc.js";
import { createNotices, NOTICES_EXPLAINED, withNotices } from "./betanyc-tools.js";
import { VERSION } from "./version.js";

// Version comes from ./version.js (single source, read from package.json) so the
// McpServer version, the User-Agent, and package.json can never drift (issue #22).
// The instructions tell the AI app to call about_data for questions about where the data
// comes from (betanyc-ai-workspace platform/system/about-data-standard.md § 3).
const server = new McpServer({ name: SERVER_NAME, version: VERSION }, { instructions: SERVER_INSTRUCTIONS });

registerTools(server);

// Short notes from BetaNYC (#73): read in the background, never part of the data. BETANYC_NOTICES
// turns them down or off; off makes no request. stdout is the protocol's, so this goes to stderr.
const notices = createNotices({ serverName: SERVER_NAME, version: VERSION, repoUrl: REPO_URL });
if (notices.setting !== "off") process.stderr.write(`${NOTICES_EXPLAINED}\n`);

await server.connect(withNotices(new StdioServerTransport(), notices));
