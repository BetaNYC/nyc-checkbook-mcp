// Small local copies of the tables other than spending, made with the real build script from CSVs laid
// out like Checkbook NYC's downloads. No network.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { LocalSpending, SPENDING_TABLE } from "../../dist/local-spending.js";
import { LocalStore } from "../../dist/local-store.js";
import { OTHER_COPIES, registerTools } from "../../dist/tools.js";
import { TABLES } from "../../scripts/local-data/tables.mjs";
import { newDir, removeDir } from "./local-data.mjs";

const BUILD = fileURLToPath(new URL("../../scripts/local-data/build-table.mjs", import.meta.url));

export const toCsv = (table, rows, columns = TABLES[table].columns) =>
  [columns, ...rows.map((r) => columns.map((h) => r[h] ?? ""))].map((l) => l.map((v) => `"${v.replaceAll('"', '""')}"`).join(",")).join("\n") + "\n";

/** Builds one table into `dir`. */
export function buildTable(dir, table, rows, { date = "2026-12-20", expect = rows.length, columns, second, again, args = [], downloads = new Set(rows.map((r) => r[TABLES[table].yearly] ?? "")).size } = {}) {
  const work = newDir();
  try {
    const input = join(work, "in.csv");
    writeFileSync(input, toCsv(table, rows, columns));
    const input2 = join(work, "in2.csv");
    if (second) writeFileSync(input2, toCsv(table, second, [...TABLES[table].columns, "Surprise"]));
    execFileSync(process.execPath, [BUILD, "--table", table, "--input", input, ...(second ? ["--input", input2] : []), ...(again ? ["--input", relative(process.cwd(), input)] : []), "--out", dir, "--data-date", date, "--expect-rows", String(expect), "--downloads", String(downloads), "--memory", "500MB", "--threads", "1", ...args], { stdio: ["ignore", "ignore", "pipe"] });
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
    nycha("Agreement"), nycha("Release"), nycha("Line"), nycha("Line", { "Line Number": "2", "Line Invoiced Amount": "" }), nycha("Line", { "Contract ID": "BA3000004", Vendor: "NO INVOICE CO INC", "Responsibility Center": "BALANCE SHEET", "Line Invoiced Amount": "" }),
    nycha("Agreement", { "Contract ID": "PO1000002", "Purchase Order Type": "PURCHASE ORDER", "Start Date": "-", "End Date": "-", "Approved Date": "03/01/2025", "Contract Current Amount": "5.00", Vendor: "ACME INC", Purpose: "MOVING PAT TENANT" }),
    nycha("Agreement", { "Contract ID": "PO1000002", "Purchase Order Type": "PURCHASE ORDER", "Start Date": "-", "End Date": "-", "Approved Date": "03/01/2025", "Contract Current Amount": "5.00", Vendor: "ACME INC", Purpose: "MOVING PAT TENANT" }), // twice in the download
    nycha("Agreement", { "Contract ID": "BA2000003", "Start Date": "01/01/2027", "Contract Current Amount": "1.00", Vendor: "FUTURE CO INC", Industry: "Repair", Purpose: "ROOF WORK@SITE - pat.worker@nycha.example.gov (212) 555-0100, (212)555-0101 or 212-555-0102, QUOTE 2030568027" }), // starts after the download
  ]);
}

const REPLY = `<response><status><result>success</result></status><result_records><record_count>1</record_count><t><transaction><agency>LIVE</agency></transaction></t></result_records></response>`;
/** A client on the real tools with every local copy in `d`; `calls` are the bodies sent to the (stubbed) live API. */
export async function withCopies(d, fn, limits, council = null) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => (calls.push(String(init?.body)), new Response(REPLY, { status: 200 }));
  const local = new LocalSpending(new LocalStore(d, [SPENDING_TABLE, ...OTHER_COPIES.map((t) => t.spec)], { log: () => {}, limits }));
  const server = new Server({ name: "nyc-checkbook-mcp", version: "0" });
  registerTools(server, local, council);
  const client = new Client({ name: "local-tables-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const ask = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return { error: res.isError === true, text, json: res.isError ? undefined : JSON.parse(text.slice(0, text.lastIndexOf("\n}") + 2)) };
  };
  try {
    return await fn({ client, ask, calls });
  } finally {
    globalThis.fetch = original;
    await client.close();
    await server.close();
    await local.store.close();
  }
}

