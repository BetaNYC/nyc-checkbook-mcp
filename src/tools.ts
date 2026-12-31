/**
 * Tool registration for the NYC Checkbook MCP server.
 *
 * Zod schemas here are the single source of truth for each tool's input
 * schema: tools/list gives them as JSON Schema, and the one tools/call handler
 * (registerTools) parses the arguments with them (#76).
 *
 * The domain contracts (criteria names, response columns, required-field
 * rules, and the smart_search availability handling) match the live
 * CheckbookNYC API as verified in PR #4 (2026-07-06): the Budget year
 * criterion is "year" (not "fiscal_year"); payroll exposes no employee-name
 * fields (the yearly file behind search_annual_payroll has them); smart_search returns a structured unavailability result when the
 * WAF/JS-rendered web endpoint is unusable server-side.
 */

import { z } from "zod";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { getParseErrorMessage } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { callCheckbookApi, smartSearch, DEFAULT_COLUMNS, type Criteria } from "./checkbook.js";
import { BETANYC_INPUT_SCHEMAS, betanycTools, SPENDING_COPY_SOURCE } from "./betanyc.js";
import { localSpendingFromEnv, SUM_GROUPS, type LocalSpending, type SumGroup } from "./local-spending.js";
import { readCouncilFiles, type CouncilFiles } from "./council-files.js";
import { COUNCIL_SOURCE, followTheMoney } from "./follow-money.js";
import { BUDGET_LINE, budgetLines } from "./budget-spending.js";
import { CITY_BUDGET, CITY_REVENUE, NYCHA_BUDGET, NYCHA_REVENUE } from "./local-budget.js";
import { ANNUAL_PAYROLL } from "./local-payroll.js";
import { NYCHA_SPENDING } from "./local-other-spending.js";
import { checkLiveRanges, checkValues, liveLimits } from "./local-tables.js";
import { CITY_CONTRACTS, CITY_PENDING, NYCEDC_CONTRACTS, NYCHA_CONTRACTS } from "./local-contracts.js";
import { readOnlyAnnotations, type ToolAnnotations } from "./betanyc-tools.js";
import { textResult, showing, GuidanceError, guard } from "./answers.js";
import {
  valueCriteria, rangeCriterion, GET_CONTRACT_MAX, runSearch, REVENUE_FISCAL_YEAR_UNSUPPORTED_MESSAGE, isRegisteredRevenueFiscalYear, VENDOR_NAME_UNSUPPORTED_MESSAGE,
  contractsColumns, sendsFiscalYear, nychaTooBroad, NYCHA_FISCAL_YEAR_NOTE, NYCHA_TOO_BROAD_RULE, NYCHA_TOO_BROAD_MESSAGE, FISCAL_YEAR_AMOUNTS_NOTE, nychaContractsColumns,
  nycedcContractsColumns, contractsCriteria, nycedcContractsCriteria, nychaContractsCriteria,
} from "./requests.js";
import {
  pageSchema, pageSizeSchema, fiscalYearSchema, AGENCY_CODE, VENDOR_NAME_TIP, RESELLER_TIP, CONTRACT_FIELDS, agencyCodeSchema, liveSchema, CONTRACTS_COPY_TIP,
  ENTITY_COPY_TIP, COPY_TIP, cityCopyShape, nychaCopyShape, nycedcCopyShape, budgetCopyShape, revenueCopyShape, BUDGET_COPY_TIP, SPENDING_GROUPS, otherSpendingShape, allFieldsShape,
  annualPayrollShape, copyPageSizeSchema, codeFilter, categorySchema, ifCopy, spendingFilters, copyFilters, VENDOR_ALIAS_HINT, strictSchema,
} from "./schemas.js";
import {
  spendingCriteria, spendingPage, SUM_LIMIT_MAX, spendingSum, copyOrLive, checkCategory, checkStatusFilters, cityFromCopy, categoryOf, oneFromCopy, nychaFromCopy, nycedcFromCopy,
  OTHER_COPIES, budgetOrRevenue, checkCityOnly, entitySpending, usedCopyOnly,
} from "./copy-answers.js";

import { annualPayroll } from "./payroll-answers.js";

// For the tests and scripts/check-default-columns.mjs.
export { answerProvenance, failure, showing } from "./answers.js";
export { OTHER_COPIES } from "./copy-answers.js";
export {
  contractsColumns, contractsCriteria, isRegisteredRevenueFiscalYear, NYCHA_FISCAL_YEAR_COLUMNS, nychaContractsColumns, nychaContractsCriteria,
  nycedcContractsColumns, nycedcContractsCriteria, OGE_ALL_YEARS_COLUMNS, rangeCriterion, REVENUE_FISCAL_YEAR_UNSUPPORTED_MESSAGE, SUB_VENDOR_COLUMNS, valueCriteria, VENDOR_NAME_UNSUPPORTED_MESSAGE,
} from "./requests.js";

// ─── smart_search hard-gate (issue #25) ──────────────────────────────────────
// /smart_search is NOT a supported Checkbook NYC API endpoint. It is a
// WAF-fronted (Incapsula), JavaScript-rendered web page — confirmed with the NYC
// Comptroller's office as not-a-supported-endpoint — so the server does NOT call
// it by default. The tool stays registered (so a calling model still discovers it
// and its guidance, and tools/list is unchanged — no breaking surface change),
// but by default the handler fails fast WITHOUT any network call. An operator can
// opt in with CHECKBOOK_ENABLE_SMART_SEARCH=1 (mirrors the standards §7 operator-authorized gate
// above). Gating rather than removing keeps this a minor, not a major, change.

