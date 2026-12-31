/**
 * search_budget with group_by="budget_line": each line of the City's budget, with the checks paid from it (BetaNYC/New-York-City-Budget#366).
 *
 * BetaNYC joins two of its copies: the budget and the spending. They have no key in common, so a line is a fiscal year, an agency, a
 * department and a budget code, and all four must be the same. Spending writes the code with its name after it ("2301 (CHARTER
 * SCHOOLS)"), so its first four characters are the code. An agency is the same by its code or by any name the budget has for that code:
 * the spending file has no code for some agencies. Payroll, capital and sub-vendor records are left out of the spending.
 * The README has how much of the spending matches, by year.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { answerProvenance, GuidanceError, showing, textResult } from "./answers.js";
import type { Criteria } from "./checkbook.js";
import { copyOrLive, usedCopyOnly } from "./copy-answers.js";
import { CITY_BUDGET } from "./local-budget.js";
import { knownIn, LOCAL_PAGE_MAX, LocalStoreError, type LocalSpending } from "./local-spending.js";
import { downloadedOn, type LocalRow, type LocalStore, type LocalTable } from "./local-store.js";
import { aboutTable, whereOf } from "./local-tables.js";
import { valueCriteria } from "./requests.js";

export const BUDGET_LINE = "budget_line";
const SUMS = ["adopted", "modified", "committed", "encumbered", "cash_expense"] as const;
const DEPARTMENT = "upper(trim(department))";
/** Between the values of a list sent as one parameter. */
const SEP = "\u001f";
const listed = (n: number) => `(select unnest(string_split($${n}, chr(31))))`;

interface LineInput {
  fiscal_year?: string;
  keyword?: string;
  entity?: string;
  live?: boolean;
  page: number;
  page_size: number;
}

/** The checks of the lines on one page, by the line they belong to. */
async function checksOf(store: LocalStore, lines: readonly LocalRow[], budget: LocalTable, signal: AbortSignal): Promise<{ table: LocalTable; years: number[]; of: Map<string, LocalRow> } | undefined> {
  // Every name the budget has for a code. A name with two codes stands for none.
  const codeOf = new Map<string, string | undefined>();
  for (const r of budget.facts[0].filter((x) => (x.k === "agency" || x.k === "agency_name") && x.n !== null && x.c !== null)) {
    const name = String(r.n).toUpperCase();
    codeOf.set(name, codeOf.has(name) && codeOf.get(name) !== r.c ? undefined : String(r.c));
  }
  const values = (k: string) => [...new Set(lines.map((l) => String(l[k])))].join(SEP);
  try {
    const { table, results } = await store.ask("spending", () => [
      {
        sql:
          `select fiscal_year as y, agency, agency_code as code, ${DEPARTMENT} as d, upper(left(budget_code, 4)) as bc, ` +
          "sum(check_amount) filter (where spending_category not in ('Payroll', 'Capital Contracts')) as amount, count(*) filter (where spending_category not in ('Payroll', 'Capital Contracts')) as n, " +
          "coalesce(sum(check_amount) filter (where spending_category in ('Payroll', 'Capital Contracts')), 0) as left_out " +
          `from t where not is_sub_vendor and fiscal_year in (select x::smallint from (select unnest(string_split($1, chr(31))) as x)) and upper(left(budget_code, 4)) in ${listed(2)} and ${DEPARTMENT} in ${listed(3)} group by all`,
        values: [values("fiscal_year"), values("budget_code"), values("d")],
      },
    ], signal);
    const of = new Map<string, LocalRow>();
    const cents = (a: unknown) => BigInt(String(a ?? "0.00").replace(".", ""));
    for (const r of results[0]) {
      const agency = codeOf.get(String(r.agency).toUpperCase()) ?? r.code ?? String(r.agency).toUpperCase();
      const key = [r.y, agency, r.d, r.bc].join(SEP);
      const before = of.get(key);
      of.set(key, { n: Number(before?.n ?? 0) + Number(r.n), amount: ((before?.amount as bigint) ?? 0n) + cents(r.amount), left_out: ((before?.left_out as bigint) ?? 0n) + cents(r.left_out) });
    }
    return { table, years: knownIn(table).years, of };
  } catch (e) {
    if (e instanceof LocalStoreError && e.problem === "unavailable") return undefined; // the budget is still an answer
    throw e;
  }
}
const dollars = (c: bigint) => `${c < 0n ? "-" : ""}${(c < 0n ? -c : c).toString().padStart(3, "0").replace(/(\d\d)$/, ".$1")}`;

