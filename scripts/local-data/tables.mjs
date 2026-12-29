// What build-table.mjs knows about each Checkbook NYC download: its columns, how each value must be
// written, and the columns of the file made from it. Names on the left of `select` are the
// file's own; the SQL reads the download's text. The server's side is src/local-contracts.ts.
import { readFileSync } from "node:fs";

export const q = (s) => `'${s.replaceAll("'", "''")}'`;
const CODES = JSON.parse(readFileSync(new URL("./contract-codes.json", import.meta.url), "utf8"));

/** How a value must be written, blanks included where the download has them. */
export const PATTERNS = {
  money: "-?[0-9]+([.][0-9]{1,2})?",
  "money or none": "-?|-?[0-9]+([.][0-9]{1,2})?",
  day: "[0-9]{4}-[0-9]{2}-[0-9]{2}",
  "day or none": "-?|[0-9]{4}-[0-9]{2}-[0-9]{2}",
  "US day or none": "-?|[0-9]{2}/[0-9]{2}/[0-9]{4}",
  "number or none": "([1-9][0-9]{0,2})?",
  "midnight or none": "([0-9]{4}-[0-9]{2}-[0-9]{2}T00:00:00[.]000)?",
  whole: "0|[1-9][0-9]*", // "02" would be another version than "2" to a check, and the same one in the file
  year: "20[0-9]{2}",
  "whole or none": "-?|[0-9]+",
  "yes or no": "((Yes|No) ?)?",
  "contract id": "(CTR|MAR|[A-Z]+1)[0-9]{3}[0-9A-Z*]*",
  "any id": ".+",
};

/** Blank and "-" both mean the download has no value. */
const text = (c) => `nullif(nullif("${c}", ''), '-')`;
const day = (c) => `${text(c)}::date`;
const usDay = (c) => `strptime(${text(c)}, '%m/%d/%Y')::date`;
const money = (c) => `${text(c)}::decimal(18,2)`;
const yes = (c) => `case trim("${c}") when 'Yes' then true when 'No' then false end`;
const names = (list) => ["", ...Object.values(CODES[list])];
const code = (sql, list) => `case ${sql} ${Object.entries(CODES[list]).map(([k, name]) => `when ${q(name)} then ${q(k)}`).join(" ")} end`;
/** The three digits of the agency are part of every citywide contract number. */
const agencyCode = (c) => `regexp_extract("${c}", '^(CTR|MAR|[A-Z]+1)([0-9]{3})', 2)`;
/** A new code stops the build, so a person looks whether the tools know that agency. 096, the Human Resources Administration, is not on the form. */
const KNOWN_AGENCY = { "every agency code is one these scripts know (contract-codes.json)": `agency_code not in (${["096", ...Object.keys(CODES.agency)].map(q).join(", ")})` };

/** Agency names in the budget and revenue downloads, with their codes: the form's names, and the
 * other spellings in agency-codes.json. 128 is left out: a second name may share it. */
const SPELLINGS = JSON.parse(readFileSync(new URL("./agency-codes.json", import.meta.url), "utf8")).codes;
const AGENCIES = new Map([
  ...Object.entries(SPELLINGS).flatMap(([k, list]) => list.map((name) => [name, k])),
  ...Object.entries(CODES.agency).map(([k, name]) => [name, k]),
  ["DISTRICTING COMMISSION", "138"], // the form has it as "Districting Commission"
].filter(([, k]) => k !== "128"));
/** Names that get no code: no code of their own is known, or a second name may share it. */
const NO_CODE = [
  "OFFICE OF CRIMINAL JUSTICE", "CRIMINAL JUSTICE COORDINATOR", "OFFICE OF COMMUNITY SAFETY", "DEPARTMENT OF EMPLOYMENT", "DEPARTMENT OF MENTAL HEALTH",
  "GENERAL RESERVE", "FEDERAL ACTIONS", "FEDERAL / STATE ACTIONS", "PRIOR YEAR PAYABLES", "PROCUREMENT PEG", "MAC DEBT SERVICE FUNDING", "IT EFFICIENCY SAVINGS",
  "ENERGY ADJUSTMENT", "LEASE ADJUSTMENT", "FRINGE BENEFITS  COST CONTAINMENT",
];
/** A name in none of these stops the build: its records would be missing from the answers for its code. */
const AGENCY_NAMES = [...AGENCIES.keys(), ...NO_CODE];
/** One name for each code, the form's own, so an agency spelled two ways is one group. */
const agencyOfCode = (code, c) => `case ${code} ${Object.entries(CODES.agency).map(([k, name]) => `when ${q(k)} then ${q(name)}`).join(" ")} else "${c}" end`;
const agencyName = (c) => agencyOfCode(agencyByName(c), c);
const agencyByName = (c) => `case "${c}" ${[...AGENCIES].map(([name, k]) => `when ${q(name)} then ${q(k)}`).join(" ")} end`;
/** Kinds of citywide contract, from the document code. */
const KINDS = { CT1: "contract", CTR: "contract", CTA1: "order", MA1: "master", MMA1: "master", MAR: "master", DO1: "delivery_order", RCT1: "revenue" };
const kindOf = (c) => `case "${c}" ${Object.entries(KINDS).map(([k, v]) => `when ${q(k)} then ${q(v)}`).join(" ")} end`;
/** One subcontract that has more than one M/WBE category is in the download once for each. Every row
 * gets all of them, in one text ("Black American + Women (Non-Minority)"), and one row is kept. */
