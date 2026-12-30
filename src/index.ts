#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { localCopiesFromEnv, registerTools } from "./tools.js";
import { NPM_PACKAGE, REPO_URL, SERVER_NAME, serverInstructions } from "./betanyc.js";
import { connectNotices } from "./betanyc-tools.js";
import { VERSION } from "./version.js";

// Version comes from ./version.js (single source, read from package.json) so the
// server version, the User-Agent, and package.json can never drift (issue #22).
// The instructions tell the AI app to call about_data for questions about where the data
// comes from (betanyc-ai-workspace platform/system/about-data-standard.md § 3).
const local = localCopiesFromEnv();
const server = new Server({ name: SERVER_NAME, version: VERSION }, { instructions: serverInstructions(local !== undefined) });

registerTools(server, local);

// Short notes from BetaNYC (#73): read in the background, never part of the data. BETANYC_NOTICES
// turns them down or off; off makes no request. stdout is the protocol's, so this goes to stderr.
const transport = connectNotices(new StdioServerTransport(), { serverName: SERVER_NAME, version: VERSION, repoUrl: REPO_URL, npmPackage: NPM_PACKAGE });
await server.connect(transport);
