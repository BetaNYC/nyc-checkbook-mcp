/**
 * follow_the_money: from one organization to its City Council awards, its City contracts and what the City paid it, by fiscal year
 * (BetaNYC/New-York-City-Budget#365). All of it is from BetaNYC's copies; nothing is asked live.
 *
 * Checkbook NYC has no EIN. The link between an award and a payee is the list of names in data/council/ (src/council-files.ts). A
 * payee that only looks like the organization is listed, never counted, and between two organizations the caller chooses.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { answerProvenance, GuidanceError, textResult } from "./answers.js";
import { COPY_PROBLEMS } from "./copy-answers.js";
import { centsFrom, CITY_EIN, cleanName, einOf, microsOf, nameKey, type Award, type CouncilFiles, type Group } from "./council-files.js";
import { CITY_CONTRACTS } from "./local-contracts.js";
import { knownIn, LocalStoreError, type LocalSpending } from "./local-spending.js";
import { downloadedOn, type LocalRow, type LocalStore, type LocalTable } from "./local-store.js";

export interface FollowInput { organization: string; ein?: string; fiscal_year?: string; limit: number }

const SEP = "\u001f";
const YEAR = "(year(registration_date) + (month(registration_date) >= 7)::integer)";
/** The kinds of contract that pay a vendor and have an amount. A master agreement's is a ceiling: counted, not added up. */
const KINDS = "kind in ('contract', 'order', 'master') and not is_repeat";
const dollars = (c: bigint) => `${c < 0n ? "-" : ""}${(c < 0n ? -c : c).toString().padStart(3, "0").replace(/(\d\d)$/, ".$1")}`;
const cents = (v: unknown) => BigInt(String(v ?? "0.00").replace(".", ""));

/** A name in Checkbook NYC's files, with what it has there. */
interface Payee { name: string; paid: string; checks: number; contracts: number }
const LOOKED_AT = 300;
const MOST_WORDS = 20;

const wordsOf = (s: string) => s.toUpperCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
/** The payees and vendors whose name has every word, the whole name first. */
async function payeesLike(store: LocalStore, asked: string, signal: AbortSignal): Promise<Payee[]> {
  const words = wordsOf(asked);
  if (!words.length) return [];
  const has = (column: string) => words.map((_, i) => `contains(upper(${column}), $${i + 2})`).join(" and ");
  const values = [asked.trim(), ...words];
  const order = "order by upper(max(name)) = upper($1) desc, amount desc, n desc";
  const of = (column: string, amount: string, only: string) =>
    `select max(name) as name, sum(a)::decimal(38,2)::varchar as paid, sum(k) as n, sum(a) as amount from (select ${column} as name, ${amount} as a, count(*) as k from t where ${only} and ${has(column)} group by ${column}) group by upper(name) ${order} limit ${LOOKED_AT}`;
  const [paid, contracts] = [
    await store.ask("spending", () => [{ sql: of("payee_name", "sum(check_amount)", "not is_sub_vendor"), values }], signal),
    await store.ask(CITY_CONTRACTS.spec.name, () => [{ sql: of("vendor", "0.00", KINDS), values }], signal),
  ];
  const all = new Map<string, Payee>();
  for (const r of paid.results[0]) all.set(String(r.name).toUpperCase(), { name: String(r.name), paid: String(r.paid), checks: Number(r.n), contracts: 0 });
  for (const r of contracts.results[0]) {
    const id = String(r.name).toUpperCase();
    all.set(id, { ...(all.get(id) ?? { name: String(r.name), paid: "0.00", checks: 0 }), contracts: Number(r.n) });
  }
  return [...all.values()];
}