const SUBCONTRACT = '"Prime Contract ID", "Vendor Record Type", "Sub Contract Reference ID"';
const allOf = (sql) => `string_agg(distinct ${sql}, ' + ' order by ${sql}) over (partition by ${SUBCONTRACT})`;
/** What a sub-vendor row says of its contract, from the contract's own record: some of those rows lack it,
 * or have an older version's. */
const ofPrime = (sql) =>
  bySub(`first_value(${sql}) over (partition by "Prime Contract ID" order by "Vendor Record Type" = 'Prime Vendor' desc, "Prime Contract Version"::integer desc, "Prime Vendor Spend to Date"::decimal(18,2) desc)`, sql);
/** One value for the prime contract's rows, another for the sub-vendor rows. */
const bySub = (sub, prime) => `case when "Vendor Record Type" = 'Sub Vendor' then ${sub} else ${prime} end`;

/** For a NYCHA line: whether its order's lines add up to the order's own amount, give or take a dollar of rounding.
 * Some orders have one line two times, each with the whole amount, so a sum of their lines is too high. An order is a
 * release, or a purchase order. A blank counts as 0. */
const linesAddUp = (amount) => {
  const order = `(partition by "Contract ID", ${text("Release Number")})`;
  const [line, release, contract] = [amount, `Release ${amount}`, `Contract ${amount}`].map((c, i) => money(i ? c : `Line ${c}`));
  return `case when "Record Type" = 'Line' then abs(coalesce(sum(case when "Record Type" = 'Line' then ${line} end) over ${order}, 0) - ` +
    `coalesce(max(case when "Record Type" = 'Release' then ${release} when "Record Type" = 'Agreement' and "Purchase Order Type" = 'PURCHASE ORDER' then ${contract} end) over ${order}, 0)) <= 1 end`;
};
/** A voided check is in the file as its own lines and again as VOIDED ones with the amount below zero, sometimes in another category. By number and
 * amount: a few numbers are on two payments, and voiding one leaves the other. */
const NYCHA_VOID = `"Check Status" = 'VOIDED' or (coalesce("Document ID", '') not in ('', '-', 'N/A') and bool_or("Check Status" = 'VOIDED') over (partition by "Document ID", abs(${money("Check Amount")})))`;
/** Agencies of the yearly payroll under the names they have only in fiscal year 2014, without a payroll number. */
const PAYROLL_2014 = { "MANHATTAN DA": "901", "BRONX DA": "902", "KINGS DA": "903", "QUEENS DA": "904", "RICHMOND DA": "905", "SPEC NARCS-DA": "906" };
/** A person's name to search in: " LAST FIRST M ", without accents and signs. The server writes a question the same way (nameWords in src/local-payroll.ts). */
const nameKey = (...columns) => `' ' || trim(regexp_replace(regexp_replace(upper(strip_accents(concat_ws(' ', ${columns.map((c) => `"${c}"`).join(", ")}))), '[''’\`.]', '', 'g'), '[^A-Z0-9]+', ' ', 'g')) || ' '`;
/** A field as it is in the file. Only an empty one is none: "-" stays, unlike in Checkbook NYC's downloads. */
const asIs = (c) => `nullif("${c}", '')`;

/** Whether the lines with one check number and amount have more than one value in a column. */
const sameCheck = (amount, column) =>
  `("Document ID", ${amount}) in (select ("Document ID", ${amount}) from DOWNLOAD group by "Document ID", ${amount} having count(distinct coalesce("${column}", '')) > 1)`;

