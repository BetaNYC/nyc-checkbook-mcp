// Small local copies of the tables other than spending, made with the real build script from CSVs laid
// out like Checkbook NYC's downloads. No network.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { TABLES } from "../../scripts/local-data/tables.mjs";
import { newDir, removeDir } from "./local-data.mjs";

const BUILD = fileURLToPath(new URL("../../scripts/local-data/build-table.mjs", import.meta.url));

export const toCsv = (table, rows, columns = TABLES[table].columns) =>
  [columns, ...rows.map((r) => columns.map((h) => r[h] ?? ""))].map((l) => l.map((v) => `"${v.replaceAll('"', '""')}"`).join(",")).join("\n") + "\n";

/** Builds one table into `dir`. */
export function buildTable(dir, table, rows, { date = "2026-12-20", expect = rows.length, columns, second, again } = {}) {
  const work = newDir();
  try {
    const input = join(work, "in.csv");
    writeFileSync(input, toCsv(table, rows, columns));
    const input2 = join(work, "in2.csv");
    if (second) writeFileSync(input2, toCsv(table, second, [...TABLES[table].columns, "Surprise"]));
    execFileSync(process.execPath, [BUILD, "--table", table, "--input", input, ...(second ? ["--input", input2] : []), ...(again ? ["--input", relative(process.cwd(), input)] : []), "--out", dir, "--data-date", date, "--expect-rows", String(expect), "--memory", "500MB", "--threads", "1"], { stdio: ["ignore", "ignore", "pipe"] });
  } finally {
    removeDir(work);
  }
}

export const city = (o = {}) => ({
  "Document Code": "CT1", "Prime Contract ID": "CT105620250000001", "Contract Class": "EXPENSE/GENERAL CONTRACT", "Contract Includes Sub Vendors": "No", "Vendor Record Type": "Prime Vendor",
  "Prime Vendor": "ACME INC", "Prime Vendor M/WBE Category": "Non-M/WBE", "Prime Contract Purpose": "PENS", "Prime Contract Current Amount": "100.00", "Prime Contract Original Amount": "90.00",
  "Prime Vendor Spend to Date": "10.00", "Prime Contract Start Date": "2024-07-01", "Prime Contract End Date": "2025-06-30", "Prime Contract Registration Date": "2024-08-01",
  "Prime Contracting Agency": "Police Department", "Prime Contract Version": "1", "Parent Contract ID": "-", "Prime Contract Type": "PROGRAMS", "Prime Contract Award Method": "SOLE SOURCE",
  "Prime Contract Industry": "Goods", "Prime Contract PIN": "PIN1", "% Covid Spending": "-", "Prime Woman Owned Business": "No ", "Prime Emerging Business": "No ",
  "Sub Vendor": "-", "Sub Vendor M/WBE Category": "-", "Sub Contract Purpose": "-", "Subcontract Status": "-", "Sub Contract Industry": "-", "Sub Contract Current Amount": "0.00",
  "Sub Contract Original Amount": "0.00", "Sub Vendor Paid To Date": "0.00", "Sub Contract Start Date": "-", "Sub Contract End Date": "-", "Sub Contract Reference ID": "-",
  "Sub Woman Owned Business": "No ", "Sub Emerging Business": "No ", ...o,
});
export const sub = (o = {}) =>
  city({
    "Vendor Record Type": "Sub Vendor", "Prime Contract Current Amount": "0.00", "Prime Contract Original Amount": "0.00", "Prime Vendor Spend to Date": "0.00", "Contract Includes Sub Vendors": "Yes",
    "Prime Contract ID": "CT185020250000002", "Prime Contracting Agency": "Department of Design and Construction", "Prime Vendor": "Acme Builders", "Sub Vendor": "SMALL SUB LLC",
    "Prime Contract Registration Date": "2025-07-01",
    "Sub Vendor M/WBE Category": "Black American", "Sub Contract Purpose": "PAINT", "Subcontract Status": "ACCO Approved Subcontract", "Sub Contract Industry": "Construction Services",
    "Sub Contract Current Amount": "40.00", "Sub Vendor Paid To Date": "4.00", "Sub Contract Start Date": "2025-01-02", "Sub Contract Reference ID": "001", ...o,
  });
const delivery = (n, o = {}) =>
  city({
    "Document Code": "DO1", "Prime Contract ID": `DO10402025000000${n}`, "Prime Contracting Agency": "Department of Education", "Parent Contract ID": "MA104020200000003", "Prime Contract Current Amount": "0.00",
    "Prime Contract Original Amount": "0.00", "Prime Contract Start Date": "", "Prime Contract End Date": "", "Prime Contract Registration Date": "", "Prime Contract Type": "", "Prime Contract Award Method": "",
    "Prime Contract Industry": "", "Prime Vendor Spend to Date": `${n}.50`, ...o,
  });