/** The same payees with all they have in both files: each list above is cut on its own, so a name in one can be missing from the other. */
async function counted(store: LocalStore, payees: readonly Payee[], signal: AbortSignal): Promise<{ name: string; paid_in_all_years: string; checks: number; contracts: number }[]> {
  if (!payees.length) return [];
  const values = [payees.map((p) => p.name.toUpperCase()).join(SEP)];
  const of = (column: string, amount: string, only: string) => `select upper(${column}) as name, ${amount}::decimal(38,2)::varchar as paid, count(*) as n from t where ${only} and upper(${column}) in (select unnest(string_split($1, chr(31)))) group by 1`;
  const [paid] = (await store.ask("spending", () => [{ sql: of("payee_name", "sum(check_amount)", "not is_sub_vendor"), values }], signal)).results;
  const [contracts] = (await store.ask(CITY_CONTRACTS.spec.name, () => [{ sql: of("vendor", "0", KINDS), values }], signal)).results;
  return payees.map((p) => {
    const mine = (r: LocalRow) => r.name === p.name.toUpperCase();
    const money = paid.find(mine);
    return { name: p.name, paid_in_all_years: String(money?.paid ?? "0.00"), checks: Number(money?.n ?? 0), contracts: Number(contracts.find(mine)?.n ?? 0) };
  });
}

type Found = { groups: Group[]; payees: string[]; similar: Payee[] } | { choices: { groups: Group[]; payees: Payee[] } };
/** Which organization a name or an EIN is. More than one that fits is a choice for the caller. */
async function find(store: LocalStore, council: CouncilFiles | undefined, asked: string, onlyEin: string | undefined, signal: AbortSignal): Promise<Found> {
  if (onlyEin && !einOf(onlyEin)) throw new GuidanceError("ein must be 9 digits, for example 12-3456789. Leave it out if you do not have it.");
  const all = (council?.groups() ?? []).filter((g) => !onlyEin || g.ein === einOf(onlyEin));
  if (onlyEin && !all.length) throw new GuidanceError(council ? noEin(onlyEin) : NO_COUNCIL_EIN);
  const of = (groups: Group[], similar: Payee[] = []): Found => ({ groups, payees: groups.flatMap((g) => g.payees.map((p) => p.payee_name)), similar });
  const ein = einOf(asked);
  if (ein) {
    const groups = all.filter((g) => g.ein === ein);
    if (!groups.length) throw new GuidanceError(council ? noEin(asked) : NO_COUNCIL_EIN);
    // The City's own is on awards to hundreds of schools and agencies.
    return ein === CITY_EIN && groups.length > 1 ? { choices: { groups, payees: [] } } : of(groups);
  }
  const clean = cleanName(asked);
  // Each word is one more test of 48 million payments.
  if (wordsOf(asked).length > MOST_WORDS) throw new GuidanceError(`organization can have at most ${MOST_WORDS} words. Write the name, or its first words.`);
  if (clean.length < 3) throw new GuidanceError("organization needs a name of at least 3 letters, or an EIN.");
  const key = nameKey(asked);
  // Its own names first: a payee's name can be linked to a group that is written another way.
  const own = key ? all.filter((g) => g.key === key) : [];
  const whole = own.length ? own : all.filter((g) => g.payees.some((p) => nameKey(p.payee_name) === key));
  if (whole.length > 1) return { choices: { groups: whole, payees: [] } };
  if (whole.length === 1 && (whole[0].payees.length || onlyEin)) return of(whole);
  // Only now the payments: this reads the name of every one.
  const like = onlyEin ? [] : await payeesLike(store, asked, signal);
  if (whole.length === 1) return of(whole, like.filter((p) => nameKey(p.name) === key));
  const wholePayees = like.filter((p) => cleanName(p.name) === clean);
  // Two spellings that differ only in signs are not proof of one payee, but the caller wrote exactly this name.
  const written = wholePayees.filter((p) => p.name.toUpperCase() === asked.trim().toUpperCase());
  if (written.length === 1) return { groups: [], payees: [written[0].name], similar: wholePayees.filter((p) => p !== written[0]) };
  const has = (n: string) => ` ${cleanName(n)} `.includes(` ${clean} `);
  const some = all.filter((g) => g.names.some(has) || g.payees.some((p) => has(p.payee_name)));
  const listed = new Set(all.flatMap((g) => g.payees.map((p) => p.payee_name.toUpperCase())));
  const others = like.filter((p) => !listed.has(p.name.toUpperCase()) && has(p.name));
  if (some.length + others.length === 1) return some.length ? of(some) : { groups: [], payees: [others[0].name], similar: [] };
  return { choices: { groups: some, payees: others } };
}