/** True when the operator has opted into the unsupported smart_search endpoint (issue #25). */
export function smartSearchEnabled(): boolean {
  const v = process.env.CHECKBOOK_ENABLE_SMART_SEARCH;
  return v === "1" || v === "true";
}

export const SMART_SEARCH_DISABLED_MESSAGE =
  "smart_search is disabled by default. The checkbooknyc.com /smart_search endpoint " +
  "is NOT a supported Checkbook NYC API endpoint (confirmed with the NYC Comptroller's " +
  "office) — it is a WAF-fronted, JavaScript-rendered web page, not a documented API — so " +
  "this server does not call it by default. Use the structured tools instead: " +
  "search_spending(payee_name=…) to find checks paid to a named vendor, search_contracts " +
  "(by vendor_code / agency_code) for contracts, or the budget/payroll/revenue tools. To opt " +
  "in anyway (it will almost always report unavailable behind the WAF), set the environment " +
  "variable CHECKBOOK_ENABLE_SMART_SEARCH=1.";

// ─── The tools, and the one handler that answers them (#76) ──────────────────

/** One tool: what tools/list says about it, and how it answers. `inputSchema` is the only
 * description of its arguments: tools/list gives it as JSON Schema, and the handler parses with it. */
interface Tool {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.AnyZodObject;
  annotations: ToolAnnotations;
  answer: (input: unknown, signal: AbortSignal) => CallToolResult | Promise<CallToolResult>;
}

/** A Tool whose `answer` takes the arguments as its own schema parses them. */
function defineTool<S extends z.AnyZodObject>(
  name: string,
  about: Pick<Tool, "description" | "annotations"> & { inputSchema: S },
  answer: (input: z.infer<S>, extra: { signal: AbortSignal }) => Promise<CallToolResult>
): Tool {
  return { name, ...about, answer: (input, signal) => answer(input as z.infer<S>, { signal }) };
}

/** The arguments, checked and with defaults filled in, or an error naming each bad one, in the words
 * of the SDK that is installed. A call may leave `arguments` out: that is the same as `{}`. McpServer
 * took it that way in newer SDKs, the ones npx installs, and refused it in 1.29.0. */
