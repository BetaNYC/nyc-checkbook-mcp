/**
 * Two small files made in BetaNYC's New-York-City-Budget repository, copied into data/council/ here for follow_the_money (#365 there):
 *   payee_names.csv        ein, council_name, payee_name, matched_how, date, note: which Checkbook NYC payee a Council award recipient is
 *   council_awards.csv.gz  fiscal_year, ein, recipient_name, amount, source, sponsor, agency, status, mocs_id, source_document: one row per award
 *   about.json             {"date": "YYYY-MM-DD", "commit": "..."}: the day the two were copied, and the commit they are from
 * To replace them, copy all three. Without them the tool still answers on payments and contracts, and says that it has no awards.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export interface PayeeName { ein: string; council_name: string; payee_name: string; matched_how: string; date: string; note: string }
export interface Award { fiscal_year: string; ein: string; recipient_name: string; amount: string; source: string; sponsor: string; agency: string; status: string; mocs_id: string; source_document: string }
/** One organization: every name it has in the two files, the most used first. `sameEin`: for the City's EIN, the other names under it. */
export interface Organization { ein: string; names: string[]; payees: PayeeName[]; awards: Award[]; sameEin: string[] }
export interface CouncilFiles { date: string; commit: string; organizations: () => Organization[] }
/** The City of New York's own EIN: on awards to its schools, agencies and others. Never one organization. */
export const CITY_EIN = "136400434";

/** A CSV file as records, by its header. Quotes, line breaks inside them and a byte order mark are fine. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') cell += s[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") (row.push(cell), (cell = ""));
    else if (c === "\n") (row.push(cell.replace(/\r$/, "")), rows.push(row), (row = []), (cell = ""));
    else cell += c;
  }
  if (cell || row.length) (row.push(cell.replace(/\r$/, "")), rows.push(row));
  const [header = [], ...rest] = rows;
  return rest.filter((r) => r.some((v) => v !== "")).map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ""])));
}

/** A name to compare by: capitals, and one space for anything that is not a letter or a digit. */
export const cleanName = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/['’`.]/g, "").replace(/[^A-Z0-9]+/g, " ").trim();
/** The same without the words that say only what kind of company it is. */
export const coreName = (s: string): string => cleanName(s).split(" ").filter((w) => !["THE", "INC", "INCORPORATED", "CORP", "CORPORATION", "LLC", "LTD"].includes(w)).join(" ");
export const einOf = (s: string): string => (/^\s*\d{2}-?\d{7}\s*$/.test(s) ? s.replace(/\D/g, "") : "");
/** An amount in millionths of a dollar: the Council's sheet has shares of an award such as 19586.250890154875, and cents would lose
 * some when many are added up. Throws on what is not an amount, so that a bad file is seen and not added up. */
export function microsOf(s: string): bigint {
  const m = /^(-|\()?\$?([\d,]+)(?:\.(\d+))?\)?$/.exec(s.trim());
  if (!m) throw new Error(`"${s.slice(0, 20)}" is not an amount`);
  const digits = (m[3] ?? "").padEnd(7, "0");
  const n = BigInt(m[2].replaceAll(",", "")) * 1_000_000n + BigInt(digits.slice(0, 6)) + (digits[6] >= "5" ? 1n : 0n);
  return m[1] ? -n : n;
}
/** The same in cents, rounded. */
export const centsFrom = (micros: bigint): bigint => (micros < 0n ? -((-micros + 5_000n) / 10_000n) : (micros + 5_000n) / 10_000n);

function rowsOf<T>(path: string, columns: readonly string[]): T[] {
  const file = readFileSync(path);
  const rows = parseCsv((path.endsWith(".gz") ? gunzipSync(file) : file).toString("utf8"));
  const missing = columns.filter((c) => !(c in (rows[0] ?? {})));
  if (missing.length) throw new Error(`${path} has no ${missing.join(" and ")}`);
  return rows as T[];
}

/** The two files, by organization: an EIN, or for a row without one its name. Undefined when they are not there.
 * An EIN is one organization, which can have changed its name. Only the City's own is not: each name under it is one of its own. */
export function readCouncilFiles(dir: string = fileURLToPath(new URL("../data/council/", import.meta.url))): CouncilFiles | undefined {
  const at = (f: string) => `${dir.replace(/\/$/, "")}/${f}`;
  if (!["payee_names.csv", "council_awards.csv.gz", "about.json"].every((f) => existsSync(at(f)))) return undefined;
  const { date, commit } = JSON.parse(readFileSync(at("about.json"), "utf8")) as { date: string; commit: string };
  // Read at the first question: many servers never get one.
  let read: Organization[] | undefined;
  return { date, commit, organizations: () => (read ??= organizationsOf(at)) };
}

function organizationsOf(at: (f: string) => string): Organization[] {
  const payees = rowsOf<PayeeName>(at("payee_names.csv"), ["ein", "council_name", "payee_name", "matched_how", "date", "note"]);
  const awards = rowsOf<Award>(at("council_awards.csv.gz"), ["fiscal_year", "ein", "recipient_name", "amount", "source", "sponsor", "agency", "status", "mocs_id", "source_document"]);
  const all = new Map<string, Organization>();
  const add = (ein: string, name: string): Organization => {
    const id = einOf(ein) === CITY_EIN ? `${einOf(ein)} ${coreName(name)}` : einOf(ein) || `name ${coreName(name)}`;
    const org = all.get(id) ?? { ein: einOf(ein), names: [], payees: [], awards: [], sameEin: [] };
    if (!org.names.includes(name)) org.names.push(name);
    all.set(id, org);
    return org;
  };
  for (const a of awards) {
    if (a.amount.trim()) microsOf(a.amount);
    a.fiscal_year = a.fiscal_year.replace(/^\s*FY\s*(\d\d)?(\d\d)\s*$/i, (_, c = "20", y) => c + y);
    add(a.ein, a.recipient_name).awards.push(a);
  }
  for (const p of payees) add(p.ein, p.council_name).payees.push(p);
  const organizations = [...all.values()];
  for (const o of organizations) {
    const used = new Map<string, number>();
    for (const a of o.awards) used.set(a.recipient_name, (used.get(a.recipient_name) ?? 0) + 1);
    o.names.sort((a, b) => (used.get(b) ?? 0) - (used.get(a) ?? 0));
  }
  const city = organizations.filter((o) => o.ein === CITY_EIN);
  for (const o of city) o.sameEin = city.filter((x) => x !== o).map((x) => x.names[0]);
  return organizations;
}
