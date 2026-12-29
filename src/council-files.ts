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
/** One name under one EIN: its spellings, the most used first, its payees in the list, and where its awards are in the file. An EIN can
 * have several of these: an organization that changed its name, the groups of a fiscal sponsor, the City's own schools and agencies, or a
 * wrong EIN in the Council's file. Nothing in the file says which, so a name never gets another name's money. */
export interface Group { ein: string; key: string; names: string[]; payees: PayeeName[]; rows: number[] }
export interface CouncilFiles {
  date: string;
  commit: string;
  groups: () => readonly Group[];
  /** The fiscal years that have awards in the file. */
  years: () => ReadonlySet<string>;
  /** A group's awards, read from the file. */
  awardsOf: (g: Group) => Award[];
}
/** The City of New York's own EIN: on awards to its schools, agencies and others. */
export const CITY_EIN = "136400434";

const [QUOTE, COMMA, LINE, RETURN] = [34, 44, 10, 13];
/** One line of a CSV file from a place in it: its cells, and where the next one starts. Quotes, and line breaks inside them, are fine. */
function lineAt(file: Buffer, from: number): { cells: string[]; next: number } {
  const cells: string[] = [];
  let i = from;
  for (;;) {
    let cell: string;
    if (file[i] === QUOTE) {
      const start = ++i;
      let doubled = false;
      for (; i < file.length; i++) {
        if (file[i] !== QUOTE) continue;
        if (file[i + 1] !== QUOTE) break;
        doubled = true;
        i++;
      }
      cell = file.toString("utf8", start, i++);
      if (doubled) cell = cell.replaceAll('""', '"');
      while (i < file.length && file[i] !== COMMA && file[i] !== LINE) i++;
    } else {
      const start = i;
      while (i < file.length && file[i] !== COMMA && file[i] !== LINE) i++;
      cell = file.toString("utf8", start, file[i - 1] === RETURN && i > start && file[i] !== COMMA ? i - 1 : i);
    }
    cells.push(cell);
    if (file[i] !== COMMA) return { cells, next: i + 1 };
    i++;
  }
}
/** The records of a CSV file by its header, one at a time, each with its place. */
export function* recordsOf(file: Buffer): Generator<{ at: number; record: Record<string, string> }> {
  const head = lineAt(file, file[0] === 0xef && file[1] === 0xbb && file[2] === 0xbf ? 3 : 0);
  const header = head.cells.map((h) => h.trim());
  for (let at = head.next; at < file.length; ) {
    const { cells, next } = lineAt(file, at);
    if (cells.length > 1 || cells[0]) yield { at, record: Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])) };
    at = next;
  }
}