export const budget = (o = {}) => ({
  "Accrued Expense": "0.00", Adopted: "100.00", Agency: "Police Department", "Budget Code": "0020", "Budget Name": "PATROL", "Cash Expense": "80.10", Committed: "90.00", Department: "OPERATIONS", Encumbered: "9.90",
  "Expense Category": "OVERTIME", "Expense Category Code": "021", Modified: "120.00", "Post Adjustments": "0.00", "Pre-Encumbered": "0.00", Year: "2025", ...o,
});
export const nychaBudget = (o = {}) => ({
  Year: "2023", Adopted: "50.00", Modified: "50.00", "Budget Type": "O.T.P.S.", "Budget Name": "EQUIPMENT", Encumbered: "1.00", "Actual Amount": "40.00", Committed: "41.00", Remaining: "9.00", "Expense Category Code": "54766",
  "Expense Category": "EQUIP - SAFETY", "Funding Source": "GENERAL FUND [GF01]", "Responsibility Center": "CLINTON", Program: "No Program Assigned", Project: "No Project Assigned", ...o,
});
export const revenue = (o = {}) => ({
  Adopted: "1000.00", Agency: "Department of Finance", "Budget Fiscal Year": "2024", "Closing Classification Name": "Collected Revenue", "Fiscal Year": "2024", "Fund Class": "General Fund", "Funding Class": "CITY FUNDS",
  Modified: "1100.00", Recognized: "10.00", "Revenue Category": "TAXES", "Revenue Class": "INCOME TAXES", "Revenue Source": "PERSONAL INCOME TAX", ...o,
});
export const nychaRevenue = (o = {}) => ({
  "Budget Fiscal Year": "2025", Adopted: "70.00", "Revenue Expense Category": "SUBSIDY", Remaining: "5.00", Modified: "70.00", Recognized: "65.00", "Budget Type": "OTHER REVENUES", "Budget Name": "FEDERAL SUBSIDIES",
  "Funding Source": "SECTION 8", "Responsibility Center": "LEASED HOUSING", Program: "P", Project: "No Project Assigned", "Closing Classification Name": "COLLECTED REVENUE", "Revenue Category": "FEDERAL SEC8", "Revenue Class": "Federal Fund Sec 8", ...o,
});
/** The four budget and revenue tables. */
export function buildBudgets(dir) {
  buildTable(dir, "budget", [
    budget(), budget({ Year: "2024", Adopted: "7.00", Modified: "7.00" }), budget({ Agency: "Department of Education", "Budget Name": "LIBRARY BOOKS", "Expense Category": "BOOKS", Modified: "500.00" }), budget({ Agency: "GENERAL RESERVE", Department: "RESERVE", "Cash Expense": "-0.10" }),
    budget({ Agency: "OFFICE OF CRIMINAL JUSTICE", "Budget Code": "M511" }), budget({ Agency: "Bronx Community Board #1", "Budget Code": "0100", Modified: "3.00" }), budget({ Agency: "Bronx Community Board # 1", "Budget Code": "0100", Modified: "4.00" }),
    budget({ Agency: "Office of Administrative Trials & Hearings", Year: "2024", Department: "RENT", "Expense Category": "Books", Modified: "6.00", Adopted: "0.00", Committed: "0.00", Encumbered: "0.00", "Cash Expense": "0.00" }), // spelled only this way
  ]);
  buildTable(dir, "budget-nycha", [nychaBudget(), nychaBudget({ Year: "2024", Adopted: "0.00", Modified: "0.00", Remaining: "" })]);
  buildTable(dir, "revenue", [
    revenue(), revenue({ Recognized: "20.50", "Fiscal Year": "2025" }), revenue({ Recognized: "-0.50", Adopted: "", Modified: "", "Revenue Category": "MISCELLANEOUS", "Revenue Source": "PARKING METERS", "Revenue Class": "FEES" }),
    revenue({ "Budget Fiscal Year": "2025", "Fiscal Year": "2025", Agency: "Dept of Consumer & Worker Protection", "Funding Class": "STATE" }),
    revenue({ "Fiscal Year": "2023", Recognized: "0.00", "Fund Class": "Capital Fund" }),
  ]);
  buildTable(dir, "revenue-nycha", [nychaRevenue(), nychaRevenue({ "Budget Fiscal Year": "2024", Recognized: "1.00" })]);
}