const noEin = (ein: string) => `No Council award recipient has the EIN ${ein.trim().slice(0, 20)}. Checkbook NYC has no EINs, so ask again with the organization's name alone.`;
const NO_COUNCIL = "This server has no list of City Council awards, so this answer has only payments and contracts.";
const NO_COUNCIL_EIN = "This server has no list of City Council awards, and Checkbook NYC has no EINs. Ask again with the organization's name.";
const CHOICES = 25;

export async function followTheMoney(local: LocalSpending, council: CouncilFiles | undefined, input: FollowInput, signal: AbortSignal): Promise<CallToolResult> {
  if (input.fiscal_year && !/^\d{4}$/.test(input.fiscal_year)) throw new GuidanceError('fiscal_year must be a 4-digit year, for example "2025".');
  try {
    return await answer(local.store, council, input, signal);
  } catch (err) {
    if (signal.aborted) throw new LocalStoreError("canceled", "the question was canceled");
    if (!(err instanceof LocalStoreError)) throw err;
    throw new GuidanceError(
      err.problem === "unavailable"
        ? "This tool needs BetaNYC's copies of the City's spending and contracts, and one of them is not available on this server right now. For payments alone use search_spending with payee_name."
        : (COPY_PROBLEMS("the City's spending and contracts")[err.problem] ?? err.message)
    );
  }
}

