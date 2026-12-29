/**
 * The City's yearly payroll from BetaNYC's local copy (#99): Citywide Payroll Data (Fiscal Year), which the Office of
 * Payroll Administration publishes on NYC Open Data. It is not Checkbook NYC's payroll (search_payroll), which has one
 * record per payment and no names. There is no live source for it here.
 *
 * One record is one employee at one agency in one fiscal year, names included, as the City publishes them. The file has
 * every field of the City's, and four that BetaNYC added: `agency` and `agency_number` (one name and number for an agency in
 * every year: the City leaves the name out in 2026 and the number out in 2015 to 2017), `total_paid`, and `name_key`, which
 * only the search uses. How they are made is in scripts/local-data/tables.mjs.
 */
import { amounts, BadFilterError, contains, lookupFacts, NotInCopyError, TEXT, yearIn, type CopyTable, type Filter } from "./local-tables.js";
import type { LocalTable } from "./local-store.js";

const DEC = "DECIMAL(18,2)";
const each = (type: string, ...columns: string[]) => Object.fromEntries(columns.map((c) => [c, type]));

/** What amount_min, amount_max and the order go by. */
export const PAY = { total: "total_paid", regular: "regular_gross_paid", overtime: "total_ot_paid", other: "total_other_pay", base_salary: "base_salary" } as const;
export type PayOf = keyof typeof PAY;
/** What is added up. Not the hours: the City counts overtime hours another way since 2023. Not base_salary: it is a rate. */
export const PAYROLL_SUMS = ["regular_gross_paid", "total_ot_paid", "total_other_pay", "total_paid"] as const;