export const CITY = [
  city(),
  city({ "Prime Contract ID": "CT185020250000002", "Prime Contracting Agency": "Department of Design and Construction", "Prime Vendor": "Acme Builders", "Prime Contract Current Amount": "900000.10", "Prime Contract Registration Date": "2025-07-01", "Contract Includes Sub Vendors": "Yes", "Prime Contract Industry": "Construction Services", "Prime Vendor M/WBE Category": "Asian American" }),
  sub(),
  sub({ "Sub Vendor": "ACME PAINT", "Sub Vendor M/WBE Category": "Women (Non-Minority)", "Subcontract Status": "ACCO Rejected Subcontract", "Sub Contract Current Amount": "60.00", "Sub Contract Reference ID": "002" }),
  city({ "Document Code": "MA1", "Prime Contract ID": "MA104020200000003", "Prime Contracting Agency": "Department of Education", "Prime Contract Current Amount": "5000.00", "Prime Vendor Spend to Date": "3.00", "Prime Contract Registration Date": "2020-06-30", "Prime Contract Start Date": "2020-07-01" }),
  city({ "Document Code": "CTA1", "Prime Contract ID": "CTA105620250000004", "Parent Contract ID": "MMA185720200000009", "Prime Contract Current Amount": "70.00", "Prime Contract Purpose": "BRIDGE WORK", "Prime Contract PIN": "PIN2", "Prime Contract End Date": "2119-12-31" }),
  // The same subcontract again, word for word, and once more under a second M/WBE category.
  sub(), sub({ "Sub Vendor M/WBE Category": "Women (Non-Minority)" }),
  // A sub-vendor's record without its contract.
  sub({ "Prime Contract ID": "CT185820140000099", "Prime Contracting Agency": "Department of Information Technology and Telecommunications", "Sub Vendor": "ORPHAN SUB", "Prime Contract Award Method": "GRANTS", "Prime Contract Type": "LOANS", "Sub Vendor M/WBE Category": "Non-M/WBE", "Sub Contract Current Amount": "0.00", "Sub Vendor Paid To Date": "0.00", "Prime Contract Registration Date": "", "Prime Vendor": "" }),
  // A sub-vendor row without the registration date its contract has.
  sub({ "Sub Vendor": "NO DATE LLC", "Sub Contract Reference ID": "003", "Prime Contract Registration Date": "", "Prime Contract Award Method": "", "Prime Contract Type": "OTHERS", "Sub Vendor M/WBE Category": "Non-M/WBE", "Sub Contract Current Amount": "1.00", "Sub Vendor Paid To Date": "0.00" }),
  delivery(1),
  delivery(2, { "Prime Vendor": "OTHER CO" }),
  city({ "Document Code": "RCT1", "Prime Contract ID": "RCT184620250000005", "Prime Contracting Agency": "Department of Parks and Recreation", "Prime Vendor": "HOT DOG STAND", "Prime Contract Current Amount": "11.00", "Prime Vendor Spend to Date": "0.00" }),
  // One contract four times, as in the real download: the latest version with the most spent is the contract.
  ...[["2", "1.00"], ["21", "7.00"], ["21", "1.00"], ["2", "7.00"]].map(([v, s]) => city({ "Prime Contract ID": "CT182620210000006", "Prime Contracting Agency": "Department of Environmental Protection", "Prime Vendor": "O'BRIEN & 100% SONS", "Prime Contract Version": v, "Prime Vendor Spend to Date": s, "Prime Contract Registration Date": "2020-12-15" })),
];
export const pending = (o = {}) => ({
  Agency: "City Council", "Award Method": "COMPETITIVE BID", "Contract ID": "CTR10220270000001", "Contract Type": "PROGRAM", "Current Amount": "12.00", "Document Code": "CTR", "End Date": "2027-06-30", Industry: "Goods",
  "Original Amount": "10.00", "Original Modified": "Modified", "Prime Vendor": "ACME INC", "Prime M/WBE Category": "Non-M/WBE", Purpose: "TEA", "Received Date": "2026-12-01", "Start Date": "2026-07-01", Version: "2",
  "Woman Owned Business": "No ", "Emerging Business": "No ", ...o,
});
export const edc = (o = {}) => ({
  "Award Method": "SOLE SOURCE", "Budget Name": "FERRY", "Commodity Line": "1", "Contract ID": "CTA180120250000001", "Contract Industry": "Goods", "Contract Type": "OTHERS", "Current Amount": "500.00", "Document Code": "CTA1",
  "End Date": "2026-01-01", "Entity Contract #": "E1", "Original Amount": "400.00", "Other Government Entities": "NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION", "Prime Vendor": "Skanska USA", Purpose: "BOATS",
  "Spent to date": "0", "Start Date": "2024-07-01", Version: "3", ...o,
});
export const nycha = (kind, o = {}) => {
  const level = { Agreement: "Contract", Release: "Release", Line: "Line" }[kind];
  const amounts = Object.fromEntries(["Contract", "Release", "Line"].flatMap((k) => ["Current Amount", k === "Line" ? "Original amount" : "Original Amount", "Invoiced Amount"].map((m) => [`${k} ${m}`, k === level ? "20.00" : "-"])));
  return {
    "Contract ID": "BA1000001", "Purchase Order Type": "BLANKET AGREEMENT", "Record Type": kind, "Number of Releases": kind === "Agreement" ? "2" : "-", "Release Number": kind === "Agreement" ? "-" : "1",
    "Line Number": kind === "Line" ? "1" : "-", "Item Category": "-", "Item Description": kind === "Line" ? "SOAP" : "-", "Quantity Ordered": "-", "Shipment Number": "-", "Responsibility Center": kind === "Line" ? "RED HOOK EAST" : "-",
    "Start Date": "04/12/2024", "End Date": "09/30/2026", "Approved Date": kind === "Agreement" ? "-" : "01/15/2025", ...amounts, Purpose: "SUPPLIES", Vendor: "FASTENAL COMPANY", "Award Method": "SEALED BID", Industry: "Other Materials",
    PIN: "215947", Location: "-", ...o,
  };
};