export const nycedcCheck = (o = {}) => ({
  "Budget Name": "FERRY", "Capital Project": "P1", "Check Amount": "100.00", "Commodity Line": "1", "Contract ID": "CTA180120250000001", "Contract Purpose": "BOATS", Department: "NYCEDC", "Entity Contract #": "E1",
  "Expense Category": "EQUIPMENT", "Expense Category Code": "2200", "Fiscal year": "2025", "Other Government Entities": "NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION", "Payee Name": "Skanska USA", "Spending Category": "Capital Contracts", ...o,
});
export const nychaCheck = (o = {}) => ({
  Year: "2025", "Issue Date": "2025-03-04", "Document ID": "D1", "Section 8": "N", "Purchase Order Type": "PURCHASE ORDER", "Contract ID": "PO1000002", "Release Number": "-", "Invoice Number": "I1", "Line Number": "1", "Distribution Line Number": "1",
  "Check Status": "RECONCILED", "Check Amount": "30.00", "Amount Spent": "10.00", Vendor: "Pat Smith", Purpose: "SOAP", "Spending Category": "Contracts", Industry: "Repair", "Funding Source": "GENERAL FUND", "Responsibility Center": "RED HOOK EAST",
  "Expense Category Code": "54766", "Expense Category": "SUPPLIES", Program: "DEFAULT", Project: "DEFAULT", ...o,
});
const other = (o) => nychaCheck({ "Spending Category": "Other", "Contract ID": "-", ...o });
const SECTION_8 = { "Spending Category": "Section 8", "Section 8": "Y" };
/** Made-up payees who are people, in the forms the real file has: the copy has each as it is published. */
export const PEOPLE = [
  ["Robin Jones", { "Expense Category": "FAM SELF SUFF CREDITS RESERVE" }], ["ALEX & JO DOE", { "Expense Category": "TEMPORARY STAFF & STIPENDS" }], ["PAT ROE AS M/N/G OF KIM ROE, AN INFANT, J/W/O OF SAVINGS BANK CORP", {}],
  ["PAT ROE LEGAL GUARDIAN OF KIM ROE", {}], ["PAT ROE DBA ACME INC", {}], ["PAT ROE, CITY MARSHAL", {}], ["ESTATE OF PAT ROE", SECTION_8], ["Sam Landlord", SECTION_8], ["PAT ROE REALTY LLC", SECTION_8],
];
/** NYCEDC's and NYCHA's spending. */
export function buildOtherSpending(dir) {
  buildTable(dir, "spending-nycedc", [nycedcCheck(), nycedcCheck(), nycedcCheck({ "Fiscal year": "2024", "Expense Category Code": "2201", "Payee Name": "SKANSKA USA BUILDING", "Check Amount": "-5.00", "Spending Category": "Contracts", "Budget Name": "PIER" })]);
  buildTable(dir, "spending-nycha", [
    nychaCheck(), nychaCheck({ "Line Number": "2", "Amount Spent": "20.00" }), // one check of $30, two lines
    // A voided check: its lines, and a VOIDED one that takes it back, in another category.
    nychaCheck({ "Document ID": "D2", "Check Amount": "500.00", "Amount Spent": "500.00", "Check Status": "NEGOTIABLE" }), other({ "Document ID": "D2", "Check Amount": "-500.00", "Amount Spent": "-", "Check Status": "VOIDED", Vendor: "ACME INC" }),
    nychaCheck({ "Document ID": "N/A", "Check Amount": "70.00", "Amount Spent": "-", "Check Status": "PAID", Vendor: "N/A", "Spending Category": "Payroll", "Contract ID": "-", "Purchase Order Type": "-", Year: "2024", "Issue Date": "2024-01-05" }),
    ...PEOPLE.map(([Vendor, o], i) => other({ "Document ID": `P${i}`, Vendor, "Amount Spent": "1.00", "Check Amount": "1.00", ...o })),
    other({ "Document ID": "D5", Vendor: "CONSOLIDATED EDISON CO OF NY INC", "Amount Spent": "3.00", "Check Amount": "3.00" }), other({ "Document ID": "D6", ...SECTION_8, Vendor: "N/A(Privacy/Security)", "Amount Spent": "4.00", "Check Amount": "4.00" }),
    other({ "Document ID": "D7", ...SECTION_8, Vendor: "TWSP HOUSING AUTHORITY", "Amount Spent": "5.00", "Check Amount": "5.00" }),
    nychaCheck({ "Document ID": "D8", "Purchase Order Type": "BLANKET AGREEMENT", Purpose: "ROOFS call 212-555-0100 or lee.worker@nycha.example.gov", Vendor: "ROOFCO", "Amount Spent": "6.00", "Check Amount": "6.00", "Expense Category Code": "1" }),
  ]);
}