/** A name as `name_key` has it: capitals, no accents, no apostrophes or periods, one space for anything else. The same as the SQL in tables.mjs. */
export const nameWords = (s: string): string[] =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/['’`.]/g, "").replace(/[^A-Z0-9]+/g, " ").trim().split(" ").filter(Boolean);
/** Most words in a name: the City's longest have fewer. */
export const NAME_WORDS = 10;
/** Every word, in any order: "last first" and "first last" are the same question. */
const nameHas = (end: "" | " "): Filter => (c, { p }) => {
  const words = nameWords(c.value ?? "");
  if (!words.length) throw new BadFilterError("name needs at least one letter.");
  // Each word is one more test of 7 million records.
  if (words.length > NAME_WORDS) throw new BadFilterError(`name can have at most ${NAME_WORDS} words. Write one person's name.`);
  return [...new Set(words)].map((w) => {
    // Each word needs a word of its own in the record: LEE LEE is not every LEE, and LI LIN is not every LIN. Of two starts, either
    // one is the start of the other or no word has both. So it is enough that each start has as many words as were asked with it.
    const need = words.filter((x) => (end ? x === w : x.startsWith(w))).length;
    const has = `contains(name_key, ${p(` ${w}${end}`)})`; // quick, and enough for one word
    return need === 1 ? has : `${has} and len(list_filter(string_split(name_key, ' '), lambda x: ${end ? `x = ${p(w)}` : `starts_with(x, ${p(w)})`})) >= ${need}`;
  }).join(" and ");
};

// ─── Agencies ────────────────────────────────────────────────────────────────

/** How the City's file shortens words, and what people call some agencies. */
const LONG: Readonly<Record<string, string>> = {
  DEPT: "DEPARTMENT", ED: "EDUCATION", DOE: "DEPARTMENT EDUCATION", SVCS: "SERVICES", SVC: "SERVICES", SRVS: "SERVICES", SERVICE: "SERVICES", SERV: "SERVICES", BD: "BOARD", IS: "ISLAND", OFF: "OFFICE", SYS: "SYSTEM", DVLPMNT: "DEVELOPMENT", DEV: "DEVELOPMENT",
  HRLY: "HOURLY", QNS: "QUEENS", COU: "COUNTY", FIN: "FINANCE", NARC: "NARCOTICS", DA: "DISTRICT ATTORNEY",
  NYPD: "POLICE DEPARTMENT", FDNY: "FIRE DEPARTMENT", DSNY: "DEPARTMENT SANITATION", NYCHA: "HOUSING AUTHORITY", ACS: "ADMIN CHILDRENS", HPD: "HOUSING PRESERVATION", DOT: "DEPARTMENT TRANSPORTATION", DOC: "DEPARTMENT CORRECTION",
  DEP: "DEPARTMENT ENVIRONMENT", OTI: "TECHNOLOGY INNOVATION", DOITT: "TECHNOLOGY INNOVATION",
};
/** Names people use that share too few words with the file's. By agencyWords, to a payroll number. */
const CALLED: Readonly<Record<string, string>> = {
  "BOROUGH MANHATTAN COMMUNITY COLLEGE": "466", "MANHATTAN DISTRICT ATTORNEY": "901", "NEW YORK COUNTY DISTRICT ATTORNEY": "901", "BROOKLYN DISTRICT ATTORNEY": "903", "STATEN ISLAND DISTRICT ATTORNEY": "905",
  "OFFICE SPECIAL NARCOTICS PROSECUTOR": "906", "SPECIAL NARCOTICS PROSECUTOR": "906",
};
const SMALL = new Set(["OF", "THE", "AND", "FOR", "NYC", "ON"]);
const agencyWords = (s: string) => nameWords(s).flatMap((w) => (Object.hasOwn(LONG, w) ? LONG[w].split(" ") : [w])).filter((w) => !SMALL.has(w));
/** COMM is Commission and ENVIRONMENT is Environmental: one word is the start of the other. Numbers are whole. */
const sameWord = (asked: string, has: string) => (/\d/.test(asked + has) ? asked === has : has.startsWith(asked) || (has.length >= 3 && asked.startsWith(has)));

interface Agency { name: string; number: string | null }
/** The agencies a name or a payroll number stands for. An agency's own name is that one; other words are every agency that has them all. */
export function agenciesFor(table: Pick<LocalTable, "facts">, asked: string): Agency[] {
  const rows = table.facts[0] ?? [];
  // `agency` is the one name an agency has here, `agency_name` every spelling in the City's file.
  const all = rows.filter((r) => r.k === "agency" && r.n !== null).map((r): Agency => ({ name: String(r.n), number: r.c === null ? null : String(r.c) }));
  const spelled = [...all, ...rows.filter((r) => r.k === "agency_name" && r.n !== null).map((r): Agency => ({ name: String(r.n), number: r.c === null ? null : String(r.c) }))];
  const v = asked.trim().replace(/\s+/g, " ");
  const same = (a: Agency, b: Agency) => (a.number === null && b.number === null ? a.name === b.name : a.number === b.number);
  const own = (list: Agency[]) => all.filter((a) => list.some((b) => same(a, b)));
  if (/^\d+$/.test(v)) {
    const number = v.replace(/^0+(?=\d)/, "");
    // Education has no payroll of its agency code, 040: it has eight others.
    if (number !== "40" || all.some((a) => a.number === "40")) return all.filter((a) => a.number === number);
    return agenciesFor(table, "Department of Education");
  }
  const withAll = (words: string[]) => (words.length ? own(spelled.filter((a) => { const has = agencyWords(a.name); return words.every((w) => has.some((h) => sameWord(w, h))); })) : []);
  // One step at a time, and the first that finds an agency is the answer: with fewer words, others fit too ("Finance" is also Campaign Finance).
  const plain = v.replace(/\b(the )?city of new york\b|\bnew york city('s)?\b|\bnyc\b/gi, " ").replace(/\s+/g, " ").replace(/^[\s,-]+|[\s,-]+$/g, "");
  const names = [...new Set([v, plain])];
  for (const name of names) {
    const exact = own(spelled.filter((a) => a.name.toUpperCase() === name.toUpperCase()));
    if (exact.length) return exact;
    const number = CALLED[agencyWords(name).join(" ")];
    if (number) return all.filter((a) => a.number === number);
  }
  const steps = [...names.map(agencyWords)];
  // The file has "HOUSING PRESERVATION & DVLPMNT", without the Department that is in its full name.
  for (const general of [["MAYORS"], ["SMALL"], ["DEPARTMENT", "OFFICE", "AGENCY", "COUNTY"]]) steps.push(steps.at(-1)!.filter((w) => !general.includes(w)));
  for (const words of steps) {
    const found = withAll(words);
    if (found.length) return found;
  }
  return [];
}
const agencyIs: Filter = (c, { p, table }) => {
  const found = agenciesFor(table, c.value ?? "");
  if (!found.length) throw new NotInCopyError(`The City's payroll file has no agency "${(c.value ?? "").slice(0, 60)}"`, 'Write its name in full or its payroll number, or leave it out and use group_by="agency" to see them all.');
  return `(${found.map((a) => (a.number === null ? `agency = ${p(a.name)}` : `agency_number = ${p(a.number)}`)).join(" or ")})`;
};

/** One of the values the file has, in any case. The error lists them. */
const oneOf = (column: string, what: string, also: Readonly<Record<string, string>> = {}): Filter => (c, { p, lookup }) => {
  const v = (c.value ?? "").trim().replace(/\s+/g, " ").toUpperCase();
  const known = [...new Set(lookup(column).flatMap((k) => (k.name === null ? [] : [k.name.toUpperCase()])))].sort();
  const value = known.includes(v) ? v : also[v];
  if (!value || !known.includes(value)) throw new NotInCopyError(`The City's payroll file has no ${what} "${(c.value ?? "").slice(0, 40)}"`, `It has ${known.join(", ")}.`);
  return `upper(${column}) = ${p(value)}`;
};

// ─── The table ───────────────────────────────────────────────────────────────

/** The City's own fields, in its own order and under its own names. */
const CITY_FIELDS = [
  "fiscal_year", "payroll_number", "agency_name", "last_name", "first_name", "mid_init", "agency_start_date", "work_location_borough", "title_description", "leave_status_as_of_june_30",
  "base_salary", "pay_basis", "regular_hours", "regular_gross_paid", "ot_hours", "total_ot_paid", "total_other_pay",
];
export const ADDED_FIELDS = ["agency", "agency_number", "total_paid"];

export const ANNUAL_PAYROLL: CopyTable & { columns: string } = {
  spec: {
    name: "payroll-annual",
    columns: {
      ...each("SMALLINT", "fiscal_year"),
      ...each("DATE", "agency_start_date"),
      ...each("VARCHAR", "payroll_number", "agency_name", "last_name", "first_name", "mid_init", "work_location_borough", "title_description", "leave_status_as_of_june_30", "pay_basis", "agency", "agency_number", "name_key"),
      ...each(DEC, "base_salary", "regular_hours", "regular_gross_paid", "ot_hours", "total_ot_paid", "total_other_pay", "total_paid"),
    },
    facts: lookupFacts({ fiscal_year: null, agency: "agency_number", agency_name: "agency_number", work_location_borough: null, pay_basis: null, leave_status_as_of_june_30: null }),
  },
  source: "annual-payroll-copy",
  years: "fiscal_year",
  title: "the City's yearly payroll file (Citywide Payroll Data, on NYC Open Data)",
  note: "It has fiscal years {years}.",
  changes: "wrote the City's file into a smaller one, every record and field kept; added one agency name and number for all years, and total_paid (regular, overtime and other pay together); no amounts changed",
  disclaimer:
    "\n\n---\n⚠️ Data disclaimer: The Office of Payroll Administration makes this file from what City agencies enter. " +
    "It can have mistakes and gaps. Check important figures on NYC Open Data, or ask the agency with a FOIL request.",
  filters: {
    fiscal_year: yearIn("fiscal_year"),
    name: nameHas(" "),
    name_starts: nameHas(""),
    agency: agencyIs,
    title: contains("title_description"),
    borough: oneOf("work_location_borough", "borough", { "STATEN ISLAND": "RICHMOND", "THE BRONX": "BRONX" }),
    pay_basis: oneOf("pay_basis", "pay basis"),
    leave_status: oneOf("leave_status_as_of_june_30", "leave status"),
    ...Object.fromEntries(Object.values(PAY).map((c) => [c, amounts(c)])),
  },
  groups: {
    agency: { sql: "agency" }, title: { sql: "title_description" }, fiscal_year: { sql: "fiscal_year", byTime: true }, borough: { sql: "work_location_borough" },
  },
  columns: [...CITY_FIELDS, ...ADDED_FIELDS].map((c) => TEXT(c)).join(", "),
};