/** Every contracts table, with the rows the tests know. */
export function buildContracts(dir) {
  buildTable(dir, "contracts", CITY);
  buildTable(dir, "contracts-pending", [pending(), pending({ "Contract ID": "CTR10220270000001", Version: "3", "Received Date": "2026-12-10" }), pending({ "Contract ID": "CT110220270000003", "Document Code": "CT1", "Current Amount": "5.00", Purpose: "COFFEE", "Parent Contract ID": "MA1X" }), pending({ "Contract ID": "MAR06820238200436", "Document Code": "RCT1", Agency: "Administration for Children's Services" }), pending({ "Contract ID": "RCT184620270000002", "Document Code": "RCT1", Agency: "Department of Parks and Recreation" })]);
  buildTable(dir, "contracts-nycedc", [edc({ "Contract ID": "MMA180120200000009", "Document Code": "MMA1", "Commodity Line": "", "Entity Contract #": "E9", "Start Date": "2020-01-01", "Prime Vendor": "Master Co" }), edc(), edc({ "Commodity Line": "2" }), edc({ "Contract ID": "CTA180120230000002", "Start Date": "2022-01-01", "Prime Vendor": "To Be Announced" })]);
  buildTable(dir, "contracts-nycha", [
    nycha("Agreement"), nycha("Release"), nycha("Line"), nycha("Line", { "Line Number": "2", "Line Invoiced Amount": "" }), nycha("Line", { "Contract ID": "BA3000004", Vendor: "NO INVOICE CO", "Responsibility Center": "BALANCE SHEET", "Line Invoiced Amount": "" }),
    nycha("Agreement", { "Contract ID": "PO1000002", "Purchase Order Type": "PURCHASE ORDER", "Start Date": "-", "End Date": "-", "Approved Date": "03/01/2025", "Contract Current Amount": "5.00", Vendor: "ACME INC", Purpose: "MOVING PAT TENANT" }),
    nycha("Agreement", { "Contract ID": "PO1000002", "Purchase Order Type": "PURCHASE ORDER", "Start Date": "-", "End Date": "-", "Approved Date": "03/01/2025", "Contract Current Amount": "5.00", Vendor: "ACME INC", Purpose: "MOVING PAT TENANT" }), // twice in the download
    nycha("Agreement", { "Contract ID": "BA2000003", "Start Date": "01/01/2027", "Contract Current Amount": "1.00", Vendor: "FUTURE CO", Industry: "Repair", Purpose: "ROOF WORK@SITE - pat.worker@nycha.example.gov (212) 555-0100, (212)555-0101 or 212-555-0102, QUOTE 2030568027" }), // starts after the download
  ]);
}