async function linesFromCopy(store: LocalStore, input: LineInput, criteria: Criteria[], signal: AbortSignal): Promise<CallToolResult> {
  const { page, page_size: pageSize } = input;
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) throw new GuidanceError("page is too large.");
  const line = `fiscal_year, coalesce(agency_code, upper(agency)) as k, ${DEPARTMENT} as d, upper(budget_code) as bc`;
  const { table, results: [[all], lines] } = await store.ask(CITY_BUDGET.spec.name, (t) => {
    const { where, values } = whereOf(CITY_BUDGET, t, [...criteria, ...valueCriteria({ keyword: input.keyword }, { keyword: "keyword" })]);
    // The filters choose lines. A line then has all its records, also the ones without the keyword, or it could not be put beside its checks.
    const grouped =
      `with ${input.keyword ? `wanted as (select distinct ${line} from t where ${where}), ` : ""}g as (select l.fiscal_year, l.k, l.d, l.bc as budget_code, max(agency_name) as agency, max(agency_code) as agency_code, max(trim(department)) as department, ` +
      `max(budget_name) as budget_name, count(*) as records, ${SUMS.map((c) => `sum(${c}) as ${c}`).join(", ")} ` +
      `from (select *, ${line.replace("fiscal_year, ", "")} from t${input.keyword ? "" : ` where ${where}`}) l ${input.keyword ? "join wanted w on w.fiscal_year = l.fiscal_year and w.k = l.k and w.d = l.d and w.bc = l.bc " : ""}group by 1, 2, 3, 4) `;
    return [
      { sql: `${grouped}select count(*) as n, ${SUMS.map((c) => `coalesce(sum(${c}), 0)::decimal(38,2)::varchar as ${c}`).join(", ")} from g`, values },
      { sql: `${grouped}select * from g order by modified desc, fiscal_year desc, k, d, budget_code limit ${pageSize} offset ${offset}`, values },
    ];
  }, signal);
  const total = Number(all.n);
  const spent = lines.length ? await checksOf(store, lines, table, signal) : undefined;
  let matched = 0;
  const groups = lines.map((l) => {
    const found = spent?.of.get([l.fiscal_year, l.k, l.d, l.budget_code].join(SEP));
    const yes = found !== undefined && Number(found.n) > 0;
    if (yes) matched++;
    const why = !spent ? "" : !spent.years.includes(Number(l.fiscal_year)) ? "the spending copy does not have this year" : found ? "only payroll or capital checks" : "no checks with this agency, department and budget code";
    return {
      fiscal_year: String(l.fiscal_year), agency: l.agency ?? "", agency_code: l.agency_code ?? "", department: l.department ?? "", budget_code: l.budget_code ?? "", budget_name: l.budget_name ?? "", budget_records: Number(l.records),
      ...Object.fromEntries(SUMS.map((c) => [c, String(l[c] ?? "0.00")])),
      ...(spent ? { spending_matched: yes ? "yes" : `no: ${why}`, spent: yes ? dollars(found.amount as bigint) : "", checks: Number(found?.n ?? 0), payroll_and_capital_checks_left_out: dollars((found?.left_out as bigint) ?? 0n) } : {}),
    };
  });
  const def = { ...CITY_BUDGET, changes: `${CITY_BUDGET.changes}; added up the records of each budget line${spent ? ", and joined to it the checks of the same year, agency, department and budget code" : ""}` };
  return textResult(
    "search_budget",
    {
      answered_by: aboutTable(CITY_BUDGET, table, ""),
      totals: { budget_lines: total, ...Object.fromEntries(SUMS.map((c) => [c, all[c]])) },
      ...(spent ? { spending_from: { answered_by: `BetaNYC's copy of Checkbook NYC spending, downloaded ${downloadedOn(spent.table)}`, ...answerProvenance("search_spending", new Date(), spent.table).provenance } } : {}),
      notes: [
        "BetaNYC joined two Checkbook NYC files here. adopted, modified, committed, encumbered and cash_expense are from the budget file; spent and checks are added up from the spending file. A line matches when the fiscal year, agency, department and budget code are all the same.",
        ...(spent
          ? [
              "Payroll and capital checks are always left out of spent, and so are sub-vendor records. payroll_and_capital_checks_left_out is what the same line has of those checks. So spent can be far below cash_expense, which has payroll.",
              "Spent can also be more than modified or cash_expense. A check counts in the fiscal year it was written, so a bill from the year before that was paid after July 1 is in this year's spent. That alone does not mean that a line went over its budget.",
              `${matched} of the ${groups.length} lines on this page have matching checks. No match is not proof that nothing was spent: in each fiscal year from 2011 on, 5% to 10% of the City's spending outside payroll and capital matches no budget line, most of it because the check has no budget code.`,
            ]
          : lines.length ? ["The copy of the spending data is not available on this server right now, so there is no spending here."] : []),
        ...(input.keyword ? ["The keyword chose the lines. Each line is shown whole, also its records without the keyword."] : []),
        CITY_BUDGET.adding(table, criteria),
      ],
      group_by: BUDGET_LINE, total_groups: total, page, page_size: pageSize, has_more: total > page * pageSize,
      showing: total === 0 ? "No budget lines match." : showing(total, page, pageSize, groups.length, LOCAL_PAGE_MAX).replace("records", "budget lines"),
      order: "largest modified budget first",
      groups,
    },
    { ...table, def }
  );
}

export function budgetLines(local: LocalSpending | undefined, input: LineInput, criteria: Criteria[], signal: AbortSignal): Promise<CallToolResult> {
  if (input.entity === "nycha") throw new GuidanceError(`group_by="${BUDGET_LINE}" is for the City's budget. Leave out entity.`);
  return copyOrLive(local, CITY_BUDGET, input, usedCopyOnly({ ...input }, ["group_by", "keyword"]), signal, (store) => linesFromCopy(store, input, criteria, signal), async () => {
    throw new GuidanceError(`group_by="${BUDGET_LINE}" works only with BetaNYC's copies.`);
  });
}