export const TABLES = {
  contracts: {
    columns: [
      "Document Code", "Prime Contract ID", "Contract Class", "Contract Includes Sub Vendors", "Vendor Record Type", "Prime Vendor", "Prime Vendor M/WBE Category",
      "Prime Contract Purpose", "Prime Contract Current Amount", "Prime Contract Original Amount", "Prime Vendor Spend to Date", "Prime Contract Start Date",
      "Prime Contract End Date", "Prime Contract Registration Date", "Prime Contracting Agency", "Prime OCA Number", "Prime Contract Version", "Parent Contract ID",
      "Prime Contract Type", "Prime Contract Award Method", "Prime Contract Expense Category", "Prime Contract Industry", "Prime Contract PIN", "Prime Contract APT PIN",
      "% Covid Spending", "% Other Spending", "Prime Woman Owned Business", "Prime Emerging Business", "Sub Vendor", "Sub Vendor M/WBE Category", "Sub Contract Purpose",
      "Subcontract Status", "Sub Contract Industry", "Sub Contract Current Amount", "Sub Contract Original Amount", "Sub Vendor Paid To Date", "Sub Contract Start Date",
      "Sub Contract End Date", "Sub Contract Reference ID", "Sub Woman Owned Business", "Sub Emerging Business",
    ],
    checks: {
      "Document Code": Object.keys(KINDS), "Prime Contract ID": "contract id", "Vendor Record Type": ["Prime Vendor", "Sub Vendor"], "Prime Contract Version": "whole",
      "Prime Contract Current Amount": "money", "Prime Contract Original Amount": "money", "Prime Vendor Spend to Date": "money",
      "Sub Contract Current Amount": "money", "Sub Contract Original Amount": "money", "Sub Vendor Paid To Date": "money",
      "Prime Contract Start Date": "day or none", "Prime Contract End Date": "day or none", "Prime Contract Registration Date": "day or none",
      "Sub Contract Start Date": "day or none", "Sub Contract End Date": "day or none",
      "Prime Contract Type": names("contract_type"), "Prime Contract Award Method": names("award_method"), "Prime Contract Industry": names("industry"),
      "Prime Vendor M/WBE Category": names("mwbe_category"), "Sub Vendor M/WBE Category": ["-", ...names("mwbe_category")], "Sub Contract Industry": ["-", ...names("industry")],
      "Contract Includes Sub Vendors": ["", "-", "N/A", "Yes", "No", "Not Required", "Prior Year Exclusions", "No Data Entered"],
      "Prime Woman Owned Business": "yes or no", "Prime Emerging Business": "yes or no", "Sub Woman Owned Business": "yes or no", "Sub Emerging Business": "yes or no",
    },
    select: {
      kind: bySub("'sub_vendor'", kindOf("Document Code")),
      contract_id: '"Prime Contract ID"',
      agency: text("Prime Contracting Agency"),
      agency_code: agencyCode("Prime Contract ID"),
      agency_name: agencyOfCode(agencyCode("Prime Contract ID"), "Prime Contracting Agency"),
      vendor: bySub(text("Sub Vendor"), text("Prime Vendor")),
      mwbe_category: bySub(allOf(text("Sub Vendor M/WBE Category")), text("Prime Vendor M/WBE Category")),
      mwbe_category_code: bySub(allOf(code('"Sub Vendor M/WBE Category"', "mwbe_category")), code('"Prime Vendor M/WBE Category"', "mwbe_category")),
      purpose: bySub(text("Sub Contract Purpose"), text("Prime Contract Purpose")),
      current_amount: bySub(money("Sub Contract Current Amount"), money("Prime Contract Current Amount")),
      original_amount: bySub(money("Sub Contract Original Amount"), money("Prime Contract Original Amount")),
      spent_to_date: bySub(money("Sub Vendor Paid To Date"), money("Prime Vendor Spend to Date")),
      start_date: bySub(day("Sub Contract Start Date"), day("Prime Contract Start Date")),
      end_date: bySub(day("Sub Contract End Date"), day("Prime Contract End Date")),
      registration_date: ofPrime(day("Prime Contract Registration Date")),
      version: '"Prime Contract Version"::integer',
      parent_contract_id: ofPrime(text("Parent Contract ID")),
      contract_type: ofPrime(text("Prime Contract Type")),
      contract_type_code: ofPrime(code('"Prime Contract Type"', "contract_type")),
      award_method: ofPrime(text("Prime Contract Award Method")),
      award_method_code: ofPrime(code('"Prime Contract Award Method"', "award_method")),
      expense_category: ofPrime(text("Prime Contract Expense Category")),
      industry: bySub(text("Sub Contract Industry"), text("Prime Contract Industry")),
      industry_code: code(bySub('"Sub Contract Industry"', '"Prime Contract Industry"'), "industry"),
      contract_class: ofPrime(text("Contract Class")),
      pin: ofPrime(text("Prime Contract PIN")),
      apt_pin: text("Prime Contract APT PIN"),
      oca_number: text("Prime OCA Number"),
      percent_covid_spending: text("% Covid Spending"),
      percent_other_spending: text("% Other Spending"),
      includes_sub_vendors: ofPrime(text("Contract Includes Sub Vendors")),
      woman_owned: bySub(yes("Sub Woman Owned Business"), yes("Prime Woman Owned Business")),
      emerging: bySub(yes("Sub Emerging Business"), yes("Prime Emerging Business")),
      prime_vendor: bySub(text("Prime Vendor"), "null"),
      prime_purpose: bySub(text("Prime Contract Purpose"), "null"),
      sub_contract_status: text("Subcontract Status"),
      sub_contract_reference_id: text("Sub Contract Reference ID"),
      // Two contracts are in the download four times each: the latest version with the most spent is the
      // contract. About 1,900 subcontracts are in it more than once, the same but for the M/WBE
      // category. The others stay in the file, marked, and are left out of every answer.
      is_repeat: `row_number() over (partition by ${SUBCONTRACT} order by "Prime Contract Version"::integer desc, "Prime Vendor Spend to Date"::decimal(18,2) desc) > 1`,
    },
    money: ["current_amount", "original_amount", "spent_to_date"],
    // Delivery orders last, by the agreement they are under: most questions never read them.
    order: "kind = 'delivery_order', kind, case when kind = 'delivery_order' then parent_contract_id end, agency_code, registration_date, contract_id",
    // Repeats may differ only in these, or keeping one row would lose something.
    repeats: [
      { where: `"Vendor Record Type" = 'Sub Vendor'`, by: ["Prime Contract ID", "Sub Contract Reference ID"], mayDiffer: ["Sub Vendor M/WBE Category"] },
      { where: `"Vendor Record Type" = 'Prime Vendor'`, by: ["Prime Contract ID"], mayDiffer: ["Prime Contract Version", "Prime Vendor Spend to Date"] },
    ],
    rules: { "every row has a kind and an agency code": "kind is null or not regexp_full_match(coalesce(agency_code, ''), '[0-9]{3}')", ...KNOWN_AGENCY },
  },

  "contracts-pending": {
    columns: [
      "Agency", "APT PIN", "Award Method", "Contract ID", "Contract Type", "Current Amount", "Document Code", "End Date", "Industry", "Original Amount", "Original Modified",
      "Parent Contract ID", "PIN", "Prime Vendor", "Prime M/WBE Category", "Purpose", "Received Date", "Start Date", "OCA Number", "Version", "Woman Owned Business", "Emerging Business",
    ],
    checks: {
      "Document Code": Object.keys(KINDS), "Contract ID": "contract id", "Current Amount": "money", "Original Amount": "money", "Start Date": "day or none", "End Date": "day or none",
      "Received Date": "day", Industry: names("industry"), "Prime M/WBE Category": names("mwbe_category"), Version: "whole",
      "Original Modified": ["Original", "Modified"], "Woman Owned Business": "yes or no", "Emerging Business": "yes or no",
    },
    select: {
      kind: kindOf("Document Code"),
      contract_id: '"Contract ID"',
      agency: text("Agency"),
      agency_code: agencyCode("Contract ID"),
      agency_name: agencyOfCode(agencyCode("Contract ID"), "Agency"),
      vendor: text("Prime Vendor"),
      mwbe_category: text("Prime M/WBE Category"),
      mwbe_category_code: code('"Prime M/WBE Category"', "mwbe_category"),
      purpose: text("Purpose"),
      current_amount: money("Current Amount"),
      original_amount: money("Original Amount"),
      start_date: day("Start Date"),
      end_date: day("End Date"),
      received_date: day("Received Date"),
      original_or_modified: '"Original Modified"',
      version: '"Version"::integer',
      parent_contract_id: text("Parent Contract ID"),
      contract_type: text("Contract Type"),
      // Pending contracts spell types and award methods another way than the form does, so they get no codes.
      award_method: text("Award Method"),
      industry: text("Industry"),
      industry_code: code('"Industry"', "industry"),
      pin: text("PIN"),
      apt_pin: text("APT PIN"),
      oca_number: text("OCA Number"),
      woman_owned: yes("Woman Owned Business"),
      emerging: yes("Emerging Business"),
    },
    money: ["current_amount", "original_amount"],
    unique: [{ where: "true", by: ["Contract ID", "Version"] }],
    order: "agency_code, received_date, contract_id, version",
    rules: { "every row has a kind and an agency code": "kind is null or not regexp_full_match(coalesce(agency_code, ''), '[0-9]{3}')", ...KNOWN_AGENCY },
  },

  "contracts-nycedc": {
    columns: [
      "APT PIN", "Award Method", "Budget Name", "Commodity Line", "Contract ID", "Contract Industry", "Contract Type", "Current Amount", "Document Code", "End Date",
      "Entity Contract #", "Expense Category", "Original Amount", "Other Government Entities", "Parent Contract ID", "PIN", "Prime Vendor", "Purpose", "Spent to date", "Start Date", "Version",
    ],
    checks: {
      "Contract ID": "contract id", "Current Amount": "money", "Original Amount": "money", "Spent to date": "money", "Start Date": "day", "End Date": "day", Version: "whole",
      "Contract Type": names("contract_type"), "Award Method": names("award_method"), "Contract Industry": names("industry"), "Document Code": ["CTA1", "MMA1"],
      "Other Government Entities": ["NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION"],
    },
    select: {
      contract_id: '"Contract ID"',
      entity_contract_number: text("Entity Contract #"),
      commodity_line: text("Commodity Line"),
      other_government_entities: '"Other Government Entities"',
      vendor: text("Prime Vendor"),
      purpose: text("Purpose"),
      budget_name: text("Budget Name"),
      current_amount: money("Current Amount"),
      original_amount: money("Original Amount"),
      spent_to_date: money("Spent to date"),
      start_date: day("Start Date"),
      end_date: day("End Date"),
      version: '"Version"::integer',
      parent_contract_id: text("Parent Contract ID"),
      document_code: '"Document Code"',
      contract_type: text("Contract Type"),
      contract_type_code: code('"Contract Type"', "contract_type"),
      award_method: text("Award Method"),
      award_method_code: code('"Award Method"', "award_method"),
      industry: text("Contract Industry"),
      industry_code: code('"Contract Industry"', "industry"),
      expense_category: text("Expense Category"),
      pin: text("PIN"),
      apt_pin: text("APT PIN"),
    },
    money: ["current_amount", "original_amount", "spent_to_date"],
    order: "start_date, contract_id, commodity_line",
  },

  "contracts-nycha": {
    // 1 left out names and notes. The server refuses a file of another edition.
    edition: 2,
    columns: [
      "Contract ID", "Purchase Order Type", "Record Type", "Number of Releases", "Release Number", "Line Number", "Item Category", "Item Description", "Quantity Ordered", "Shipment Number",
      "Responsibility Center", "Start Date", "End Date", "Approved Date", "Line Current Amount", "Line Original amount", "Line Invoiced Amount", "Release Current Amount",
      "Release Original Amount", "Release Invoiced Amount", "Contract Current Amount", "Contract Original Amount", "Contract Invoiced Amount", "Purpose", "Vendor", "Contract Type",
      "Award Method", "Industry", "PIN", "Location", "Grant Name", "Expenditure Type", "Funding Source", "Program", "Project",
    ],
    checks: {
      "Contract ID": "any id", "Number of Releases": "whole or none", "Record Type": ["Agreement", "Release", "Line"], "Purchase Order Type": ["BLANKET AGREEMENT", "PLANNED AGREEMENT", "PURCHASE ORDER"],
      ...Object.fromEntries(["Line", "Release", "Contract"].flatMap((k) => ["Current Amount", k === "Line" ? "Original amount" : "Original Amount", "Invoiced Amount"].map((m) => [`${k} ${m}`, "money or none"]))),
      "Start Date": "US day or none", "End Date": "US day or none", "Approved Date": "US day or none",
    },
    select: {
      kind: `case "Record Type" when 'Agreement' then 'contract' when 'Release' then 'release' else 'line' end`,
      contract_id: '"Contract ID"',
      purchase_order_type: '"Purchase Order Type"',
      number_of_releases: `${text("Number of Releases")}::integer`,
      release_number: text("Release Number"),
      line_number: text("Line Number"),
      shipment_number: text("Shipment Number"),
      vendor: text("Vendor"),
      // On an agreement a title, on a purchase order a note.
      purpose: text("Purpose"),
      item_category: text("Item Category"),
      item_description: text("Item Description"),
      quantity_ordered: text("Quantity Ordered"),
      ...Object.fromEntries([["current_amount", "Current Amount"], ["original_amount", "Original Amount"], ["invoiced_amount", "Invoiced Amount"]].map(([name, m]) => [
        name,
        `case "Record Type" when 'Agreement' then ${money(`Contract ${m}`)} when 'Release' then ${money(`Release ${m}`)} else ${money(`Line ${m === "Original Amount" ? "Original amount" : m}`)} end`,
      ])),
      start_date: usDay("Start Date"),
      end_date: usDay("End Date"),
      approved_date: usDay("Approved Date"),
      responsibility_center: text("Responsibility Center"),
      location: text("Location"),
      contract_type: text("Contract Type"),
      award_method: text("Award Method"),
      industry: `trim(${text("Industry")})`,
      pin: text("PIN"),
      grant_name: text("Grant Name"),
      expenditure_type: text("Expenditure Type"),
      funding_source: text("Funding Source"),
      program: text("Program"),
      project: text("Project"),
      amount_adds_up: linesAddUp("Current Amount"),
      invoiced_adds_up: linesAddUp("Invoiced Amount"),
      // One purchase order is in the download twice, word for word.
      is_repeat: `"Record Type" = 'Agreement' and row_number() over (partition by "Contract ID", "Record Type") > 1`,
    },
    money: ["current_amount", "original_amount", "invoiced_amount"],
    order: "kind, contract_id, try_cast(release_number as integer), try_cast(line_number as integer), try_cast(shipment_number as integer)",
    repeats: [{ where: `"Record Type" = 'Agreement'`, by: ["Contract ID"], mayDiffer: [] }],
    unique: [{ where: `"Record Type" = 'Release'`, by: ["Contract ID", "Release Number"] }],
    rules: {
      "every contract has its amount": "kind = 'contract' and current_amount is null",
    },
  },

  budget: {
    yearly: "Year",
    columns: ["Accrued Expense", "Adopted", "Agency", "Budget Code", "Budget Name", "Cash Expense", "Committed", "Department", "Encumbered", "Expense Category", "Expense Category Code", "Modified", "Post Adjustments", "Pre-Encumbered", "Year"],
    checks: {
      Year: "year", Agency: AGENCY_NAMES,
      ...Object.fromEntries(["Accrued Expense", "Adopted", "Cash Expense", "Committed", "Encumbered", "Modified", "Post Adjustments", "Pre-Encumbered"].map((c) => [c, "money"])),
    },
    select: {
      fiscal_year: '"Year"::smallint',
      agency: '"Agency"',
      agency_code: agencyByName("Agency"),
      agency_name: agencyName("Agency"),
      department: text("Department"),
      expense_category: text("Expense Category"),
      expense_category_code: text("Expense Category Code"),
      budget_code: text("Budget Code"),
      budget_name: text("Budget Name"),
      adopted: money("Adopted"),
      modified: money("Modified"),
      committed: money("Committed"),
      pre_encumbered: money("Pre-Encumbered"),
      encumbered: money("Encumbered"),
      accrued_expense: money("Accrued Expense"),
      cash_expense: money("Cash Expense"),
      post_adjustment: money("Post Adjustments"),
    },
    money: ["adopted", "modified", "committed", "pre_encumbered", "encumbered", "accrued_expense", "cash_expense", "post_adjustment"],
    order: "fiscal_year, agency, department, budget_code, expense_category_code",
  },

  "budget-nycha": {
    edition: 2,
    yearly: "Year",
    columns: ["Year", "Adopted", "Modified", "Budget Type", "Budget Name", "Encumbered", "Actual Amount", "Committed", "Remaining", "Expense Category Code", "Expense Category", "Funding Source", "Responsibility Center", "Program", "Project"],
    checks: { Year: "year", ...Object.fromEntries(["Adopted", "Modified", "Encumbered", "Actual Amount", "Committed"].map((c) => [c, "money"])), Remaining: "money or none" },
    select: {
      fiscal_year: '"Year"::smallint',
      budget_type: text("Budget Type"),
      budget_name: text("Budget Name"),
      expense_category: text("Expense Category"),
      expense_category_code: text("Expense Category Code"),
      funding_source: text("Funding Source"),
      responsibility_center: text("Responsibility Center"),
      program: text("Program"),
      project: text("Project"),
      adopted: money("Adopted"),
      modified: money("Modified"),
      encumbered: money("Encumbered"),
      actual_amount: money("Actual Amount"),
      committed: money("Committed"),
      remaining: money("Remaining"),
    },
    money: ["adopted", "modified", "encumbered", "actual_amount", "committed", "remaining"],
    order: "fiscal_year, responsibility_center, budget_name, expense_category_code",
  },

  revenue: {
    yearly: "Budget Fiscal Year",
    columns: ["Adopted", "Agency", "Budget Fiscal Year", "Closing Classification Name", "Fiscal Year", "Fund Class", "Funding Class", "Modified", "Recognized", "Revenue Category", "Revenue Class", "Revenue Source"],
    checks: { "Budget Fiscal Year": "year", "Fiscal Year": "year", Agency: AGENCY_NAMES, Adopted: "money or none", Modified: "money or none", Recognized: "money" },
    select: {
      budget_fiscal_year: '"Budget Fiscal Year"::smallint',
      fiscal_year: '"Fiscal Year"::smallint',
      agency: '"Agency"',
      agency_code: agencyByName("Agency"),
      agency_name: agencyName("Agency"),
      revenue_category: text("Revenue Category"),
      revenue_class: text("Revenue Class"),
      revenue_source: text("Revenue Source"),
      fund_class: text("Fund Class"),
      funding_class: text("Funding Class"),
      closing_classification: text("Closing Classification Name"),
      adopted: money("Adopted"),
      modified: money("Modified"),
      recognized: money("Recognized"),
    },
    money: ["adopted", "modified", "recognized"],
    order: "budget_fiscal_year, agency, revenue_category, revenue_class, revenue_source, fiscal_year, recognized",
  },

  "revenue-nycha": {
    edition: 2,
    yearly: "Budget Fiscal Year",
    columns: ["Budget Fiscal Year", "Adopted", "Revenue Expense Category", "Remaining", "Modified", "Recognized", "Budget Type", "Budget Name", "Funding Source", "Responsibility Center", "Program", "Project", "Closing Classification Name", "Revenue Category", "Revenue Class"],
    checks: { "Budget Fiscal Year": "year", ...Object.fromEntries(["Adopted", "Modified", "Recognized", "Remaining"].map((c) => [c, "money"])) },
    select: {
      budget_fiscal_year: '"Budget Fiscal Year"::smallint',
      revenue_category: text("Revenue Category"),
      revenue_class: text("Revenue Class"),
      revenue_expense_category: text("Revenue Expense Category"),
      budget_type: text("Budget Type"),
      budget_name: text("Budget Name"),
      funding_source: text("Funding Source"),
      responsibility_center: text("Responsibility Center"),
      program: text("Program"),
      project: text("Project"),
      closing_classification: text("Closing Classification Name"),
      adopted: money("Adopted"),
      modified: money("Modified"),
      recognized: money("Recognized"),
      remaining: money("Remaining"),
    },
    money: ["adopted", "modified", "recognized", "remaining"],
    order: "budget_fiscal_year, revenue_category, revenue_class, responsibility_center",
  },

  "spending-nycedc": {
    columns: ["Budget Name", "Capital Project", "Check Amount", "Commodity Line", "Contract ID", "Contract Purpose", "Department", "Entity Contract #", "Expense Category", "Expense Category Code", "Fiscal year", "Other Government Entities", "Payee Name", "Spending Category"],
    checks: { "Fiscal year": "year", "Check Amount": "money", "Contract ID": "contract id", "Spending Category": ["Capital Contracts", "Contracts"],
      // Six records of one contract name the Department of Small Business Services. The contract is in NYCEDC's own contracts file too.
      "Other Government Entities": ["NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION", "Department of Small Business Services"] },
    select: {
      fiscal_year: '"Fiscal year"::smallint',
      payee_name: text("Payee Name"),
      department: text("Department"),
      contract_id: '"Contract ID"',
      entity_contract_number: text("Entity Contract #"),
      commodity_line: text("Commodity Line"),
      contract_purpose: text("Contract Purpose"),
      budget_name: text("Budget Name"),
      capital_project: text("Capital Project"),
      other_government_entities: '"Other Government Entities"',
      expense_category: text("Expense Category"),
      expense_category_code: text("Expense Category Code"),
      spending_category: '"Spending Category"',
      check_amount: money("Check Amount"),
    },
    money: ["check_amount"],
    order: "fiscal_year, payee_name, contract_id, commodity_line",
  },

  "spending-nycha": {
    edition: 2,
    columns: [
      "Year", "Issue Date", "Document ID", "Section 8", "Purchase Order Type", "Contract ID", "Release Number", "Invoice Number", "Line Number", "Distribution Line Number", "Check Status", "Check Amount", "Amount Spent", "Vendor", "Purpose",
      "Spending Category", "Industry", "Funding Source", "Responsibility Center", "Expense Category Code", "Expense Category", "Program", "Project",
    ],
    checks: {
      Year: "year", "Issue Date": "day", "Check Amount": "money", "Amount Spent": "money or none", "Spending Category": ["Contracts", "Other", "Payroll", "Section 8"],
      "Check Status": ["NEGOTIABLE", "PAID", "RECONCILED", "RECONCILED UNACCOUNTED", "STOP INITIATED", "VOIDED", "CLEARED", "OVERFLOW", "ISSUED"], "Section 8": ["Y", "N"],
    },
    select: {
      fiscal_year: '"Year"::smallint',
      issue_date: '"Issue Date"::date',
      document_id: text("Document ID"),
      payee_name: text("Vendor"),
      purpose: text("Purpose"),
      spending_category: '"Spending Category"',
      check_status: '"Check Status"',
      is_void: NYCHA_VOID,
      // Each line's share of its check. Payroll lines have only the check itself.
      amount_spent: `case when "Spending Category" = 'Payroll' then ${money("Check Amount")} else ${money("Amount Spent")} end`,
      check_amount: money("Check Amount"),
      contract_id: text("Contract ID"),
      purchase_order_type: text("Purchase Order Type"),
      release_number: text("Release Number"),
      industry: `trim(${text("Industry")})`,
      funding_source: text("Funding Source"),
      responsibility_center: text("Responsibility Center"),
      expense_category: text("Expense Category"),
      expense_category_code: text("Expense Category Code"),
      program: text("Program"),
      project: text("Project"),
      invoice_number: text("Invoice Number"),
      line_number: text("Line Number"),
      distribution_line_number: text("Distribution Line Number"),
      section_8: '"Section 8"',
    },
    money: ["amount_spent", "check_amount"],
    order: "fiscal_year, spending_category, payee_name, issue_date, document_id",
    yearly: "Year",
    input: {
      "the status RECONCILED UNACCOUNTED is not in 2010 to 2012, and every answer says it is": `"Check Status" = 'RECONCILED UNACCOUNTED' and "Year"::integer not between 2010 and 2012`,
      "a check is dated in another year than its file's": `year("Issue Date"::date) <> "Year"::integer`,
      // A number can be on two payments, of two amounts. With one amount too, nothing could tell their lines apart, and voiding one would take out
      // both. A payment and its void have one date; the void's payee is sometimes spelled another way, or withheld.
      "one check number and amount has two payees or two dates": `"Document ID" not in ('', '-', 'N/A') and (${sameCheck(money("Check Amount"), "Vendor")} or ${sameCheck(`abs(${money("Check Amount")})`, "Issue Date")})`,
      "a payroll line has only its check's amount": `"Spending Category" = 'Payroll' and coalesce("Amount Spent", '-') not in ('-', '')`,
      "every line but payroll's has its check's number": `"Spending Category" <> 'Payroll' and coalesce("Document ID", '') in ('', '-', 'N/A')`,
    },
    rules: {
      // Each check is the sum of its lines, or a line's share is not what it says. Five numbers of 2018 and 2019 are on two payments each, of
      // two amounts, to one payee on one day: so by number and amount.
      "a check is not the sum of its lines":
        "not is_void and document_id not in ('N/A') and (document_id, check_amount) in (select (document_id, check_amount) from read_parquet(FILE) where not is_void and document_id not in ('N/A') group by document_id, check_amount having coalesce(sum(amount_spent), 0) <> check_amount)",
    },
  },

  // Not Checkbook NYC's: the City's yearly payroll, from NYC Open Data (k397-673e), one file with every year (#99). Every field is there
  // under its own name; agency, agency_number, total_paid and name_key are BetaNYC's.
  "payroll-annual": {
    columns: [
      "fiscal_year", "payroll_number", "agency_name", "last_name", "first_name", "mid_init", "agency_start_date", "work_location_borough", "title_description", "leave_status_as_of_june_30",
      "base_salary", "pay_basis", "regular_hours", "regular_gross_paid", "ot_hours", "total_ot_paid", "total_other_pay",
    ],
    checks: {
      fiscal_year: "year", payroll_number: "number or none", agency_start_date: "midnight or none",
      ...Object.fromEntries(["base_salary", "regular_hours", "regular_gross_paid", "ot_hours", "total_ot_paid", "total_other_pay"].map((c) => [c, "money"])),
    },
    input: { "a record has a payroll number or an agency name": `${asIs("payroll_number")} is null and ${asIs("agency_name")} is null` },
    // The number of an agency from the records that have its name and its number; then its newest name.
    join: `left join (select upper(agency_name) as called, max(payroll_number) as number_of_name from DOWNLOAD where agency_name <> '' and payroll_number <> '' group by 1 having count(distinct payroll_number) = 1
      union all select * from (values ${Object.entries(PAYROLL_2014).map(([name, number]) => `(${q(name)}, ${q(number)})`).join(", ")})) on called = upper("agency_name")
      left join (select payroll_number as number_named, max_by(agency_name, (fiscal_year, agency_name)) as newest_name from DOWNLOAD where agency_name <> '' and payroll_number <> '' group by 1) on number_named = coalesce(${asIs("payroll_number")}, number_of_name)`,
    select: {
      fiscal_year: '"fiscal_year"::smallint',
      ...Object.fromEntries(["payroll_number", "agency_name", "last_name", "first_name", "mid_init"].map((c) => [c, asIs(c)])),
      agency_start_date: `${asIs("agency_start_date")}::timestamp::date`,
      ...Object.fromEntries(["work_location_borough", "title_description", "leave_status_as_of_june_30"].map((c) => [c, asIs(c)])),
      base_salary: money("base_salary"),
      pay_basis: asIs("pay_basis"),
      ...Object.fromEntries(["regular_hours", "regular_gross_paid", "ot_hours", "total_ot_paid", "total_other_pay"].map((c) => [c, money(c)])),
      agency: `coalesce(newest_name, ${asIs("agency_name")})`,
      agency_number: `coalesce(${asIs("payroll_number")}, number_of_name)`,
      total_paid: `(${["regular_gross_paid", "total_ot_paid", "total_other_pay"].map(money).join(" + ")})::decimal(18,2)`,
      name_key: nameKey("last_name", "first_name", "mid_init"),
    },
    money: ["base_salary", "regular_hours", "regular_gross_paid", "ot_hours", "total_ot_paid", "total_other_pay", "total_paid"],
    // Its records and its sums must be the download's in each year, not only in all.
    totalsBy: "fiscal_year",
    order: "fiscal_year, agency_number, last_name, first_name",
    rules: {
      "an agency has no name or no number": "agency is null or agency_number is null",
      "a year between the first and the last is missing": "(select max(fiscal_year) - min(fiscal_year) + 1 <> count(distinct fiscal_year) from read_parquet(FILE))",
    },
  },
};
