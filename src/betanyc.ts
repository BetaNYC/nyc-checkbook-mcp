/**
 * whats_changed, about_betanyc and about_data, the three tools BetaNYC adds to each of its MCP
 * servers (betanyc-ai-workspace platform/system/whats-changed-standard.md § 7 and
 * platform/system/about-data-standard.md § 3).
 *
 * betanyc-tools.ts is a copy of the workspace's canonical file: never edit it here. It defines
 * the tools in plain JSON Schema. This server checks every tool's arguments with zod, in one
 * handler (registerTools in src/tools.ts), so this file has zod input schemas equivalent to the
 * module's (same names, types, optional fields, pattern and limits; `tag` is any string,
 * because the module accepts it in any case; `topic` is any string, because the module checks
 * it against this server's topics), and the handlers return the module's answers (text plus
 * structuredContent) unchanged. test/betanyc-tools.test.mjs compares the advertised schemas
 * with the module's field by field, so a change on either side fails.
 *
 * No outputSchema is listed, as before (#76 changed no answer). structuredContent is still
 * returned, and the tests validate it against the module's own outputSchema.
 *
 * WHATS-CHANGED.md, DATA-SOURCES.json and data.json ship in the npm package (package.json
 * `files`), one level above dist/. The tools read them locally; only the notes (#73) touch the network, in the background.
 * Every Checkbook API source is fetched live. The local copies (#32, #77) give their dates by hooks. smart_search is off
 * unless CHECKBOOK_ENABLE_SMART_SEARCH is set (#25); when it is off, about_data says its
 * source is not available on this server instead of "fetched when you ask" (added in module 1.3.6,
 * unavailableSources).
 */
import { z } from "zod";
import {
  ABOUT_DATA_TOOL,
  BETANYC_INSTRUCTIONS,
  MAX_LIMIT,
  WHATS_CHANGED_TOOL,
  createBetanycTools,
} from "./betanyc-tools.js";
import { VERSION } from "./version.js";

export const SERVER_NAME = "nyc-checkbook-mcp";
/** package.json's name (a test compares them). */
export const NPM_PACKAGE = "@betanyc/nyc-checkbook-mcp";
export const REPO_URL = "https://github.com/BetaNYC/nyc-checkbook-mcp";

/** The DATA-SOURCES.json source behind smart_search, and why it is unavailable when off. */
export const SMART_SEARCH_SOURCE = "smart-search";
export const SMART_SEARCH_OFF_REASON = "smart search is off (CHECKBOOK_ENABLE_SMART_SEARCH is not set)";

/** The DATA-SOURCES.json source behind BetaNYC's local spending copy (#32), and why it is
 * unavailable when no copy is set up. Also the key of its freshness hook. */
export const SPENDING_COPY_SOURCE = "spending-copy";
export const SPENDING_COPY_OFF_REASON = "this server asks the live API for spending (CHECKBOOK_LOCAL_DATA_DIR is not set)";

/** Why a copy other than spending is unavailable when no folder is set up. */
export const COPIES_OFF_REASON = "this server asks the live API for this (CHECKBOOK_LOCAL_DATA_DIR is not set)";
/** The same for the ones this server has no live version of. */
const ONLY_COPIES: readonly string[] = ["nycha-budget-copy", "nycha-revenue-copy", "nycedc-spending-copy", "nycha-spending-copy", "annual-payroll-copy", "council-awards"];
/** The Council awards come with the program or not at all: no setting turns them on. */
export const NO_COUNCIL_REASON = "this server does not have the file, or not the copies it is joined with";
export const ONLY_COPY_OFF_REASON = "this server cannot answer this (CHECKBOOK_LOCAL_DATA_DIR is not set)";
/** The DATA-SOURCES.json ids of every local copy: an answer from one gives the copy's date, not "live". */
export const COPY_SOURCES = [
  SPENDING_COPY_SOURCE, "contracts-copy", "contracts-pending-copy", "nycedc-contracts-copy", "nycha-contracts-copy", "budget-copy", "nycha-budget-copy", "revenue-copy", "nycha-revenue-copy",
  "nycedc-spending-copy", "nycha-spending-copy", "annual-payroll-copy", "council-awards",
] as const;

/** Settings the shared tools depend on. */
export interface BetanycToolsOptions {
  /** Whether smart_search is turned on (smartSearchEnabled()). */
  smartSearch: boolean;
  /** The local copies this server has, by their DATA-SOURCES.json id: each one's date, or null while
   * none is usable. A copy not named here is off. */
  copyDates?: Readonly<Record<string, () => string | null>>;
}

const VENDOR_GUIDE =
  "Vendor names: the contracts API has no vendor-name filter, only vendor_code, and no name-to-code " +
  "lookup. To find a vendor's contracts by name, call search_spending with payee_name, read the " +
  "contract_id from those checks, then call get_contract or search_contracts with it. ";
/** The same on a server with a copy of the contracts, which can be searched by name. */
const VENDOR_GUIDE_COPY =
  "Vendor names: search_contracts takes vendor_name when it answers from BetaNYC's copy. The same name on two " +
  "records does not prove they are the same group. ";