async function answer(store: LocalStore, council: CouncilFiles | undefined, { organization: asked, ein: onlyEin, fiscal_year: year, limit }: FollowInput, signal: AbortSignal): Promise<CallToolResult> {
  const [spending, contracts] = [await store.table("spending", signal), await store.table(CITY_CONTRACTS.spec.name, signal)];
  const covered = knownIn(spending).years;
  if (year && !covered.includes(Number(year))) throw new GuidanceError(`BetaNYC's copy of the spending has fiscal years ${covered[0]} to ${covered.at(-1)}. Ask about one of them.`);
  const found = await find(store, council, asked, onlyEin, signal);
  const copies = {
    payments: `BetaNYC's copy of Checkbook NYC spending, downloaded ${downloadedOn(spending)}`,
    contracts: `BetaNYC's copy of Checkbook NYC's registered City contracts, downloaded ${downloadedOn(contracts)}`,
    ...(council ? { council_awards: `BetaNYC's file of City Council awards and its list of payee names, copied ${council.date}, from https://github.com/BetaNYC/New-York-City-Budget at commit ${council.commit.slice(0, 7)}` } : {}),
  };
  const done = (json: Record<string, unknown>) => result(json, spending, contracts, council);

  if ("choices" in found) {
    const { groups: organizations, payees } = found.choices;
    const more = organizations.length + payees.length;
    if (!more) {
      return done({ asked, answered_from: copies, found: "nothing", message: `No Council award recipient, City payee or City vendor has "${asked.slice(0, 80)}" in its name. That is not proof that the City never paid it: it can be under another name. Try fewer words, or the legal name.`, notes: council ? [] : [NO_COUNCIL] });
    }
    return done({
      asked, answered_from: copies, found: "more than one",
      message:
        (einOf(asked) === CITY_EIN ? "This is the City of New York's own EIN. The Council's file has it on awards to its schools, agencies and others, so it is not one organization. " : "More than one organization fits, and this tool does not guess. ") +
        "Pick one and call again with its name exactly as written here, and its ein if it has one.",
      council_award_recipients: organizations.slice(0, CHOICES).map((o) => ({ ein: o.ein, name: o.names[0], ...(o.names.length > 1 ? { other_names: o.names.slice(1, 6) } : {}), awards: o.rows.length, linked_payees: o.payees.length })),
      payees_not_linked_to_an_award: await counted(store, payees.slice(0, CHOICES), signal),
      ...(organizations.length > CHOICES || payees.length > CHOICES ? { showing: `The first ${CHOICES} of each. ${organizations.length.toLocaleString("en-US")} recipients and ${payees.length.toLocaleString("en-US")}${payees.length >= LOOKED_AT ? " or more" : ""} payees fit: write more of the name to see others.` } : {}),
      notes: council ? [] : [NO_COUNCIL],
    });
  }

  const { groups, payees, similar } = found;
  const org = groups.length ? groups[0].ein && einOf(asked) ? [...groups].sort((a, b) => b.rows.length - a.rows.length)[0] : groups[0] : undefined;
  const names = [...new Set(payees.map((n) => n.toUpperCase()))];
  const values = [names.join(SEP), ...(year ? [year] : [])];
  const mine = (column: string) => `upper(${column}) in (select unnest(string_split($1, chr(31))))`;
  const inYear = (sql: string) => (year ? ` and ${sql} = $2::integer` : "");
  let [byYear, byPayee, vendorYears, list]: LocalRow[][] = [[], [], [], []];
  if (names.length) {
    const where = `${mine("payee_name")} and not is_sub_vendor${inYear("fiscal_year")}`;
    const vendors = `${mine("vendor")} and ${KINDS}${inYear(YEAR)}`;
    [byYear, byPayee] = (await store.ask("spending", () => [
      { sql: `select fiscal_year as y, sum(check_amount)::decimal(38,2)::varchar as amount, count(*) as n from t where ${where} group by 1 order by 1`, values },
      { sql: `select max(payee_name) as name, sum(check_amount)::decimal(38,2)::varchar as amount, count(*) as n from t where ${where} group by upper(payee_name) order by sum(check_amount) desc`, values },
    ], signal)).results;
    const part = (kind: string, name: string) => `count(*) filter (kind = '${kind}') as ${name}, coalesce(sum(current_amount) filter (kind = '${kind}'), 0)::decimal(38,2)::varchar as ${name}_amount`;
    [vendorYears, list] = (await store.ask(CITY_CONTRACTS.spec.name, () => [
      { sql: `select ${YEAR} as y, ${part("contract", "contracts")}, ${part("order", "orders")}, count(*) filter (kind = 'master') as master_agreements from t where ${vendors} group by 1 order by 1`, values },
      {
        sql:
          "select contract_id, kind, coalesce(vendor, '') as vendor, coalesce(agency, '') as agency, coalesce(purpose, '') as purpose, current_amount::varchar as current_amount, spent_to_date::varchar as spent_to_date, " +
          `coalesce(start_date::varchar, '') as start_date, coalesce(end_date::varchar, '') as end_date, coalesce(registration_date::varchar, '') as registration_date, coalesce(${YEAR}::varchar, '') as registered_in_fiscal_year ` +
          `from t where ${vendors} order by registration_date desc nulls last, t.current_amount desc, contract_id limit ${limit}`,
        values,
      },
    ], signal)).results;
  }
  const awardsOf = (g: Group) => (council?.awardsOf(g) ?? []).filter((a) => !year || a.fiscal_year === year);
  const awards = groups.flatMap(awardsOf);
  // Asked by a name: what else has its EIN. Asked by the EIN: each name apart.
  const others = org?.ein && groups.length === 1 ? (council?.groups() ?? []).filter((g) => g.ein === org.ein && g !== org) : [];
  const linked = groups.flatMap((g) => g.payees);

  // One row per year.
  const years = [...new Set([...byYear, ...vendorYears].map((r) => (r.y === null ? "not registered yet" : String(r.y))).concat(awards.map((a) => a.fiscal_year), year ?? []))].sort();
  // A year a file does not have is not a year with nothing.
  const awardYears = council?.years() ?? new Set<string>();
  const firstContract = Number(contracts.facts[0].find((r) => r.k === "first year")?.n);
  let unknown = !!council && !year && covered.some((y) => !awardYears.has(String(y)));
  const known = <T,>(has: boolean, value: T, what: string): T | string => {
    if (has) return value;
    unknown = true;
    return `not known: the ${what} does not have this year`;
  };
  // The year asked for can be one that a file lacks: then its total is not known either.
  const statusOf = (list: readonly Award[]) => known(!year || awardYears.has(year), byStatus(list), "awards file");
  const contractsKnown = !year || Number(year) >= firstContract;
  const rows = years.map((y) => {
    const real = /^\d{4}$/.test(y);
    const paid = byYear.find((r) => String(r.y) === y);
    const c = vendorYears.find((r) => (r.y === null ? "not registered yet" : String(r.y)) === y);
    return {
      fiscal_year: y,
      ...(council ? { council_awards: !real ? [] : known(awardYears.has(y), byStatus(awards.filter((a) => a.fiscal_year === y)), "awards file") } : {}),
      city_payments: !real ? "by year only: see the other rows" : known(paid !== undefined || covered.includes(Number(y)), { amount: paid ? String(paid.amount) : "0.00", checks: Number(paid?.n ?? 0) }, "spending copy"),
      contracts_registered: known(!real || Number(y) >= firstContract, {
        contracts: Number(c?.contracts ?? 0), contracts_amount: String(c?.contracts_amount ?? "0.00"), orders: Number(c?.orders ?? 0), orders_amount: String(c?.orders_amount ?? "0.00"), master_agreements: Number(c?.master_agreements ?? 0),
      }, "contracts copy"),
    };
  });
  const total = byYear.reduce((n, r) => n + cents(r.amount), 0n);
  const contractCount = vendorYears.reduce((n, r) => n + Number(r.contracts) + Number(r.orders) + Number(r.master_agreements), 0);
  const situation = !org
    ? council
      ? "No Council award recipient is linked to this payee. That is not proof that it never got an award: it can be under another name, or get money through another group."
      : NO_COUNCIL
    : !names.length
      ? `No payment was found under ${groups.length > 1 ? "any name of this EIN" : "this name"}: the list links no City payee to it. That is not proof that the City did not pay it: it can be paid under another name${others.length ? ", or through a sponsor" : ""}.`
      : !byYear.length && !contractCount
        ? `The linked payee has no payments${contractsKnown ? " and no contracts" : ""}${year ? ` in fiscal year ${year}` : ""} in the copies.`
        : !groups.some((g) => g.rows.length)
          ? "This organization is in the list, and has no award in the awards file."
          : "";
  return done({
    asked,
    answered_from: copies,
    organization: { name: org?.names[0] ?? payees[0], ein: org?.ein ?? "", ...(org && org.names.length > 1 ? { other_spellings_in_the_council_file: org.names.slice(1, 11) } : {}) },
    ...(groups.length > 1 ? { names_with_this_ein: namesWithEin(groups, awardsOf, statusOf, byPayee, year) } : {}),
    ...(others.length ? { other_names_with_this_ein_not_counted: otherNames(org!.ein, others, awardsOf, statusOf) } : {}),
    how_the_names_were_matched: org
      ? linked.map((p) => ({ council_name: p.council_name, payee_name: p.payee_name, matched_how: p.matched_how, date: p.date, ...(p.note ? { note: p.note } : {}) }))
      : [{ payee_name: payees[0], matched_how: "the name you wrote is this payee's; no Council award is linked to it" }],
    ...(situation ? { what_is_missing: situation } : {}),
    ...(similar.length ? { payees_with_the_same_name_not_counted: await counted(store, similar.slice(0, CHOICES), signal) } : {}),
    notes: [
      "City payments are everything the City paid this payee, for any reason. They are not proof that a Council award was paid. No award is tied to a contract or a check here: one contract often covers several awards.",
      "Payments, contracts and awards are three views of partly the same money. Never add them together.",
      "Payments leave out sub-vendor records, which repeat money paid to another group. Money that reached this organization through another group is not here.",
      "BetaNYC joined these files by name. Checkbook NYC has no EIN, and the same name does not prove that two records are one organization.",
      ...(unknown ? [`Some years are not in every file: payments are known for fiscal years ${covered[0]} to ${covered.at(-1)}${council ? `, awards for ${[...awardYears].sort().join(", ")}` : ""}. The totals leave out what is not known.`] : []),
      ...(council ? ["Awards are added up apart by status. Cleared means that the City cleared the group to get the money; it does not say that the money was paid. source is the Council's initiative or fund, and source_document is a file in New-York-City-Budget."] : []),
      ...(groups.length > 1 ? [`The Council's file has ${groups.length} names with this EIN, and everything here is for all of them together. names_with_this_ein has each one apart. They can be one organization that changed its name, a fiscal sponsor and the groups it is paid for, or a wrong EIN. For one of them alone, ask with its name.`] : []),
      ...(others.length ? ["This answer is about the name you asked for only. Its EIN has other names too, listed here and not counted. The organization can have changed its name, or a fiscal sponsor can have been paid for it. To see all of them, ask with the EIN."] : []),
      ...(linked.some((p) => p.note) ? ["A payee name here fits another EIN too: see its note. So the payments and contracts can be another organization's, in part or in all."] : []),
      ...(contractCount ? ["A contract is in the year it was registered, which BetaNYC worked out from its date. A master agreement's amount is a ceiling, so it is counted and not added up. Delivery orders are left out: the file has no amounts for them."] : []),
    ],
    totals: { city_payments: dollars(total), checks: byYear.reduce((n, r) => n + Number(r.n), 0), contracts_and_orders_and_master_agreements: known(contractsKnown, contractCount, "contracts copy"), ...(council ? { council_awards: statusOf(awards) } : {}) },
    ...(byPayee.length > 1 ? { payments_by_payee_name: byPayee.map((r) => ({ payee_name: r.name, amount: r.amount, checks: Number(r.n) })) } : {}),
    by_fiscal_year: rows,
    ...(council ? { council_awards_listed: known(!year || awardYears.has(year), `${Math.min(limit, awards.length)} of ${awards.length}, newest year first, then largest`, "awards file"), council_awards: [...awards].sort((a, b) => b.fiscal_year.localeCompare(a.fiscal_year) || (amountOf(b) > amountOf(a) ? 1 : amountOf(b) < amountOf(a) ? -1 : 0)).slice(0, limit) } : {}),
    contracts_listed: known(contractsKnown, `${list.length} of ${contractCount}, newest first${contractCount > list.length ? ". For more, raise limit, or use search_contracts with vendor_name" : ""}`, "contracts copy"),
    contracts: list,
  });
}