/** One record of the City's yearly payroll (#99). Every name is made up. */
export const pay = (o = {}) => ({
  fiscal_year: "2025", payroll_number: "56", agency_name: "POLICE DEPARTMENT", last_name: "SAMPLE", first_name: "PAT", mid_init: "Q", agency_start_date: "2010-07-06T00:00:00.000", work_location_borough: "MANHATTAN",
  title_description: "POLICE OFFICER", leave_status_as_of_june_30: "ACTIVE", base_salary: "90000.00", pay_basis: "per Annum", regular_hours: "2080", regular_gross_paid: "89000.50", ot_hours: "100.25", total_ot_paid: "9000.25",
  total_other_pay: "1000.00", ...o,
});
export const PAYROLL = [
  // No payroll number, as in 2015 to 2017.
  pay({ fiscal_year: "2023", payroll_number: "" }),
  pay({ fiscal_year: "2023", payroll_number: "", agency_name: "Queens DA", last_name: "XXX", first_name: "XXX", mid_init: "", title_description: "INVESTIGATOR", work_location_borough: "Queens" }),
  pay({ fiscal_year: "2024", payroll_number: "904", agency_name: "DISTRICT ATTORNEY QNS COUNTY", last_name: "", first_name: "", mid_init: "", work_location_borough: "QUEENS" }),
  pay({ fiscal_year: "2024", payroll_number: "866", agency_name: "CONSUMER AFFAIRS", last_name: "O'TEST-MADEUP", first_name: "ANA MARIA", mid_init: "-", title_description: "INSPECTOR", work_location_borough: "RICHMOND" }),
  pay(),
  pay({ payroll_number: "256", agency_name: "NYC POLICE PENSION FUND", last_name: "SAMPLESON", first_name: "PATRICIA", mid_init: "", regular_gross_paid: "-5.00", total_ot_paid: "0.00", total_other_pay: "0.00" }),
  pay({ payroll_number: "866", agency_name: "CONSUMER AND WORKER PROTECTION", last_name: "O'TEST-MADEUP", first_name: "ANA MARIA", mid_init: "", title_description: "INSPECTOR", work_location_borough: "RICHMOND" }),
  pay({ payroll_number: "742", agency_name: "DEPT OF ED PEDAGOGICAL", last_name: "INVENTED", first_name: "LEE", title_description: "TEACHER", work_location_borough: "BROOKLYN" }),
  pay({ payroll_number: "747", agency_name: "DEPT OF ED PER SESSION TEACHER", last_name: "INVENTED", first_name: "LEE", title_description: "TEACHER", base_salary: "50.00", pay_basis: "per Hour", regular_gross_paid: "500.00", total_ot_paid: "0.00", total_other_pay: "0.00", work_location_borough: "" }),
  pay({ payroll_number: "740", agency_name: "DEPARTMENT OF EDUCATION ADMIN", last_name: "EXAMPLE", first_name: "JO", title_description: "ANALYST" }),
  // No agency name, as in 2026.
  pay({ fiscal_year: "2026", agency_name: "", total_ot_paid: "150000.00", leave_status_as_of_june_30: "CEASED" }),
  pay({ fiscal_year: "2026", agency_name: "", payroll_number: "866", last_name: "O'TEST-MADEUP", first_name: "ANA MARIA", mid_init: "", title_description: "INSPECTOR" }),
];
export const buildPayroll = (dir, o = {}) => buildTable(dir, "payroll-annual", PAYROLL, o);