/** Text several tools share, said once here instead of in each description (#59). Each agency
 * code is one Checkbook NYC itself returned for it (#37; test/agency-codes.test.mjs). */
export const CHECKBOOK_GUIDE =
  "Fiscal years: the NYC fiscal year runs July 1 to June 30 and is named for the year it ends " +
  "(FY2025 is July 2024 to June 2025). " +
  "Agency codes are 3 digits, for example '858' for OTI/DoITT, '056' for NYPD, '040' for Education, " +
  "'841' for DOT, '846' for Parks, '057' for FDNY. To check a code, call search_budget with that " +
  "agency_code and page_size 1 and read the agency field. " +
  VENDOR_GUIDE +
  "Many contracts " +
  "are held by resellers, so a product or software name may not match the contract's own vendor. " +
  "Contract field names follow the API's own domain and are not normalized: registered expense and " +
  "all use prime_contract_* names (prime_contract_id, prime_contract_purpose, ...); registered " +
  "revenue and every pending search use plain names (contract_id, purpose, agency, ...).";

/** The server's MCP instructions: what it covers, then the shared module's own instructions
 * (call about_data, about_betanyc and whats_changed). */
export const SERVER_INSTRUCTIONS =
  "NYC spending, contracts, budget, payroll and revenue from Checkbook NYC, the NYC Comptroller's " +
  "financial transparency site, by BetaNYC. " +
  CHECKBOOK_GUIDE +
  " " +
  BETANYC_INSTRUCTIONS;

/** The instructions for a server, with or without a contracts copy. */
export const serverInstructions = (contractsCopy: boolean): string =>
  contractsCopy ? SERVER_INSTRUCTIONS.replace(VENDOR_GUIDE, VENDOR_GUIDE_COPY) : SERVER_INSTRUCTIONS;

/** The shared tools for one server. Throws at startup if DATA-SOURCES.json does not describe
 * this server. */
export function betanycTools(opts: BetanycToolsOptions) {
  return createBetanycTools({
    serverName: SERVER_NAME,
    version: VERSION,
    repoUrl: REPO_URL,
    whatsChangedPath: new URL("../WHATS-CHANGED.md", import.meta.url),
    dataSourcesPath: new URL("../DATA-SOURCES.json", import.meta.url),
    unavailableSources: {
      ...(opts.smartSearch ? {} : { [SMART_SEARCH_SOURCE]: SMART_SEARCH_OFF_REASON }),
      ...Object.fromEntries(
        COPY_SOURCES.filter((id) => !opts.copyDates?.[id]).map((id) => [id, id === SPENDING_COPY_SOURCE ? SPENDING_COPY_OFF_REASON : id === "council-awards" ? NO_COUNCIL_REASON : ONLY_COPIES.includes(id) ? ONLY_COPY_OFF_REASON : COPIES_OFF_REASON])
      ),
    },
    ...(opts.copyDates ? { freshness: { ...opts.copyDates } } : {}),
  });
}

/** The shared tools as a server with the default settings has them (smart search off). */
export const betanyc = betanycTools({ smartSearch: false });

/** The module's own JSON Schema property, for its description and pattern. */
function moduleProperty(name: string): { description: string; pattern?: string } {
  const props = WHATS_CHANGED_TOOL.inputSchema.properties as Record<string, { description: string; pattern?: string }>;
  return props[name];
}

const topicProperty = (ABOUT_DATA_TOOL.inputSchema.properties as Record<string, { description: string }>).topic;

// The messages are the module's own, so an argument error reads the same here as on the
// other BetaNYC servers that have these tools. zod checks the format; the module still checks that a date is real.
const SINCE_MESSAGE = "since must be a real date written YYYY-MM-DD, for example 2026-11-01.";
const LIMIT_MESSAGE = `limit must be a whole number from 1 to ${MAX_LIMIT}.`;

/** zod input schemas equivalent to the module's JSON input schemas (compared in the tests). */
export const BETANYC_INPUT_SCHEMAS = {
  whats_changed: z
    .object({
      since: z
        .string()
        .regex(new RegExp(moduleProperty("since").pattern ?? "^\\d{4}-\\d{2}-\\d{2}$"), SINCE_MESSAGE)
        .optional()
        .describe(moduleProperty("since").description),
      tag: z.string().optional().describe(moduleProperty("tag").description),
      limit: z
        .number({ invalid_type_error: LIMIT_MESSAGE })
        .int(LIMIT_MESSAGE)
        .min(1, LIMIT_MESSAGE)
        .max(MAX_LIMIT, LIMIT_MESSAGE)
        .optional()
        .describe(moduleProperty("limit").description),
    })
    .strict(),
  about_betanyc: z.object({}).strict(),
  // Any string: the module checks the topic against this server's topics, in any case, and
  // refuses a long one without echoing it.
  about_data: z.object({ topic: z.string().optional().describe(topicProperty.description) }).strict(),
};