async function parseArgs(tool: Tool, args: unknown): Promise<unknown> {
  const parsed = await tool.inputSchema.safeParseAsync(args ?? {});
  if (parsed.success) return parsed.data;
  throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${tool.name}: ${getParseErrorMessage(parsed.error)}`);
}

/**
 * Give the server its tools: this server's Checkbook tools, then whats_changed, about_betanyc and
 * about_data, the three tools BetaNYC adds to each of its MCP servers (src/betanyc.ts).
 * about_data is told whether smart_search is on, so it does not describe an off tool's
 * source as "fetched when you ask".
 *
 * Every call to every tool goes through the one CallToolRequestSchema handler below, as on
 * BetaNYC's other servers, so a change for all tools has one place to go. The words of its errors
 * are the ones the SDK's McpServer used before (test/wire.test.mjs compares them byte for byte).
 */
export function registerTools(server: Server, local: LocalSpending | undefined = localCopiesFromEnv(), council: CouncilFiles | null | undefined = local && councilFiles()): void {
  const names = new Set(local?.store.names);
  const copies = [[SPENDING_COPY_SOURCE, "spending"], ...OTHER_COPIES.map((t) => [t.source, t.spec.name])].filter(([, name]) => names.has(name));
  const shared = betanycTools({
    smartSearch: smartSearchEnabled(),
    ...(local ? { copyDates: { ...Object.fromEntries(copies.map(([id, name]) => [id, () => local.store.peek(name)?.dataDate ?? null])), ...(council && names.has(CITY_CONTRACTS.spec.name) ? { [COUNCIL_SOURCE]: () => council.date } : {}) } } : {}),
  });
  const tools: Tool[] = [
    ...checkbookTools(local, council ?? undefined),
    ...shared.tools.map(({ name, title, description, annotations }) => ({
      name,
      title,
      description,
      annotations,
      inputSchema: BETANYC_INPUT_SCHEMAS[name as keyof typeof BETANYC_INPUT_SCHEMAS],
      answer: (input: unknown) => shared.call(name, input) as CallToolResult,
    })),
  ];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const list = tools.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema: toJsonSchemaCompat(inputSchema, { strictUnions: true, pipeStrategy: "input" }) as { type: "object" },
    annotations,
    execution: { taskSupport: "forbidden" as const },
  }));

  server.registerCapabilities({ tools: { listChanged: true } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: list }));
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const { name, arguments: args } = request.params;
    try {
      const tool = byName.get(name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
      const result = await tool.answer(await parseArgs(tool, args), signal);
      // Two turns of the promise queue, as many as McpServer took here. They let a
      // refusal of a call sent just before this one go out first. That order decides which answer
      // carries BetaNYC's news, which goes out once (withNotices in betanyc-tools.ts).
      await null;
      await null;
      return result;
    } catch (err) {
      // An answer that says it is an error, never a protocol error, so the model can read it.
      return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  });

  // Check the files now, so the first question does not wait for it. Problems go to stderr, and
  // the questions then go to the live API.
  for (const name of names) local?.store.table(name).catch(() => undefined);
}

/** The Council's awards. A bad file must not stop the server: the tool then says that it has none. */
function councilFiles(): CouncilFiles | undefined {
  try {
    return readCouncilFiles();
  } catch (e) {
    process.stderr.write(`Council awards: not used: ${e instanceof Error ? e.message : String(e)}\n`);
    return undefined;
  }
}
/** The most a payroll amount range asks for when amount_max is left out. */
const PAYROLL_MOST = 99999999;
/** Every local copy this server knows, from the folder CHECKBOOK_LOCAL_DATA_DIR names. */
export const localCopiesFromEnv = (env: NodeJS.ProcessEnv = process.env) => localSpendingFromEnv(env, OTHER_COPIES.map((t) => t.spec));

// Every Checkbook tool only reads, and calls the live Checkbook NYC API, so each one is
// readOnlyHint: true, openWorldHint: true (#50). smart_search too: when it is turned on, it
// calls the checkbooknyc.com website. test/annotations.test.mjs fails on a tool without them.
function checkbookTools(local: LocalSpending | undefined, council: CouncilFiles | undefined): Tool[] {
  // `live` is a parameter only where there is a copy to choose against; elsewhere every answer is live.
  const liveShape = ifCopy(local, { live: liveSchema });
  // A store made for spending alone has no contracts copy.
  const contracts = local?.store.names.includes(CITY_CONTRACTS.spec.name) ? local : undefined;
  const others = local?.store.names.includes(NYCHA_SPENDING.spec.name) ? local : undefined;
  const budgets = local?.store.names.includes(CITY_BUDGET.spec.name) ? local : undefined;
  const payroll = local?.store.names.includes(ANNUAL_PAYROLL.spec.name) ? local : undefined;
  return [
    defineTool(
      "smart_search",
      {
        annotations: readOnlyAnnotations(true, "Smart search (off by default)"),
        description:
          "Off unless the server's operator sets CHECKBOOK_ENABLE_SMART_SEARCH=1; while off, it only says which tool to use " +
          "instead. It reads a checkbooknyc.com web page that is not part of the Checkbook NYC API and often blocks programs. " +
          "Use the other tools: search_spending with payee_name for checks to a named vendor, " +
          (contracts ? "search_contracts with vendor_name for a vendor's contracts." : "search_contracts for contracts."),
        inputSchema: strictSchema({
          query: z
            .string()
            .describe("Search term — product name, vendor name, keyword, or phrase"),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe("Max results to return (default 25, max 100)"),
        }),
      },
      async ({ query, limit }) =>
        guard(async () => {
          // Hard-gate (issue #25): do not touch the unsupported endpoint unless the
          // operator has explicitly opted in. Fail fast BEFORE any network call.
          if (!smartSearchEnabled()) {
            throw new GuidanceError(contracts ? SMART_SEARCH_DISABLED_MESSAGE.replace("by vendor_code / agency_code", "by vendor_name / agency_code") : SMART_SEARCH_DISABLED_MESSAGE);
          }
          const result = await smartSearch(query, limit ?? 25);
          if (!result.available) {
            throw new GuidanceError(`Smart search is not available: ${result.reason?.replace(/\.$/, "")}. ${result.fallback ?? ""}`.trim());
          }
          return textResult("smart_search", {
            query,
            total_results: result.total,
            returned: result.results.length,
            showing: showing(result.total, 1, limit ?? 25, result.results.length),
            results: result.results,
          });
        })
    ),

    defineTool(
      "search_contracts",
      {
        annotations: readOnlyAnnotations(true, "Search contracts"),
        description:
          "Search the City's registered and pending contracts by agency, vendor, contract ID, dates, amount, industry, M/WBE category and more. " +
          (contracts ? CONTRACTS_COPY_TIP : "No vendor-name filter (vendor_code only). " + VENDOR_NAME_TIP + " ") +
          "Checkbook NYC's live API gives no records for registered revenue contracts (category 'revenue') with fiscal_year, so that is refused: filter by dates instead.",
        inputSchema: strictSchema({
          status: z
            .enum(["registered", "pending"])
            .optional()
            .default("registered")
            .describe("Contract status (default: registered)"),
          category: categorySchema(["expense", "revenue", "all"], "Contract category (default: expense). " + CONTRACT_FIELDS, contracts),
          fiscal_year: contracts ? fiscalYearSchema.describe("Fiscal year of registration, e.g. '2024' (with live=true, Checkbook NYC's own list for the year)") : fiscalYearSchema,
          agency_code: z
            .string()
            .optional()
            .describe(AGENCY_CODE),
          vendor_name: z
            .string()
            .optional()
            .describe(
              contracts ? `Vendor name, or part of it. ${RESELLER_TIP}` : "NOT SUPPORTED: no vendor-name filter. Use vendor_code. " + VENDOR_NAME_TIP
            ),
          vendor_code: z.string().optional().describe(contracts ? "Vendor identification code. Asks the live API: the copy has no vendor codes" : "Vendor identification code (the only vendor filter for contracts)"),
          contract_id: z
            .string()
            .optional()
            .describe("Contract number, e.g. 'CT185820201424467'"),
          amount_min: z.number().optional().describe("Minimum current contract amount"),
          amount_max: z.number().optional().describe("Maximum current contract amount"),
          start_date_from: z
            .string()
            .optional()
            .describe("Contract start date range begin (YYYY-MM-DD)"),
          start_date_to: z
            .string()
            .optional()
            .describe("Contract start date range end (YYYY-MM-DD)"),
          end_date_from: z
            .string()
            .optional()
            .describe("Contract end date range begin (YYYY-MM-DD)"),
          end_date_to: z
            .string()
            .optional()
            .describe("Contract end date range end (YYYY-MM-DD)"),
          award_method: codeFilter("Award method", contracts),
          mwbe_category: codeFilter("M/WBE category", contracts),
          industry: codeFilter("Industry", contracts),
          contract_type: codeFilter("Contract type", contracts),
          purpose: z
            .string()
            .optional()
            .describe(
              "Words in the contract's purpose"
            ),
          pin: z
            .string()
            .optional()
            .describe(
              "Contract PIN / tracking number"
            ),
          registration_date_from: z
            .string()
            .optional()
            .describe(
              "Registration date range begin (YYYY-MM-DD). Registered contracts only"
            ),
          registration_date_to: z
            .string()
            .optional()
            .describe(
              "Registration date range end (YYYY-MM-DD). Registered contracts only"
            ),
          received_date_from: z
            .string()
            .optional()
            .describe(
              "Received date range begin (YYYY-MM-DD). Pending contracts only"
            ),
          received_date_to: z
            .string()
            .optional()
            .describe(
              "Received date range end (YYYY-MM-DD). Pending contracts only"
            ),
          contract_includes_sub_vendors: z
            .number()
            .int()
            .min(0)
            .max(99)
            .optional()
            .describe(
              "1 = only contracts that include sub-vendors. Registered contracts only. A number: the field of the same name in the records is text and cannot be sent back here"
            ),
          include_sub_vendors: z
            .boolean()
            .optional()
            .default(false)
            .describe(
              "Include sub-vendor / subcontractor detail columns (sub_vendor, " +
                "sub_vendor_mwbe_category, sub_contract_current_amount, etc.) in the response. " +
                "Applies to registered expense/all contracts only; ignored for status='pending' " +
                "and for category='revenue', whose domains list no sub-vendor columns."
            ),
          page: pageSchema,
          page_size: contracts ? copyPageSizeSchema : pageSizeSchema,
          ...ifCopy(contracts, cityCopyShape),
        }, { vendor: contracts ? "'vendor' is not a parameter of search_contracts: use 'vendor_name'." : VENDOR_ALIAS_HINT }),
      },
      async (args, { signal }) =>
        guard(() => {
          const input = contracts ? { ...args, category: args.category ?? (args.records && args.records !== "contracts" ? "expense" : categoryOf(args.contract_id, args.status === "pending")) } : { ...args, category: args.category ?? "expense" };
          if (contracts) checkStatusFilters(input);
          if (contracts && input.contract_id && input.status !== "pending") checkCategory(input.contract_id, args.category);
          return copyOrLive(
          contracts,
          input.status === "pending" ? CITY_PENDING : CITY_CONTRACTS,
          input,
          usedCopyOnly(input, ["vendor_name", "vendor_match", "records", "parent_contract_id", "group_by"]),
          signal,
          (store) => cityFromCopy(store, input, signal),
          async (note) => {
          if (input.vendor_name) {
            throw new GuidanceError(VENDOR_NAME_UNSUPPORTED_MESSAGE);
          }
          const criteria = contractsCriteria(input);
          if (isRegisteredRevenueFiscalYear(criteria)) {
            // Fail fast, no network call (#42 upstream limitation).
            throw new GuidanceError(REVENUE_FISCAL_YEAR_UNSUPPORTED_MESSAGE);
          }
          return runSearch(
            "search_contracts",
            "Contracts",
            contractsColumns(criteria, input.include_sub_vendors),
            criteria,
            input.page,
            input.page_size,
            { ...note, ...(input.status === "registered" && sendsFiscalYear(criteria) ? { note: FISCAL_YEAR_AMOUNTS_NOTE } : {}) },
            contracts && signal
          );
          }
        );
        })
    ),

    defineTool(
      "get_contract",
      {
        annotations: readOnlyAnnotations(true, "Get one contract"),
        description:
          "Look up a single NYC contract by its contract ID. Returns full contract details. " +
          "Use this after finding a contract ID via search_contracts or search_spending. " +
          CONTRACT_FIELDS,
        inputSchema: strictSchema({
          contract_id: z
            .string()
            .describe("Contract ID, e.g. 'CT185820201424467' or 'DO185820252009241'"),
          status: z
            .enum(["registered", "pending"])
            .optional()
            .default("registered")
            .describe("Contract status (default: registered)"),
          category: categorySchema(["expense", "revenue"], "Contract category (default: expense)", contracts),
          ...ifCopy(contracts, { live: liveSchema }),
        }),
      },
      async ({ contract_id, status, category: asked, live }, { signal }) =>
        guard(() => {
          // A pending revenue contract's number does not always say so: with no category given, ask for all of them.
          const category = asked ?? categoryOf(contract_id, !!contracts && status === "pending");
          if (contracts && asked && status !== "pending") checkCategory(contract_id, asked);
          return copyOrLive(
          contracts,
          status === "pending" ? CITY_PENDING : CITY_CONTRACTS,
          { live },
          [],
          signal,
          (store) => oneFromCopy(store, contract_id, status === "pending", asked, signal),
          async (note) => {
          const criteria: Criteria[] = [
            { name: "status", type: "value", value: status },
            { name: "category", type: "value", value: category },
            { name: "contract_id", type: "value", value: contract_id },
          ];
          const result = await callCheckbookApi({
            type_of_data: "Contracts",
            records_from: 1,
            max_records: GET_CONTRACT_MAX,
            criteria,
            // Per (status, category), as search_contracts does (#42). Sending the
            // expense list for category=revenue failed every revenue lookup.
            response_columns: contractsColumns(criteria),
          }, contracts && signal);
          // No `error` field: an upstream failure throws (issue #21) and is
          // surfaced by guard(), so `records` is only ever a genuine result set.
          // Up to GET_CONTRACT_MAX rows (one per version or line), with the count, so a
          // contract with more is never cut off silently (#54).
          return textResult("get_contract", {
            contract_id,
            ...note,
            total_records: result.total_records,
            showing:
              result.total_records > result.records.length
                ? `Showing the first ${result.records.length} of ${result.total_records} records for this contract. ` +
                  `For all of them, use search_contracts with contract_id="${contract_id}" and page/page_size.`
                : showing(result.total_records, 1, GET_CONTRACT_MAX, result.records.length),
            records: result.records,
          });
          }
        );
        })
    ),

    defineTool(
      "search_spending",
      {
        annotations: readOnlyAnnotations(true, "Search spending"),
        description:
          "Search NYC spending (check) records. Filter by agency, payee, contract, date range, amount, or expense category. " +
          "Either fiscal_year or issue_date_from is required." +
          (local ? ` ${COPY_TIP} For totals, use sum_spending.` : "") + (others ? " NYCEDC and NYCHA spending too, with entity; for those no year or date is needed." : ""),
        inputSchema: strictSchema({
          ...(local ? copyFilters : spendingFilters),
          page: pageSchema,
          page_size: local ? copyPageSizeSchema : pageSizeSchema,
          ...liveShape,
          ...ifCopy(local, allFieldsShape),
          ...ifCopy(others, otherSpendingShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          if (others && input.entity && input.entity !== "city") return entitySpending(others, "search_spending", input, spendingCriteria(input), signal);
          checkCityOnly(input);
          if (!input.fiscal_year && !input.issue_date_from) {
            throw new GuidanceError("Either fiscal_year or issue_date_from is required. Give one, for example fiscal_year=\"2026\".");
          }
          return spendingPage(local, "search_spending", spendingCriteria(input), input, signal);
        })
    ),

    defineTool(
      "search_budget",
      {
        annotations: readOnlyAnnotations(true, "Search budget"),
        description: "Search NYC budget data by agency, department, fiscal year, or budget code." + (budgets ? `${BUDGET_COPY_TIP} group_by="budget_line" puts what was spent (checks, without payroll and capital) beside each City budget line.` : ""),
        inputSchema: strictSchema({
          fiscal_year: fiscalYearSchema,
          agency_code: agencyCodeSchema,
          department_code: z.string().optional().describe(budgets ? "Department, by the name the records show (a code asks the live API)" : "Department code"),
          budget_code: z.string().optional().describe("Budget code"),
          page: pageSchema,
          page_size: budgets ? copyPageSizeSchema : pageSizeSchema,
          ...ifCopy(budgets, budgetCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          // The Budget domain's year criterion is named "year", not "fiscal_year".
          const criteria = valueCriteria(input, {
            fiscal_year: "year",
            agency_code: "agency_code",
            department_code: "department_code",
            budget_code: "budget_code",
          });
          if (budgets && input.group_by === BUDGET_LINE) return budgetLines(budgets, input, criteria, signal);
          return budgetOrRevenue(budgets, "search_budget", [CITY_BUDGET, NYCHA_BUDGET], input, criteria, signal, (note) =>
            runSearch("search_budget", "Budget", DEFAULT_COLUMNS["Budget"], criteria, input.page, input.page_size, note, budgets && signal)
          );
        })
    ),

    defineTool(
      "search_payroll",
      {
        annotations: readOnlyAnnotations(true, "Search payroll"),
        description:
          "Search NYC payroll records by agency, job title, pay frequency, pay date, or amount range. " +
          "Requires fiscal_year or calendar_year. " +
          "NOTE: no employee names, and no search by name. Each row is one unnamed payment; several can share " +
          "an agency, title and pay date, so one is not the group's total. " +
          "For an employee by name, or pay for a whole year, use search_annual_payroll.",
        inputSchema: strictSchema({
          fiscal_year: z
            .string()
            .optional()
            .describe("Fiscal year, e.g. '2026'. Either fiscal_year or calendar_year is required."),
          calendar_year: z
            .string()
            .optional()
            .describe("Calendar year, e.g. '2025'. Either fiscal_year or calendar_year is required."),
          agency_code: z
            .string()
            .optional()
            .describe(AGENCY_CODE),
          title: z.string().optional().describe("Job title (partial match)"),
          pay_frequency: z
            .string()
            .optional()
            .describe("Pay frequency, e.g. 'BI-WEEKLY', 'SUPPLEMENTAL'"),
          pay_date_from: z.string().optional().describe("Pay date range start (YYYY-MM-DD)"),
          pay_date_to: z.string().optional().describe("Pay date range end (YYYY-MM-DD)"),
          amount_min: z.number().optional().describe("Minimum payment amount"),
          amount_max: z.number().optional().describe("Maximum payment amount"),
          page: pageSchema,
          page_size: pageSizeSchema,
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          if (!input.fiscal_year && !input.calendar_year) {
            throw new GuidanceError("Either fiscal_year or calendar_year is required. Give one, for example fiscal_year=\"2026\".");
          }
          // Payroll has no copy. A server with copies checks it as it does the other searches: a wrong value is never sent.
          if (local) {
            checkValues(input);
            checkLiveRanges(input, PAYROLL_MOST);
            if (input.agency_code && !/^\d{3}$/.test(input.agency_code)) throw new GuidanceError('search_payroll takes agency_code only as a code, not a name, for example "056". Use the code, or leave it out.');
          }
          const limits = local && liveLimits(input, PAYROLL_MOST);
          const criteria = valueCriteria(input, {
            fiscal_year: "fiscal_year",
            calendar_year: "calendar_year",
            agency_code: "agency_code",
            title: "title",
            pay_frequency: "pay_frequency",
          });
          const payDate = rangeCriterion("pay_date", input.pay_date_from, input.pay_date_to, "1990-01-01", "2099-12-31");
          if (payDate) criteria.push(payDate);
          const amount = rangeCriterion("amount", input.amount_min, input.amount_max, "0", String(PAYROLL_MOST));
          if (amount) criteria.push(amount);
          return runSearch("search_payroll", "Payroll", DEFAULT_COLUMNS["Payroll"], criteria, input.page, input.page_size, limits ? { live_limits: limits } : undefined, local && signal);
        })
    ),

    // Listed without a copy too: it then says that it needs one.
    defineTool(
      "search_annual_payroll",
      {
        annotations: readOnlyAnnotations(false, "Search yearly payroll, with names"),
        description:
          "What City employees were paid in each fiscal year since 2014, by name, agency, job title, borough or pay, with totals; group_by adds up regular, overtime and other pay. " +
          "One record is one employee at one agency in one year, not one person. From BetaNYC's copy of the City's yearly payroll file on NYC Open Data, not from Checkbook NYC. " +
          "For single payments by pay date, use search_payroll." +
          (payroll ? "" : " This server has no copy, so it cannot answer."),
        inputSchema: strictSchema(annualPayrollShape),
      },
      async (input, { signal }) => guard(() => annualPayroll(payroll, input, signal))
    ),

    defineTool(
      "search_revenue",
      {
        annotations: readOnlyAnnotations(true, "Search revenue"),
        description:
          "Search NYC revenue data by agency, revenue category/class/source, fund class, or fiscal year." + (budgets ? BUDGET_COPY_TIP : ""),
        inputSchema: strictSchema({
          fiscal_year: z.string().optional().describe("Fiscal year, e.g. '2026'"),
          budget_fiscal_year: z.string().optional().describe("Budget fiscal year, e.g. '2026'"),
          agency_code: agencyCodeSchema,
          revenue_category: z
            .string()
            .optional()
            .describe(budgets ? "Revenue category, by the name the records show, e.g. TAXES (a 2-character code asks the live API)" : "2-character revenue category code (not the category name)"),
          revenue_class: z.string().optional().describe(budgets ? "Revenue class, by the name the records show (a code asks the live API)" : "Revenue class code"),
          revenue_source: z.string().optional().describe(budgets ? "Revenue source, by the name the records show (a code asks the live API)" : "Revenue source code"),
          fund_class: z.string().optional().describe(budgets ? "Fund class, by the name the records show (a code asks the live API)" : "Fund class code"),
          funding_class: z.string().optional().describe(budgets ? "Funding class, by the name the records show (a code asks the live API)" : "Funding class code"),
          page: pageSchema,
          page_size: budgets ? copyPageSizeSchema : pageSizeSchema,
          ...ifCopy(budgets, revenueCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const criteria = valueCriteria(input, {
            fiscal_year: "fiscal_year",
            budget_fiscal_year: "budget_fiscal_year",
            agency_code: "agency_code",
            revenue_category: "revenue_category",
            revenue_class: "revenue_class",
            revenue_source: "revenue_source",
            fund_class: "fund_class",
            funding_class: "funding_class",
          });
          return budgetOrRevenue(budgets, "search_revenue", [CITY_REVENUE, NYCHA_REVENUE], input, criteria, signal, (note) =>
            runSearch("search_revenue", "Revenue", DEFAULT_COLUMNS["Revenue"], criteria, input.page, input.page_size, note, budgets && signal)
          );
        })
    ),

    defineTool(
      "get_agency_spending",
      {
        annotations: readOnlyAnnotations(true, "Agency spending for a year"),
        description:
          "List one agency's checks in a fiscal year, a page at a time: search_spending with only those two filters. It does not add them up." +
          (local ? ` For totals, use sum_spending. ${COPY_TIP}` : ""),
        inputSchema: strictSchema({
          agency_code: z
            .string()
            .describe(AGENCY_CODE),
          fiscal_year: z.string().describe("Fiscal year, e.g. '2024'"),
          page: pageSchema,
          page_size: local ? copyPageSizeSchema : pageSizeSchema,
          ...liveShape,
          ...ifCopy(local, allFieldsShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const { agency_code, fiscal_year } = input;
          return spendingPage(
            local,
            "get_agency_spending",
            [
              { name: "agency_code", type: "value", value: agency_code },
              { name: "fiscal_year", type: "value", value: fiscal_year },
            ],
            input,
            signal,
            { agency_code, fiscal_year }
          );
        })
    ),

    // Only with a local copy: the live API lists checks but cannot add them up.
    ...(local ? [
      defineTool(
        "sum_spending",
        {
          annotations: readOnlyAnnotations(false, "Add up spending"),
          description:
            "Add up NYC checks: the total and the number of checks (for nycha, of invoice lines) for any mix of filters, and, with group_by, " +
            "the totals by year, month, agency, payee, contract or category. Sub-vendor records are left out, so no money is counted twice. " +
            "Use this for any 'how much' or 'who got the most' question. " + (others ? "NYCEDC and NYCHA too, with entity. " : "") + "From BetaNYC's copy of Checkbook NYC; each answer gives its date.",
          inputSchema: strictSchema({
            ...copyFilters,
            ...ifCopy(others, otherSpendingShape),
            group_by: z.enum((others ? SPENDING_GROUPS : Object.keys(SUM_GROUPS)) as [string, ...string[]]).optional().describe("Break the total down by this"),
            limit: z.number().int().min(1).max(SUM_LIMIT_MAX).optional().default(25).describe(`Groups to list (default: 25, max: ${SUM_LIMIT_MAX})`),
          }),
        },
        async (input, { signal }) => guard(() => {
          if (others && input.entity && input.entity !== "city") return entitySpending(others, "sum_spending", { ...input, page: 1, page_size: input.limit }, spendingCriteria(input), signal, true);
          checkCityOnly(input);
          return spendingSum(local, spendingCriteria(input), input.group_by as SumGroup | undefined, input.limit, signal);
        })
      ),
    ] : []),

    // Only with the copies of the spending and the contracts: it joins them.
    ...(contracts ? [
      defineTool(
        "follow_the_money",
        {
          annotations: readOnlyAnnotations(false, "Follow the money to one organization"),
          description:
            "For one organization: its City Council awards, its City contracts and what the City paid it, by fiscal year. " +
            "Use this for 'this group got a Council award: what has the City paid it?'. Payments are everything the City paid it, not proof that an award was paid. " +
            "If several organizations fit, it lists them to choose from. From BetaNYC's copies, joined by a list of names.",
          inputSchema: strictSchema({
            organization: z.string().max(200, "Write at most 200 letters.").describe("The organization's name, or its EIN, e.g. '12-3456789'"),
            ein: z.string().optional().describe("With a name: its EIN, to choose between organizations of one name"),
            fiscal_year: fiscalYearSchema.describe("One fiscal year, e.g. '2025' (default: all)"),
            limit: z.number().int().min(1).max(200).optional().default(20).describe("How many awards and how many contracts to list (default: 20, max: 200)"),
          }),
        },
        async (input, { signal }) => guard(() => followTheMoney(contracts, council, input, signal))
      ),
    ] : []),

    defineTool(
      "search_nycedc_contracts",
      {
        annotations: readOnlyAnnotations(true, "Search NYCEDC contracts"),
        description:
          "Search the contracts of the Economic Development Corporation (NYCEDC), which Checkbook NYC lists apart from the City's " +
          "under Other Government Entities (OGE). Registered expense contracts only. Filter by fiscal year, " +
          "vendor, entity contract number, OGE agency code, award method, expense category, budget name, " +
          "commodity line, amount, and date ranges." + (contracts ? ` ${ENTITY_COPY_TIP.trim()}` : ""),
        inputSchema: strictSchema({
          fiscal_year: contracts ? fiscalYearSchema.describe("Fiscal year in which the contract starts, e.g. '2024'") : fiscalYearSchema,
          vendor_name: z
            .string()
            .optional()
            .describe(contracts ? `Prime vendor name, or part of it. ${RESELLER_TIP}` : `Prime vendor name (first 3 characters matched). ${RESELLER_TIP}`),
          contract_id: z.string().optional().describe("Contract number"),
          entity_contract_number: z
            .string()
            .optional()
            .describe("OGE entity contract number"),
          other_government_entities_code: z
            .string()
            .optional()
            .describe("OGE agency code (identifies the other government entity)"),
          award_method: codeFilter("Award method", contracts),
          expense_category: z.string().optional().describe("Expense category code"),
          budget_name: z
            .string()
            .optional()
            .describe(contracts ? "Budget name, or part of it" : "Budget name (first 3 characters matched)"),
          commodity_line: z.string().optional().describe("Commodity line code (EDC contracts)"),
          pin: z.string().optional().describe("Contract PIN / tracking number"),
          amount_min: z.number().optional().describe("Minimum current contract amount"),
          amount_max: z.number().optional().describe("Maximum current contract amount"),
          start_date_from: z.string().optional().describe("Start date range begin (YYYY-MM-DD)"),
          start_date_to: z.string().optional().describe("Start date range end (YYYY-MM-DD)"),
          end_date_from: z.string().optional().describe("End date range begin (YYYY-MM-DD)"),
          end_date_to: z.string().optional().describe("End date range end (YYYY-MM-DD)"),
          page: pageSchema,
          page_size: contracts ? copyPageSizeSchema : pageSizeSchema,
          ...ifCopy(contracts, nycedcCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const criteria = nycedcContractsCriteria(input);
          return copyOrLive(contracts, NYCEDC_CONTRACTS, input, usedCopyOnly(input, ["vendor_match", "group_by"]), signal, (store) => nycedcFromCopy(store, input, criteria, signal), (note) =>
            runSearch("search_nycedc_contracts", "Contracts_OGE", nycedcContractsColumns(criteria), criteria, input.page, input.page_size, {
              ...note,
              ...(contracts && (input.vendor_name || input.budget_name) ? { name_note: "The live API matches only the first 3 characters of vendor_name and budget_name, so some of these may be others." } : {}),
            }, contracts && signal)
          );
        })
    ),

    defineTool(
      "search_nycha_contracts",
      {
        annotations: readOnlyAnnotations(true, "Search NYCHA contracts"),
        description:
          "Search the contracts of the New York City Housing Authority (NYCHA), which Checkbook NYC lists apart from the City's, " +
          "down to each release (an order under a contract) and line (an item). Filter by fiscal year, vendor, " +
          "purchase-order type, responsibility center, contract type, industry, amount, and date ranges " +
          "(including approved date). " +
          (contracts
            ? ENTITY_COPY_TIP
            : "Results carry a year field only when you filter by fiscal_year; " +
              "without fiscal_year they carry no year or fiscal-year field. " + NYCHA_TOO_BROAD_RULE + " ") +
          "start_date, end_date, and approved_date are per record.",
        inputSchema: strictSchema({
          fiscal_year: contracts ? fiscalYearSchema.describe("Calendar year of approval (of the start date for a record without one), e.g. '2024'") : fiscalYearSchema,
          vendor_name: z.string().optional().describe(`Vendor name (contains match). ${RESELLER_TIP}`),
          vendor_code: z.string().optional().describe("Vendor number / code"),
          contract_id: z.string().optional().describe("Contract ID"),
          purchase_order_type: z.string().optional().describe(contracts ? "Purchase order type, by the name the records show" : "Purchase order type code"),
          responsibility_center: z.string().optional().describe(contracts ? "Responsibility center, by the name the records show (lines only)" : "Responsibility center code"),
          contract_type: z.string().optional().describe(contracts ? "Contract type, by the name the records show" : "Contract type code"),
          award_method: z.string().optional().describe(contracts ? "Award method, by the name the records show" : "Award method code"),
          industry: z.string().optional().describe(contracts ? "Industry type, by the name the records show" : "Industry type code"),
          other_government_entities_code: z
            .string()
            .optional()
            .describe("NYCHA agency code"),
          purpose: z.string().optional().describe("Contract purpose (contains match)"),
          pin: z.string().optional().describe("PO header ID / PIN"),
          amount_min: z.number().optional().describe(contracts ? "Minimum current amount of each record listed: the contract's, the release's or the line's own, as `records` says" : "Minimum contract amount"),
          amount_max: z.number().optional().describe(contracts ? "Maximum current amount of each record listed" : "Maximum contract amount"),
          start_date_from: z.string().optional().describe("Start date range begin (YYYY-MM-DD)"),
          start_date_to: z.string().optional().describe("Start date range end (YYYY-MM-DD)"),
          end_date_from: z.string().optional().describe("End date range begin (YYYY-MM-DD)"),
          end_date_to: z.string().optional().describe("End date range end (YYYY-MM-DD)"),
          approved_date_from: z
            .string()
            .optional()
            .describe("Release approved date range begin (YYYY-MM-DD)"),
          approved_date_to: z
            .string()
            .optional()
            .describe("Release approved date range end (YYYY-MM-DD)"),
          page: pageSchema,
          page_size: contracts ? copyPageSizeSchema : pageSizeSchema,
          ...ifCopy(contracts, nychaCopyShape),
        }),
      },
      async (input, { signal }) =>
        guard(() => {
          const criteria = nychaContractsCriteria(input);
          return copyOrLive(contracts, NYCHA_CONTRACTS, input, usedCopyOnly(input, ["vendor_match", "records", "group_by"]), signal, (store) => nychaFromCopy(store, input, criteria, signal), async (note) => {
            if (nychaTooBroad(criteria)) throw new GuidanceError(NYCHA_TOO_BROAD_MESSAGE);
            return runSearch("search_nycha_contracts", "Contracts_NYCHA", nychaContractsColumns(criteria), criteria, input.page, input.page_size, { ...note, ...(sendsFiscalYear(criteria) ? { note: NYCHA_FISCAL_YEAR_NOTE } : {}) }, contracts && signal);
          });
        })
    ),
  ];
}