/** A name to search in: capitals, and one space for anything that is not a letter or a digit. */
export const cleanName = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/['’`.]/g, "").replace(/[^A-Z0-9]+/g, " ").trim();
const SAME_WORD: Readonly<Record<string, string>> = {
  CO: "COMPANY", ASSN: "ASSOCIATION", ASSOC: "ASSOCIATION", CTR: "CENTER", CNTR: "CENTER", CTRS: "CENTERS", CENTRE: "CENTER", THEATRE: "THEATER", SVCS: "SERVICES", SVC: "SERVICE", DEPT: "DEPARTMENT",
  FDN: "FOUNDATION", HSG: "HOUSING", INTL: "INTERNATIONAL", NATL: "NATIONAL", UNIV: "UNIVERSITY", CORP: "CORPORATION", ORG: "ORGANIZATION", NYC: "NEWYORKCITY", NY: "NEWYORK",
};
const ENDINGS = new Set(["INC", "INCORPORATED", "CORPORATION", "LLC", "LTD", "LIMITED", "LP", "LLP", "PC", "PLLC", "THE"]);
/** Two spellings of one name have the same key. It is the rule the list of names was made with: clean() in
 * code/build_payee_names.py of BetaNYC/New-York-City-Budget. A branch, a program and "d/b/a" stay: they can be another organization. */
export function nameKey(name: string): string {
  const n = name.replace(/\(\s*[A-Z0-9&. ]{2,9}\s*\)/g, " ").toUpperCase().replaceAll("&", " AND ").replace(/['’`.]/g, "");
  const words = n.replace(/[^A-Z0-9]+/g, " ").trim().split(" ").map((w) => (Object.hasOwn(SAME_WORD, w) ? SAME_WORD[w] : w));
  while (words.length && ENDINGS.has(words.at(-1)!)) words.pop();
  if (words[0] === "THE") words.shift();
  return words.join("");
}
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

const NAME_COLUMNS = ["ein", "council_name", "payee_name", "matched_how", "date", "note"];
const AWARD_COLUMNS = ["fiscal_year", "ein", "recipient_name", "amount", "source", "sponsor", "agency", "status", "mocs_id", "source_document"];
const yearOf = (s: string) => s.replace(/^\s*FY\s*(\d\d)?(\d\d)\s*$/i, (_, c = "20", y) => c + y);

/** The two files. Undefined when they are not there. */
export function readCouncilFiles(dir: string = fileURLToPath(new URL("../data/council/", import.meta.url))): CouncilFiles | undefined {
  const at = (f: string) => `${dir.replace(/\/$/, "")}/${f}`;
  if (!["payee_names.csv", "council_awards.csv.gz", "about.json"].every((f) => existsSync(at(f)))) return undefined;
  const { date, commit } = JSON.parse(readFileSync(at("about.json"), "utf8")) as { date: string; commit: string };
  // Read at the first question: many servers never get one.
  let read: ReturnType<typeof readGroups> | undefined;
  const files = () => (read ??= readGroups(at));
  return { date, commit, groups: () => files().groups, years: () => files().years, awardsOf: (g) => files().awardsOf(g) };
}

function readGroups(at: (f: string) => string) {
  const check = (file: Buffer, columns: readonly string[], name: string) => {
    const { cells } = lineAt(file, file[0] === 0xef ? 3 : 0);
    const missing = columns.filter((c) => !cells.includes(c));
    if (missing.length) throw new Error(`${name} has no ${missing.join(" and ")}`);
  };
  // The awards stay as the bytes of the file, 24 MB, with the place of each row: as 156,544 objects they would take 470 MB.
  const file = gunzipSync(readFileSync(at("council_awards.csv.gz")));
  check(file, AWARD_COLUMNS, "council_awards.csv.gz");
  const list = readFileSync(at("payee_names.csv"));
  check(list, NAME_COLUMNS, "payee_names.csv");

  const all = new Map<string, Group & { used: Map<string, number> }>();
  const years = new Set<string>();
  const add = (ein: string, name: string) => {
    const key = nameKey(name);
    const id = `${einOf(ein)} ${key}`;
    let g = all.get(id);
    if (!g) all.set(id, (g = { ein: einOf(ein), key, names: [], payees: [], rows: [], used: new Map() }));
    return g;
  };
  for (const { at: place, record: a } of recordsOf(file)) {
    if (a.amount.trim()) microsOf(a.amount);
    years.add(yearOf(a.fiscal_year));
    const g = add(a.ein, a.recipient_name);
    g.rows.push(place);
    g.used.set(a.recipient_name, (g.used.get(a.recipient_name) ?? 0) + 1);
  }
  for (const { record } of recordsOf(list)) {
    const p = record as unknown as PayeeName;
    const g = add(p.ein, p.council_name);
    g.payees.push(p);
    if (!g.used.has(p.council_name)) g.used.set(p.council_name, 0);
  }
  const groups: Group[] = [...all.values()].map(({ used, ...g }) => ({ ...g, names: [...used].sort((a, b) => b[1] - a[1]).map(([n]) => n) }));
  const header = lineAt(file, file[0] === 0xef ? 3 : 0).cells;
  const awardsOf = (g: Group): Award[] =>
    g.rows.map((place) => {
      const { cells } = lineAt(file, place);
      const a = Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])) as unknown as Award;
      return { ...a, fiscal_year: yearOf(a.fiscal_year) };
    });
  return { groups, years, awardsOf };
}