const NAMES_SHOWN = 25;
const OTHERS_SHOWN = 10;
type StatusOf = (list: readonly Award[]) => ReturnType<typeof byStatus> | string;
/**
 * Each name of an EIN apart, the one with the most awards first, all of it in the year asked for. What is cut off is added up, so the
 * parts are the total.
 */
function namesWithEin(groups: readonly Group[], awardsOf: (g: Group) => Award[], statusOf: StatusOf, byPayee: readonly LocalRow[], year: string | undefined) {
  const payeesOf = (some: readonly Group[]) => some.flatMap((g) => [...new Set(g.payees.map((p) => p.payee_name.toUpperCase()))]);
  const paidTo = (some: readonly Group[], but: readonly string[] = []) => {
    const names = new Set(payeesOf(some));
    const paid = byPayee.filter((r) => names.has(String(r.name).toUpperCase()) && !but.includes(String(r.name).toUpperCase()));
    return { linked: names.size > 0, cents: paid.reduce((n, r) => n + cents(r.amount), 0n), checks: paid.reduce((n, r) => n + Number(r.n), 0) };
  };
  const money = (p: ReturnType<typeof paidTo>) => (p.linked ? { amount: dollars(p.cents), checks: p.checks } : "no payee is linked to this name");
  const each = groups.map((g) => ({ g, awards: awardsOf(g), paid: paidTo([g]) }));
  const active = each.filter((x) => x.awards.length || x.paid.checks).sort((a, b) => b.awards.length - a.awards.length || (b.paid.cents > a.paid.cents ? 1 : b.paid.cents < a.paid.cents ? -1 : 0));
  const [shown, rest] = [active.slice(0, NAMES_SHOWN), active.slice(NAMES_SHOWN)];
  const without = each.length - active.length;
  const what = typeof statusOf([]) === "string" ? "payments" : "awards or payments";
  // One payee can be linked to two names: its payments are at each of them, and once in the total.
  const linked = payeesOf(shown.map((x) => x.g));
  const twice = byPayee.filter((r) => linked.filter((n) => n === String(r.name).toUpperCase()).length > 1);
  return {
    showing: `${shown.length} of the ${active.length} names with ${what}${year ? ` in fiscal year ${year}` : ""}, ${what === "payments" ? "largest payments" : "most awards"} first${without ? `. ${without} more ${without === 1 ? "name has" : "names have"} no ${what}` : ""}`,
    names: shown.map((x) => ({ name: x.g.names[0], council_awards: statusOf(x.awards), city_payments: money(x.paid) })),
    ...(rest.length ? { names_not_shown: { names: rest.length, council_awards: statusOf(rest.flatMap((x) => x.awards)), city_payments: money(paidTo(rest.map((x) => x.g), linked)) } } : {}),
    ...(twice.length ? { payees_linked_to_more_than_one_name: { payees: twice.map((r) => r.name), note: "The payments to these payees are at each name they are linked to, and only once in the totals. So do not add up the payments of the names." } } : {}),
  };
}
/** What else has the EIN of the name asked for: how many names, and their awards. Not their payments, which are not this group's. */
function otherNames(ein: string, others: readonly Group[], awardsOf: (g: Group) => Award[], statusOf: StatusOf) {
  const each = others.map((g) => ({ g, awards: awardsOf(g) })).filter((x) => x.awards.length).sort((a, b) => b.awards.length - a.awards.length);
  const rest = each.slice(OTHERS_SHOWN);
  const all = statusOf(each.flatMap((x) => x.awards));
  return {
    ein, ...(ein === CITY_EIN ? { note: "This is the City of New York's own EIN. The Council's file has it on awards to its schools, agencies and others." } : {}),
    names: others.length, council_awards: all, ...(typeof all === "string" ? {} : { names_with_awards: each.length }),
    with_the_most_awards: each.slice(0, OTHERS_SHOWN).map(({ g, awards }) => ({ name: g.names[0], council_awards: statusOf(awards) })),
    ...(rest.length ? { names_not_shown: { names: rest.length, council_awards: statusOf(rest.flatMap((x) => x.awards)) } } : {}),
  };
}

