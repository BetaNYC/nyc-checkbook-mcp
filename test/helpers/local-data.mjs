// A small local spending copy for the tests, made with the real build script from a CSV laid out
// like Checkbook NYC's download (its 22 columns, all text). No network.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BUILD = fileURLToPath(new URL("../../scripts/local-data/build-spending.mjs", import.meta.url));
const HEADER = ["Agency", "Associated Prime Vendor", "Budget Code", "Capital Project", "Check Amount", "Contract ID", "Contract Purpose", "Department", "Document ID", "Emerging Business", "Expense Category", "Expense Category Code", "Fiscal year", "Industry", "Issue Date", "M/WBE Category", "MOCS Registered", "Payee Name", "Spending Category", "Sub Contract Reference ID", "Sub Vendor", "Woman Owned Business"];

export const row = (o = {}) => ({
  Agency: "Police Department", "Associated Prime Vendor": "N/A", "Budget Code": "4000 (X)", "Check Amount": "100.00", "Contract ID": "CT105620250000001",
  "Contract Purpose": "PENS", Department: "OTPS", "Document ID": "2025-1-DSB-EFT", "Expense Category": "SUPPLIES", "Expense Category Code": "1000",
  "Fiscal year": "2025", Industry: "Goods", "Issue Date": "2024-08-16", "M/WBE Category": "Non-M/WBE", "Payee Name": "ACME INC",
  "Spending Category": "Contracts", "Sub Vendor": "No", ...o,
});

export const ROWS = [
  row(),
  row(), // an exact repeat: a real payment, kept
  row({ "Check Amount": "0.10", "Payee Name": "Acme Holdings", "Issue Date": "2025-06-30" }),
  row({ "Check Amount": "-50.25", "Document ID": "2025-2-DSB-EFT", "Issue Date": "2024-09-01" }),
  row({ "Check Amount": "70.00", "Payee Name": "SMALL SUB LLC", "Sub Vendor": "Yes", "Associated Prime Vendor": "ACME INC", "M/WBE Category": "Black American" }),
  row({ Agency: "Department of Education", "Check Amount": "9007199254740.93", "Payee Name": "O'BRIEN & 100% \"SONS\"", "Contract ID": "", "M/WBE Category": "Black American", "Spending Category": "Payroll" }),
  row({ Agency: "Department of Education", "Fiscal year": "2024", "Issue Date": "2024-02-29", "Check Amount": "5.00", "M/WBE Category": "Asian American", Industry: "" }),
  row({ Agency: "Office of Administrative Trials & Hearings", "Fiscal year": "2012", "Issue Date": "2012-01-05", "Spending Category": "Trust & Agency" }),
  row({ Agency: "Office of Administrative Trials and Hearings", "Fiscal year": "2012", "Issue Date": "2012-01-06" }),
  row({ Agency: "Department of Environmental Protection", "Fiscal year": "2025", "Check Amount": "7.77" }), // no code: "unresolved"
];

const csv = (rows) =>
  [HEADER, ...rows.map((r) => HEADER.map((h) => r[h] ?? ""))].map((l) => l.map((v) => `"${v.replaceAll('"', '""')}"`).join(",")).join("\n") + "\n";

export const newDir = () => mkdtempSync(join(tmpdir(), "ck-local-test-"));
export const removeDir = (dir) => rmSync(dir, { recursive: true, force: true });

/** A CSV laid out like the download, for tests that run the script themselves. */
export const toCsv = (rows) => csv(rows);
/** Builds one version into `dir` and returns its current.json. */
export function build(dir, { rows = ROWS, date = "2026-12-20", downloads = "2", args = [] } = {}) {
  const work = newDir();
  try {
    const input = join(work, "in.csv");
    writeFileSync(input, csv(rows));
    execFileSync(process.execPath, [BUILD, "--input", input, "--out", dir, "--data-date", date, "--downloads", downloads, "--memory", "500MB", "--threads", "1", ...args], { stdio: ["ignore", "ignore", "pipe"] });
  } finally {
    removeDir(work);
  }
  return readCurrent(dir);
}
export const readCurrent = (dir) => JSON.parse(readFileSync(join(dir, "spending", "current.json"), "utf8"));
export const writeCurrent = (dir, o) => writeFileSync(join(dir, "spending", "current.json"), typeof o === "string" ? o : JSON.stringify(o));