/** A few awards have no amount in the document: they are counted, and add nothing. */
const amountOf = (a: Award) => (a.amount.trim() ? microsOf(a.amount) : 0n);
function byStatus(awards: readonly Award[]) {
  const sums = new Map<string, { awards: number; amount: bigint }>();
  for (const a of awards) {
    const status = a.status.trim() ? a.status.trim()[0].toUpperCase() + a.status.trim().slice(1).replace(/^[A-Z]+$/, (x) => x.toLowerCase()) : "not given";
    const s = sums.get(status) ?? { awards: 0, amount: 0n };
    sums.set(status, { awards: s.awards + 1, amount: s.amount + amountOf(a) });
  }
  return [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([status, s]) => ({ status, awards: s.awards, amount: dollars(centsFrom(s.amount)) }));
}

export const COUNCIL_SOURCE = "council-awards";
const TOOL = "follow_the_money";
function result(json: Record<string, unknown>, spending: LocalTable, contracts: LocalTable, council: CouncilFiles | undefined): CallToolResult {
  const at = (t: Pick<LocalTable, "dataDate" | "downloads">, source: string, changes: string) => answerProvenance(TOOL, new Date(), { ...t, def: { source, changes } }).provenance;
  return textResult(
    TOOL,
    {
      ...json,
      other_sources: [
        at(contracts, CITY_CONTRACTS.source, CITY_CONTRACTS.changes),
        ...(council ? [at({ dataDate: council.date, downloads: 1 }, COUNCIL_SOURCE, "put the awards of the City Council's yearly files into one file, and linked recipients to payees by a list of names")] : []),
      ],
    },
    { ...spending, def: { source: "spending-copy", changes: `joined payments, contracts${council ? " and Council awards" : ""} by the organization's name; added up the checks; left out sub-vendor records; no amounts changed` } }
  );
}
