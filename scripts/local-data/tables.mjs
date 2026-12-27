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
  whole: "0|[1-9][0-9]*", // "02" would be another version than "2" to a check, and the same one in the file
  year: "20[0-9]{2}",
  "whole or none": "-?|[0-9]+",
  "yes or no": "((Yes|No) ?)?",
  "contract id": "(CTR|MAR|[A-Z]+1)[0-9]{3}[0-9A-Z*]*",
  "any id": ".+",
};

/** Blank and "-" both mean the download has no value. */
const text = (c) => `nullif(nullif("${c}", ''), '-')`;
/** NYCHA's borough offices have their manager's name in brackets: "QUEENS EAST (PAT ROE)" is QUEENS EAST here. src/requests.ts has the same for live
 * answers; a test compares them. */
export const CENTER_MANAGER = "^((?:BRONX|BROOKLYN|MANHATTAN|QUEENS|STATEN ISLAND)(?: (?:NORTH|SOUTH|EAST|WEST))?) *[(][^0-9()]*[)]?";
const center = `regexp_replace(${text("Responsibility Center")}, ${"'(?i)" + CENTER_MANAGER + "'"}, '\\1')`;
/** Another way than the one that took the names out: a borough and brackets, but the councils of tenant presidents. */
const CENTER_RULE = { "the name of a borough office's manager got through": "regexp_matches(responsibility_center, '(?i)^(BRONX|BROOKLYN|MANHATTAN|QUEENS|STATEN ISLAND)\\b[A-Z /]*[(]') and not contains(upper(responsibility_center), 'COUNCIL OF PRESIDENTS')" };
const day = (c) => `${text(c)}::date`;
const usDay = (c) => `strptime(${text(c)}, '%m/%d/%Y')::date`;
const money = (c) => `${text(c)}::decimal(18,2)`;
const yes = (c) => `case trim("${c}") when 'Yes' then true when 'No' then false end`;
const names = (list) => ["", ...Object.values(CODES[list])];
const code = (sql, list) => `case ${sql} ${Object.entries(CODES[list]).map(([k, name]) => `when ${q(name)} then ${q(k)}`).join(" ")} end`;
/** The three digits of the agency are part of every citywide contract number. */
const agencyCode = (c) => `regexp_extract("${c}", '^(CTR|MAR|[A-Z]+1)([0-9]{3})', 2)`;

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
/** Many of NYCHA's titles end with the staff member who asked for the contract: "(ABCDEF012345 - J. Doe)". Those names are
 * taken out, in this order: after a request number; first name, initial and surname at the end; an initial and a surname.
 * Places written that way ("W. Brighton") are set aside first. The same list is in src/requests.ts, for the live API. */
const NAME_WORD = "[A-Za-z][A-Za-z'’.-]*";
/** After a request number, words that are work and not a name ("#TECHNI002373-Boiler Welding"): kept when every word is one of these. */
const WORK = [
  "SP", "Dem", "GSD", "Man", "Boro", "Planning", "Capital", "Fund", "Funded-Lead", "DCAS", "DOITT", "DOIIT", "MSA", "ATT", "Manhattan", "Brooklyn", "Bronx", "Queens", "Backdrop", "Agreement", "Contract", "Single", "Source",
  "Boiler", "Welding", "General", "Service", "Services", "Unarmed", "Uniform", "Security", "Cablevision", "Internet", "Circuits", "Elevator", "Roof", "Roofing", "Plumbing", "Heating", "Electrical", "Asbestos", "Painting", "Cleaning",
  "Repair", "Repairs", "Replacement", "Installation", "Maintenance", "Inspection", "Testing", "Training", "Consulting", "Equipment", "Supplies", "Software", "Hardware", "Emergency", "Citywide",
].flatMap((w) => [w, w.toUpperCase()]).join("|");
/** A dash or an apostrophe, also the way some titles have it: three wrong letters. */
const DASH = "(-|–|—|\u00e2\u0080[\u0093\u0094])";
const NAME_LETTERS = "[A-Za-z'’.\u00e2\u0080\u0099-]*";
const SOMEONE = `[A-Z]${NAME_LETTERS}( [A-Z]${NAME_LETTERS}){1,2}`;
/** Words of the work: with one of them, two words are not taken for a name. */
export const TITLE_WORK =
  "CONSULTANTS?|FEES?|PROGRAMS?|PROG|MGMT|MGT|MANAGE?MENT|SERVICES?|SERV|SVCS|SVCES|WORK|WORKERS?|REFINISHING|RENTAL|CAPITAL|HOUSES|HSES|INSPECTIONS?|" +
  "INSP|INSPECT|INSTRUCTOR|LABOR|JANITORIAL|TRAINING|VARIOUS|ASBESTOS|ABATEMENT|PACKAGE|PCKG|PKG|TILES?|ASSISTANT|ADMINISTRATIVE|ADMINISTRATOR|ADMINISTRATION|" +
  "ADMIN|SANDY|BROOKLYN|BRONX|MANHATTAN|QUEENS|QNS|BKLYN|BX|BORO|FUNDED|FUNDS?|FURNISH|FURNISHING|AVE|AVENUE|STREET|APARTMENTS|APTS|ISLAND|DEVELOPMENTS?|DEV|" +
  "TOWERS?|DOORS?|TORT|FIVE|PH|SOURCE|TECH|TECHNICAL|EMERGENCY|AGREEMENT|ELEVATOR|CONTRACT|OFFICE|DELIVERY|DOUBLE|FINANCE|BATHROOM|BATHTUB|QUARTER|" +
  "WORKSHOPS?|II|III|SEWER|HINGE|ADVISER|PACKING|REPLACEMENT|REPLACE|MAINTENANCE|PARTS|PART|MOLD|DIRECTOR|COMMUNITY|STRATEGIC|BASKETBALL|STOVES?|OPS|" +
  "OPERATIONS|RENOVATION|THE|SUPPORT|ARTS|SUNDRY|SITES?|GROUP|COMPLIANCE|PAYROLL|DESIGN|PLANNING|ELECTRICAL|HEATING|HEATERS?|PLUMBING|LIGHTING|ROOFING|" +
  "BOILER|CC|CCC|SC|REHABS?|ROOF|WASTE|CONCRETE|BRUSH|KNOBS|CARBON|SWITCH|SWITCHES|PIPES?|FIXTURE|CHILLER|CONDENSER|EXTINGUISHERS?|ITEMS|REFUSE|BAGS?|" +
  "COUNTERTOPS|CABINETS|SUPPLIES|EQUIPMENT|EQUIP|MATERIALS?|COMPUTER|YOUTH|LEAGUE|FOOTBALL|COACH|WRITER|WRITING|LEADERSHIP|RETREAT|CAREER|MONITORING|" +
  "PARTNERS|CLASSES|OUTREACH|THEATER|VOCAL|CASH|INVESTIGATIONS|PUMPING|PUMPS?|CONTROL|IMPROVEMENTS?|COUNSEL|DEPARTMENT|LAW|SITE|INSURANCE|PAYMENT|PENDING|" +
  "PROCUREMENT|PROCR|DATA|SYSTEMS?|TELECOMMUNICATION|CABLING|CABLE|PHONES|CALL|SCOPE|BOND|GEN|GENERAL|CONSTR|CONST|FREE|ARCHITECTURAL|LOCATIONS|CHILDREN|" +
  "MOU|INTER|USE|MODEL|ORDER|INCREASES?|PLAN|UNIT|PURCHASE|PLACEMENT|WINDOW|LUMBER|LAUNDRY|SOAP|BRACKETS?|PAPER|DIARY|DIARIES|RACKS|TRACKS|SEALER|SHIP|" +
  "VACUUM|TESTER|BEEPERS|INSERTER|COMPACTOR|BROOM|RANGE|INSTALL|INSULATION|INTERCOM|INTERCOMS|REPAIR|WIRE|FLANGE|VALVES|FITTING|FUSE|TIMESWITCH|SURROUNDS|" +
  "GASKETS|STRIKE|GUARDS|GARDENS|GARD|PLACE|ST|INC|HOLDINGS|LLC|SOFTWARE|ENHANCEMENTS|MAXIMO|HYGIENIST|RETARDANT|COMPONENTS|CERTIFIED|GRAFFITI|" +
  "STAKEHOLDERS|NEXTGEN|TSD|CPD|PMD|LOCKBOX|DEVELOPER|LAB|RESIDENTIAL|MIXED|ATTACHED|BPA|COMBO|EAST|SIDE|ACTIVITIES|TAI|REDD|ELECTRIC|WHITNEY|ENERGY|RISK|AUDIT|RESIDENT|BUDGET";
/** One word that can be a surname, with or without an initial before it, and the words and short forms that are none. */
const SURNAME = "([A-Z][., ] ?)?[A-Z][a-z]+[A-Za-z'’-]*[a-z]";
const NO_SURNAME = TITLE_WORK.split("|").map((w) => w[0] + w.slice(1).toLowerCase()).join("|") + "|Tort|Torts|Man|Bdgt|GenSvc|Varp?|Sunshine|RiskFin|Citywid[A-Za-z]*|ComOps[A-Za-z]*|ADGMOp[A-Za-z]*";
export const TITLE_NAMES = [
  [`([A-Z]{3,}_?[0-9]{5,}[A-Z0-9]*[^A-Za-z0-9]{1,6})((${WORK})( (${WORK})){0,2}[.]? *([)/&,;]|$))`, "$10\u0001$2"],
  [`([A-Z]{3,}_?[0-9]{5,}[A-Z0-9]*)([^A-Za-z0-9]{1,6})${NAME_WORD}( ${NAME_WORD}){0,2} *([)/&,;]|$)`, "$1$2[name left out]$4"],
  // "(Roe_RFQ12345)", "(P Roe_ABCDEF012345)", "(P Roe ABC012345)", "(HR-Roe)", "_P Roe (ABCD)" and "(Tech) P Roe".
  [`([(] *)((${NO_SURNAME})[ _-])`, "$10\u0001$2"],
  [`([(] *)${SURNAME}( *[_-] *RFQ| *[_-] *[A-Z]{4,}_?[0-9]{5,}| +[A-Z]{3,}[0-9]{5,})`, "$1[name left out]$3"],
  [`([(][A-Z/&]+ ?- ?)((${NO_SURNAME})[)])`, "$10\u0001$2"],
  [`([(][A-Z/&]+ ?- ?)${SURNAME}([)])`, "$1[name left out]$3"],
  ["(_ ?)[A-Z] [A-Z][a-z]{2,}( *[(])", "$1[name left out]$2"],
  ["([)] )[A-Z] [A-Z][A-Za-z]{2,}$", "$1[name left out]"],
  // "(ABC_N/A_DE.Roe)" and "Strategic Operations - Roe PACT".
  ["(_)[A-Z]{1,2}[.] ?[A-Z][a-z]{2,}([)])", "$1[name left out]$2"],
  [`(Operations *- *)${SURNAME}( PACT )`, "$1[name left out]$3"],
  // "(ABCDEF012345 P ROE for ABC)" and "(ROE-BACKDROP)".
  ["([A-Z]{4,}[0-9]{5,} )[A-Z] [A-Z][A-Za-z]{2,}( for )", "$1[name left out]$2"],
  [`([(/])((${TITLE_WORK}|BOROUGH|CITYWIDE|DCAS|NYCHA)-BACKDROP)`, "$10\u0001$2"],
  ["([(/])[A-Z]{4,}(-BACKDROP)", "$1[name left out]$2"],
  ["0\u0001", ""],
  // "Asbestos: Pat Roe - ABCDEF012345", "Special Repair Projects - Pat Roe - MSA 1234567" and "Law Dept: Pat Roe".
  [`(: *)${SOMEONE}( *${DASH} *| *: *)((MSA |[A-Z]{3,}_?)[0-9]{4,})`, "$1[name left out]$3$5"],
  [`((Special Repair Projects|Remediation|Healthy Homes) *${DASH} *)${SOMEONE}( *${DASH}| MSA|$)`, "$1[name left out]$5"],
  ["( [-–] *)[A-Z][a-z]+ [A-Z][.] [A-Z][a-z]+$", "$1[name left out]"],
  ["\\b([A-Z])[.]( ?)(Brighton|BRIGHTON|Jamaica|JAMAICA|Garvey|GARVEY|River|RIVER|Tremont|TREMONT|Robinson|ROBINSON|Hook|HOOK|Hood|Floor|Duty|Exhaust|THOMPSON|Ops|Office|COP|BK)\\b", "$1\u0001$2$3"],
  ["(^|[^A-Za-z.&'’])[A-Z][.] ?[.]?([A-Z]['’])?[A-Z][A-Za-z'’]+(-[A-Z][a-z]+)?", "$1[name left out]"],
  // What is left of a name after a comma: "[name left out],.Roe)".
  [`(\\[name left out\\]),[. ]*${NAME_WORD}([)])`, "$1$2"],
  ["\u0001", "."],
];
/** The same in the description of an item: after a request number, and "AS PER P.ROE". */
export const ITEM_NAMES = [
  [`([A-Z]{4,}_?[0-9]{5,}[A-Z0-9]*[^A-Za-z0-9]{1,6})[A-Z][.] ?${NAME_WORD}`, "$1[name left out]"],
  ["\\b((?:PER|Per|per|BY|By|by) )[A-Z][.] ?[A-Z][A-Za-z'’-]{2,}", "$1[name left out]"],
];
/** Places in a title where some have a person's name: two words, with none of TITLE_WORK in them. The whole title is left out then, also of some
 * where it is not a name: nobody can tell for sure. */
const TWO_WORDS = "([A-Za-z][A-Za-z'’\u00e2\u0080\u0099-]*[.]?,? [A-Za-z][A-Za-z'’\u00e2\u0080\u0099-]*[.]?)";
const ANY_DASH = "(?:-|–|—|\u00e2\u0080[\u0093\u0094])";
export const TITLE_PERSON = [
  `[(](?:[A-Za-z&/_. ]*[-_/] ?)? *${TWO_WORDS}(?:,? Jr[., ]*)? *(?:[-,/][^()]*)?[)]`,
  `[0-9]{5,}[A-Z]? *[-_]? *${TWO_WORDS} *(?:[)]|$)`,
  `(?:${ANY_DASH}|[/:]) *${TWO_WORDS} *${ANY_DASH}? *$`,
  `(?:${ANY_DASH}|/) *${TWO_WORDS}(?:, |-[A-Z]+_| *- *MSA)`,
  `(?:Consultant|${ANY_DASH}) *${TWO_WORDS} *(?:[(]|[A-Z]{5,}[0-9]{5,})`,
  `[(] *${TWO_WORDS} *(?:[-,/]|[)])`,
];
/** One of NYCHA's contract types ends with who asked for it. */
const nychaType = (c) => `regexp_replace(${text(c)}, '[ ?]*created at the request of .*$', '', 'i')`;

const replaceAll = (sql, rules) => rules.reduce((out, [from, to]) => `regexp_replace(${out}, ${q(from)}, ${q(to.replaceAll("$", "\\"))}, 'g')`, sql);
const withoutPerson = (sql) =>
  `(select case when not list_bool_or(list_transform(${TITLE_PERSON.map((rx) => `regexp_extract_all(t, ${q(rx)}, 1)`).join(" || ")} || [''], lambda x: x <> '' and not regexp_matches(upper(x), ${q(`(^|[^A-Z])(${TITLE_WORK})([^A-Z]|$)`)}))) then t end from (select ${sql} t))`;

/** NYCHA's note on what a purchase is for. On an agreement it is a title. On a purchase order staff type
 * anything there, and some notes name a tenant, so BetaNYC's copy leaves those out, and the email addresses and phone
 * numbers from the rest. Ten digits in a row stay: in the titles those are quote and contract numbers. */
export const nychaPurpose = (c, type) =>
  `case when "${type}" in ('BLANKET AGREEMENT', 'PLANNED AGREEMENT') and not regexp_matches(upper("${c}"), ${q("RELOCATION SERVICES DEP|\\bATTN\\b|\\bM(R|S|RS)[.] ")}) then ` +
  `regexp_replace(regexp_replace(${withoutPerson(replaceAll(text(c), TITLE_NAMES))}, ${q("[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+[.][A-Za-z0-9.-]+")}, '[email left out]', 'g'), ${q("[(][0-9]{3}[)][-. ]*[0-9]{3}[-. ]?[0-9]{4}|\\b[0-9]{3}[-. ][0-9]{3}[-. ][0-9]{4}\\b")}, '[phone left out]', 'g') end`;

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

/**
 * NYCHA's spending names people: tenants in a savings program, children in court settlements, paid workers,
 * small landlords. So the file names a payee by an allow-list: one whose name ENDS the way
 * only an organization's does (a legal form such as INC or LLC, or HOUSING AUTHORITY; not REALTY or MANAGEMENT, which people use too), or one of the governments, unions and companies listed here. Anything
 * after that ending, or any sign of a person or of two payees, and the name is left out: payee_name is null and
 * name_left_out is true. The published record is the Comptroller's; this is BetaNYC's choice about its own
 * copy, and it leaves out too much rather than too little.
 */
export const ORGANIZATION_ENDING =
  "\\b(INC|INCORPORATED|LLC|L[.]L[.]C|L L C|CORP|CORPORATION|LTD|LIMITED|LLP|L[.]?P|COMPANY|HDFC|ASSOCIATION|AUTHORITY|FOUNDATION)[., ]*$";
/** Governments, unions and companies whose name has no such ending, or a word that would hide it: whole names, read one by one in the
 * files of 2010 to 2026. Never how a name starts: a person's name could come after it. Add one only after reading it. */
const KNOWN_ORGANIZATIONS = JSON.parse(readFileSync(new URL("./nycha-organizations.json", import.meta.url), "utf8"));
/** Payees on contracts, read the same way: organizations whose name the rule below would leave out. Only for contracts. */
const CONTRACT_ORGANIZATIONS = JSON.parse(readFileSync(new URL("./nycha-contract-organizations.json", import.meta.url), "utf8"));
/** THE CHOICE, for NYCHA's contracts and its spending alike, about people paid on a contract under their own name: arbitrators and artists, but most of them workers hired by the hour before 2016.
 * true: only organizations are named on a contract. false: everybody on a contract is, but for the shapes of `personOnContract`. After a change: build
 * the table again, and change what README.md, DATA-SOURCES.json (then data.json) src/local-other-spending.ts and src/copy-answers.ts say of people on contracts; a test fails
 * until the last one is done. */
export const LEAVE_OUT_PEOPLE_ON_CONTRACTS = true;
/** Signs of a person, or of a payment to more than one payee. The last two: somebody who works alone, such as an arbitrator, and a letter the rules below cannot read. */
const PERSON =
  "[A-Z]/N/G|\\bN/G\\b|INFANT|\\bINF\\b|\\bMINOR\\b|J/W/O|GUARDIAN|BENEFIT OF|ESTATE OF|DECEASED|ADMINISTRAT(OR|RIX)|EXECUT(OR|RIX)|INDIVIDUALLY|C/O|F/?B/?O|A/K/A|ATTORNEY|ATTYS?\\b|\\bESQ|\\b(MR|MRS|MS|MISS|DR)[. ]|" +
  "\\b(AS|AND|OR|MBR|MEMBER|MGR|MANAGER|OWNER|TRUSTEE|TRUST|PRES|PRESIDENT|AGENT|SOLE|PROP|PROPRIETOR|HUSBAND|WIFE|DBA|PTR|PTRS|ET AL|FAMILY|MARSHAL|SHERIFF)\\b|D/B/A|&.*\\b(LLP|PLLC|P[.]?C)\\b|\\b(ARBITRATOR|MEDIATOR|REFEREE|CONSERVATOR|CUSTODIAN|RECEIVER|OBO|FBO)\\b|\\bON BEHALF|\\bEST[.] OF|\\bDEC'D|\\b([A-Z][.]N[.]G|A[.]K[.]A|J[.]W[.]O|F[.]B[.]O|O[.]B[.]O|D[.]B[.]A)\\b|\\bC[.]O[.]|[^ -~]";
/** A mark that can join a person to a company, on either side of it: "PAT ROE/ROE CONSULTING INC". Many companies have one too, so those BetaNYC
 * read are on the list; a new one stays without a name until somebody reads it. A comma before INC, and the like, is none. Section 8's rule covers this
 * another way. */
const JOINED = "[/+;:(]| -|- |^[^ ]+ [^ ].*[A-Z]-[A-Z]|[A-Z]-[A-Z]+ [A-Z]+ (INC|LLC|CORP)|, *[A-Z'.-]+ .*[A-Z]";
const LEGAL_COMMA = "[ ,]*,[ ,]*(INC|INCORPORATED|LLC|CORP|CORPORATION|CO|LTD|LP|LLP)\\b";
const JOINED_AND = "^[^ ,&]+[ ,]+[^ ,&].*&|& ?[A-Z'-]{2,} [A-Z'-]{2,} ";
const AND_TRADE = "^[^&]*& (ASSOCIATES|SONS|MANAGEMENT|HEATING)\\b[^&]*$";
/** Kinds of payment that go to people: no payee of these is named, whatever the name says. */
const TO_PEOPLE = "^(ACCRUED CONTINGENCY LIABILITY|TEMPORARY STAFF|LOCAL CARFARE)|STIPEND|SELF ?SUFF|\\b(FSS|F S S)\\b|SETTLEMENT";
/** Section 8 pays many small landlords whose company is their own name with REALTY LLC after it, or only LLC. So one
 * of their companies is named only when its name has a number or one of these words, AND what is left without these
 * words, the ones in the next list and, after a number, the ones of an address, cannot be somebody: at most one word,
 * and no initial beside it. */
const BUSINESS_WORD =
  "\\b(REAL|REALTY|RLTY|REIT|PROPERTY|PROPERTIES|PROPCO|HOLDINGS?|HOLDCO|MANAGE?MENT|MGMT|MGT|ASSOCIATES|ASSOCIATION|ASSOCS?|EQUITY|EQUITIES|HOUSING|HSG|HOUSES?|HOMES?|APARTMENTS?|APTS?|DEVELOPMENTS?|DEVELOPERS?|DEV|AVE|AVENUE|STREET|ESTATES?|TOWERS?|TERRACE|PLAZA|COURT|GARDENS?|" +
  "VENTURES?|PARTNERS|PARTNERSHIP|GROUP|ENTERPRISES?|INVESTMENTS?|INVESTORS?|INVESTING|CAPITAL|OWNERS?|RENTALS?|BUILDINGS?|BUILDERS?|LEASING|ASSETS?|MANOR|VILLAGE|HEIGHTS|RESIDENCES?|RESIDENTIAL|CONSTRUCTION|SERVICES?|CENTER|BROOKLYN|BRONX|QUEENS|HARLEM|NY|NYC|YORK|CONCOURSE|PARKWAY|BLVD|BOULEVARD|ROAD|" +
  "SOLUTIONS|ACQUISITIONS?|HOTEL|PORTFOLIO|TENANTS?|LESSEE|HTC|LIHTC|PACT|RAD|PRESERVATION|INCOME|AFFORDABLE|COMMUNITY|COMMUNITIES|RIVERBAY|HDFC|AUTHORITY|FOUNDATION|CONGREGATION|YESHIVA|CHURCH)\\b";
const NOT_A_NAME =
  "\\b(INC|INCORPORATED|LLC|CORP|CORPORATION|LTD|LIMITED|LLP|LP|COMPANY|CO|THE|OF|AT|ON|IN|BY|AND|FOR|NEW|EAST|WEST|NORTH|SOUTH|EASTERN|CENTRAL|GRAND|PLACE|SQUARE|CORNER|BRIDGE|OCEAN|VIEW|MASTER|LOW|MIXED|MODERATE|SENIOR|SUPPORTIVE|CITY|STATE|COUNTY|TOWN|II|III|IV|VI|VII|VIII|IX|PHASE|SERIES|" +
  "ONE|TWO|THREE|FOUR|FIVE|SIX|TEN|FIRST|SECOND|THIRD|FOURTH|FIFTH|SIXTH|ST|TH|ND|RD|AV|UNITED|AMERICAN|NATIONAL|METRO|URBAN|GLOBAL|USA|US|INTERNATIONAL|FAMILY|LIVING|MULTIFAMILY|CONDO|COOP|LOFTS?|CLUSTER|COMMONS|TRUST FUND|FUNDING|MUTUAL|NEIGHBORHOOD|IMPROVEMENT|SHORE|OZ|EXPERIENCE|TOGETHER|" +
  "BEDFORD|FLATBUSH|BUSHWICK|CROWN|JAMAICA|FLUSHING|CONEY|ISLAND|STATEN|MANHATTAN|ASTORIA|RIDGEWOOD|FORDHAM|TREMONT|MORRISANIA|HAVEN|CROTONA|KINGSBRIDGE|ROCKAWAY|FAR|LAURELTON|ELMHURST|WOODSIDE|SUNNYSIDE|EASTCHESTER|WILLIAMSBURG|GREENPOINT|BRIGHTON|SEAVIEW|PARKCHESTER|BROADWAY|NOSTRAND|ATLANTIC)\\b";
/** Places whose name has several words, and other words of an address: taken out only of a name that starts with a number. */
const PLACE =
  "\\b(BEACH CHANNEL|WHITE PLAINS|MORRIS PARK|CASTLE HILL|GUN HILL|KINGS HIGHWAY|REGO PARK|VAN CORTLANDT|VAN DUZER|VAN SICLEN|VAN BUREN|VAN PELT|(SAINT|ST) (MARKS|MARYS)|DE SALES|DE REIMER|LA SALLE|FOREST HILLS|PORT RICHMOND|MARBLE HILL|MOUNT HOPE|HUTCHINSON RIVER|" +
  "FRESH POND|MARCUS GARVEY|GUY R BREWER|BED STUY|FORT WASHINGTON|OZONE PARK|SILVER LAKE|SEA BREEZE|OVAL|DRIVE|LANE|LN|WAY|PARK|PKWY|HIGHWAY|UNIT|STUDIOS|COMPLEX|RESIDENTS?|SI|E|W|N|S)\\b";
const without = (sql, words) => `regexp_replace(${sql}, ${q(words)}, ' ', 'g')`;
/** The payee as the rules read it: capitals, one space between words. */
const vendor = `trim(regexp_replace(upper("Vendor"), '[ _]+', ' ', 'g'))`;
/** The name with the numbers that touch a word taken off: "ROE2", "2ROE" and "P2 ROE" have the word ROE. A name that starts with a number is an
 * address, whose "3B" is an apartment and not an initial. */
const unstuck = `regexp_replace(regexp_replace(regexp_replace(${vendor}, '([A-Z]{2,})[0-9]+', '\\1 ', 'g'), '[0-9]+([A-Z]{2,})', ' \\1', 'g'), '\\b([A-Z])[0-9]+ ([A-Z]{2,})', '\\1 \\2', 'g')`;
const apart = `case when regexp_matches("Vendor", '^ *[0-9]') then ${unstuck} else regexp_replace(${vendor}, '[0-9]+', ' ', 'g') end`;
const nameWords = without(without(without(apart, "'S\\b"), BUSINESS_WORD), NOT_A_NAME);
/** A word that could be read aloud, so part of a name, and an initial: two of the first, or one of each, can be somebody. */
const WORD = "\\b([A-Z]+[AEIOUY]|[A-Z]*[AEIOUY][A-Z]+|NG)\\b";
const SOMEBODY = `${WORD}.*${WORD}|\\b[A-Z]\\b.*${WORD}|${WORD}.*\\b[A-Z]\\b`;
/** Two or three letters that cannot be a word, so maybe initials, and a word beside them, with no street: "JR ROE REALTY LLC". */
const INITIALS = `^ *[B-DF-HJ-NP-TV-XZ]{2,3} .*${WORD}|${WORD}.* [B-DF-HJ-NP-TV-XZ]{2}\\b`;
const STREET_OR_PLACE = "^(ST|MT|BK|BX|NW|SW|NY) |\\b(AVE|AVENUE|STREET|ST|BLVD|BOULEVARD|ROAD|RD|PLACE)\\b";
/** Words of NOT_A_NAME that are surnames too, right after a first name or an initial, or before one and a comma. */
const PLACE_SURNAME =
  "(EAST|WEST|NORTH|SOUTH|EASTERN|GRAND|CORNER|BRIDGE|LOW|MASTER|TOWN|SHORE|SENIOR|YORK|CHURCH|HOUSE|BEDFORD|CROWN|HAVEN|FORDHAM|TREMONT|BRIGHTON|RIDGEWOOD|KINGSBRIDGE|LAURELTON|ELMHURST|WOODSIDE|EASTCHESTER|JAMAICA|ISLAND|STATEN|ASTORIA|MANHATTAN|FAR|CITY|OCEAN|URBAN)";
const PLACE_PERSON = `^([0-9]+ )?([A-Z]+[AEIOUY]|[A-Z]*[AEIOUY][A-Z]+|[A-Z][.]?)( [A-Z][.]?)? ${PLACE_SURNAME}\\b|^${PLACE_SURNAME}, ?[A-Z]+`;
const businessOnly =
  `(not regexp_matches(trim(regexp_replace(${unstuck}, '[ .]+', ' ', 'g')), ${q(PLACE_PERSON)}) and (not regexp_matches(${nameWords}, ${q(INITIALS)}) or regexp_matches(${vendor}, ${q(STREET_OR_PLACE)})) and regexp_matches(upper("Vendor"), ${q("[0-9]|" + BUSINESS_WORD)}) and not regexp_matches(case when regexp_matches("Vendor", '^ *[0-9]') then ${without(without(without(apart, PLACE), BUSINESS_WORD), NOT_A_NAME)} else ${nameWords} end, ${q(SOMEBODY)}))`;
/** In a Section 8 name, a mark that can join its owner to a company: "PAT TOWERS/NYC REALTY LLC", "PAT TOWERS/123 REALTY LLC", "PAT TOWERS, NYC
 * REALTY LLC" or "123 REALTY/PAT TOWERS LLC", where the surname is one of the words taken out above. A number alone in brackets, "(87)", joins
 * nothing, and neither does a hyphen in or after the first word: "MID-BRONX HDFC". */
const OWNER_AND_COMPANY = "^[^0-9]*([/+;:(] *[A-Z]|[/+;:] *[0-9]|[(] *[0-9]+[^0-9)]|, *[A-Z0-9])|^[^0-9 ]+ [^0-9]*[^0-9 ] ?- ?[A-Z0-9]|^[^0-9 ]+ +- *[A-Z]|^[0-9].*([/+;:] *[A-Z]+ [A-Z]|([(,]| -|- ) *[A-Z.'-]+ [A-Z.'-]+[) ]+[A-Z])";
/** The category in capitals, with one space for whatever is between its words: "Self-Sufficiency" is SELF SUFFICIENCY. */
const category = `trim(regexp_replace(upper(coalesce("Expense Category", '')), '[^A-Z0-9]+', ' ', 'g'))`;
/** Never named on a contract, whatever the choice above (src/requests.ts has the same for live answers; a test compares them): somebody a court named to act for another person, a child, a guardian, an estate, a joint
 * payee, and names joined by OR, with no number and no ending of an organization. It hides some companies too, but for those on the lists. */
export const LEGAL_PERSON =
  "\\bAD[ .-]+LITEM\\b|\\b[A-Z] ?/ ?N ?/ ?G\\b|\\bN ?/ ?G\\b|\\b[A-Z][.]N[.]G\\b|J ?/ ?W ?/ ?O|\\bJ[.]W[.]O|\\bINFANTS?\\b|\\bA MINOR\\b|, ?MINORS?\\b|\\bMINORS?[. ]*$|[(]MINOR|\\bMINOR CHILD|\\bGUARDIANS? (OF|FOR)\\b|\\b(LEGAL|AS|NATURAL) GUARDIAN|[,(] ?GUARDIAN|\\bGUARDIANS?[. ]*$|\\bC ?/ ?O\\b|\\bESTATE OF\\b|\\bDECEASED\\b|\\bEXECUT(OR|RIX)\\b|\\bADMINISTRAT(OR|RIX) OF\\b|\\bAS ADMINISTRAT(OR|RIX)\\b|, ?ADMINISTRAT(OR|RIX)\\b|BENEFIT OF|\\bEST[.]? OF\\b|\\bC[.]O[.]|\\bF ?/ ?B ?/ ?O\\b|\\bF[.]B[.]O|\\bFBO\\b|\\bINF[.]|, ?INF\\b|\\bDEC'D";
export const TWO_BY_OR = "^[^0-9]*[^0-9 ].*\\bOR\\b[^0-9]*[^0-9 ][^0-9]*$";
const listed = (names) => `trim(upper("Vendor")) in (${names.map(q).join(", ")})`;
const listedOnContract = listed([...KNOWN_ORGANIZATIONS, ...CONTRACT_ORGANIZATIONS]);
const personOnContract = `(not ${listedOnContract} and (regexp_matches(${vendor}, ${q(LEGAL_PERSON)}) or regexp_matches(${vendor}, ${q(TWO_BY_OR)}) and not regexp_matches(${vendor}, ${q(ORGANIZATION_ENDING)})))`;
/** The ending of an organization, no sign of a person, and nothing that can join a person to a company. */
const ORGANIZATION = `regexp_matches(${vendor}, ${q(ORGANIZATION_ENDING)}) and not regexp_matches(${vendor}, ${q(PERSON)})`;
const NOT_JOINED = `not regexp_matches(regexp_replace(${vendor}, ${q(LEGAL_COMMA)}, ' \\1', 'g'), ${q(JOINED)}) and (not regexp_matches(${vendor}, ${q(JOINED_AND)}) or regexp_matches(${vendor}, ${q(AND_TRADE)}))`;
const namedOnContract = (leaveOutPeople) => (leaveOutPeople ? `(${listedOnContract} or ${ORGANIZATION} and ${NOT_JOINED})` : "true");
const namedElsewhere =
  // Of the payments that go to people, only a public body's own, and nobody paid from a tenant's savings or a stipend.
  `${listed(KNOWN_ORGANIZATIONS)} and (not regexp_matches(${category}, ${q(TO_PEOPLE)}) or not regexp_matches(${category}, 'SELF ?SUFF|STIPEND|\\b(FSS|F S S)\\b') and regexp_matches(${vendor}, '^(NEW YORK CITY|NYC|NEW YORK STATE|NYS|BRIDGES AND TUNNELS)( |$)')) ` +
  `or not regexp_matches(${category}, ${q(TO_PEOPLE)}) and ${ORGANIZATION} ` +
  `and case when "Spending Category" = 'Section 8' or "Section 8" = 'Y' then not regexp_matches(regexp_replace(${vendor}, ${q(LEGAL_COMMA)}, ' \\1', 'g'), ${q(OWNER_AND_COMPANY)}) and ${businessOnly} else ${NOT_JOINED} end`;
/** Whether a NYCHA contract's vendor is named, with either choice. The one rule for the contracts and for what was paid on them: one file must not
 * name somebody the other leaves out, because both have the contract's number. */
export const contractNamedWhen = (leaveOutPeople) => `("Vendor" in ('N/A', 'N/A(Privacy/Security)') or not ${personOnContract} and ${namedOnContract(leaveOutPeople)})`;
const contractNamed = `coalesce(${contractNamedWhen(LEAVE_OUT_PEOPLE_ON_CONTRACTS)}, false)`;
/** Words of a title that say what the work is, and not who does it. */
const WORK_WORD =
  "\\b(ARCHITECT(S|URE|URAL)?|LANDSCAPE|DESIGN|ENGINEER(S|ING|ED)?|CONSULT(ING|ANT|ANTS)|CPA|LAW|LEGAL|ENERGY|GAS|STEAM|PLUMBING|HEATING|ELECTRIC(AL)?|ELEVATORS?|TESTING|TRAINING|TRUST|MARSHALS?|COURT|REPORT(ER|ERS|ING)|CARPENT(RY|ERS?)|CLEANING|FIRE|SAFETY|SECURITY|CCTV|" +
  "ENVIRONMENTAL|EQUIPMENT|SUPPLY|SUPPLIES|PARTS|REPLACEMENT|LOCKS?|FOOD|CATERING|KITCHEN|OFFICE|GENERAL|SMALL|PUBLIC|REPAIRS?|PAINTING|CABINETS?|MEDICINE|PRODUCTS?|STANDARD|ALL|WITH)\\b";
const nameWordsOf = (sql) => `list_filter(string_split(trim(regexp_replace(${[BUSINESS_WORD, NOT_A_NAME, WORK_WORD].reduce(without, `upper(${sql})`)}, '[^A-Z]+', ' ', 'g')), ' '), lambda x: length(x) > 2)`;
/** The same words, short ones too: a name can be only short words, "XU LI". */
const allWordsOf = (sql) => `list_filter(string_split(trim(regexp_replace(${[BUSINESS_WORD, NOT_A_NAME, WORK_WORD].reduce(without, `upper(${sql})`)}, '[^A-Z]+', ' ', 'g')), ' '), lambda x: length(x) > 1)`;
/** Text of a contract's record, but none where the vendor's name is left out and `most` or more of its own words, or all of them, are in the text: some
 * titles are "Hearing Officer Services - Pat Roe". */
const withoutVendor = (sql, column, most) =>
  `case when ${contractNamed} or len(list_intersect(${nameWordsOf('"Vendor"')}, ${nameWordsOf(`coalesce("${column}", '')`)})) < ${most} ` +
  `and not (len(${allWordsOf('"Vendor"')}) > 1 and list_has_all(${allWordsOf(`coalesce("${column}", '')`)}, ${allWordsOf('"Vendor"')})) then ${sql} end`;
/** Shapes no finished NYCHA file may have in a contract's vendor: another way than the rule that chose the names. */
const SHAPES_ON_CONTRACT = "'AD.LITEM|[A-Z] ?/ ?N ?/ ?G|J ?/ ?W ?/ ?O|INFANT|ESTATE OF|DECEASED|GUARDIAN (OF|FOR) |(LEGAL|NATURAL) GUARDIAN'";
const shapeOnContract = (sql) => `(regexp_matches(upper(${sql}), ${SHAPES_ON_CONTRACT}) or regexp_matches(upper(${sql}), '^[^0-9]*/ ?OR\\b[^0-9]*$') and not regexp_matches(upper(${sql}), ${q(ORGANIZATION_ENDING)}))`;
/** Whether the file names a line's payee, with either choice: the tests look at both. */
export const nychaNamedWhen = (leaveOutPeople) => `("Vendor" in ('N/A', 'N/A(Privacy/Security)') or case when "Spending Category" = 'Contracts' then ${contractNamedWhen(leaveOutPeople)} else ${namedElsewhere} end)`;
const nychaNamed = nychaNamedWhen(LEAVE_OUT_PEOPLE_ON_CONTRACTS);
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
/** Whether the lines with one check number and amount have more than one value in a column. */
const sameCheck = (amount, column) =>
  `("Document ID", ${amount}) in (select ("Document ID", ${amount}) from DOWNLOAD group by "Document ID", ${amount} having count(distinct coalesce("${column}", '')) > 1)`;
/** Whether another column has a payee's name: as it is written, or two or more words of it, all of them or those of one of its payees, in any order.
 * One of its payees is not looked for in a name with a word of a place or an office. */
const NYCHA_KEPT = ["Contract ID", "Release Number", "Industry", "Funding Source", "Responsibility Center", "Expense Category", "Expense Category Code", "Program", "Project", "Purchase Order Type", "Document ID"];
const wordsOf = (sql) => `regexp_split_to_array(upper(coalesce(${sql}, '')), '[^A-Z0-9]+')`;
const payees = `list_filter(list_transform(list_append(case when regexp_matches(upper("Vendor"), '\\b(PLAZA|AREA|DEPT|DEPARTMENT|DIVISION|OFFICE|STREET|AVE|AVENUE)\\b') then [] else regexp_split_to_array(upper("Vendor"), ' (AND|OR|OF|FOR|AS|A|AN|LEGAL GUARDIAN) |[&/;+(]') end, upper("Vendor")), lambda p: list_filter(${wordsOf("p")}, lambda w: length(w) > 0)), lambda p: len(p) > 1 and len(list_filter(p, lambda w: length(w) > 2)) > 0)`;
const nameRepeated =
  `(length("Vendor") > 4 and contains(upper(concat_ws('|', ${NYCHA_KEPT.map((c) => `"${c}"`).join(", ")})), upper(trim("Vendor"))) or ` +
  `len(list_filter(${payees}, lambda p: ${NYCHA_KEPT.map((c) => `list_has_all(${wordsOf(`"${c}"`)}, p)`).join(" or ")})) > 0)`;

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
    rules: { "every row has a kind and an agency code": "kind is null or not regexp_full_match(coalesce(agency_code, ''), '[0-9]{3}')" },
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
    rules: { "every row has a kind and an agency code": "kind is null or not regexp_full_match(coalesce(agency_code, ''), '[0-9]{3}')" },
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
      vendor: `case when ${contractNamed} then ${text("Vendor")} end`,
      name_left_out: `${text("Vendor")} is not null and not ${contractNamed}`,
      purpose: withoutVendor(nychaPurpose("Purpose", "Purchase Order Type"), "Purpose", 1),
      item_category: text("Item Category"),
      // Two words or more: one alone is the kind of thing, or a maker's name.
      item_description: withoutVendor(replaceAll(text("Item Description"), ITEM_NAMES), "Item Description", 2),
      quantity_ordered: text("Quantity Ordered"),
      ...Object.fromEntries([["current_amount", "Current Amount"], ["original_amount", "Original Amount"], ["invoiced_amount", "Invoiced Amount"]].map(([name, m]) => [
        name,
        `case "Record Type" when 'Agreement' then ${money(`Contract ${m}`)} when 'Release' then ${money(`Release ${m}`)} else ${money(`Line ${m === "Original Amount" ? "Original amount" : m}`)} end`,
      ])),
      start_date: usDay("Start Date"),
      end_date: usDay("End Date"),
      approved_date: usDay("Approved Date"),
      responsibility_center: center,
      location: text("Location"),
      contract_type: nychaType("Contract Type"),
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
      ...CENTER_RULE,
      "a vendor whose name is left out, or a child, a guardian, an estate or a joint payee, got through": `vendor is not null and (name_left_out or ${shapeOnContract("vendor")})`,
      "no note of a purchase order, email address or phone number got through": "purpose is not null and (purchase_order_type = 'PURCHASE ORDER' or contains(purpose, '@') and regexp_matches(purpose, '@[A-Za-z]+[.]') or regexp_matches(purpose, '(^|[^0-9])[0-9]{3}[^0-9A-Za-z]{1,3}[0-9]{3}[^0-9A-Za-z]?[0-9]{4}([^0-9]|$)'))",
      // Another way than the one that took the names out.
      "a staff member's name got through": "regexp_matches(contract_type, '(?i)(request of|created by|attn)') or regexp_matches(purpose, '[A-Z]{4,}[0-9]{6} *[-–] *[A-Z][.] ?[A-Z][a-z]+') or regexp_matches(purpose, ': *[A-Z][a-z]+ [A-Z][A-Za-z-]+[^A-Za-z0-9]{1,5}(MSA |[A-Z]{4,})[0-9]{5}')",
      "a staff member's name got through in an item": "regexp_matches(item_description, '[A-Z]{4,}[0-9]{6} *[-–] *[A-Z][.] ?[A-Z][a-z]+')",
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
      responsibility_center: center,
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
    rules: CENTER_RULE,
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
      responsibility_center: center,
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
    rules: CENTER_RULE,
  },

  "spending-nycedc": {
    columns: ["Budget Name", "Capital Project", "Check Amount", "Commodity Line", "Contract ID", "Contract Purpose", "Department", "Entity Contract #", "Expense Category", "Expense Category Code", "Fiscal year", "Other Government Entities", "Payee Name", "Spending Category"],
    checks: { "Fiscal year": "year", "Check Amount": "money", "Contract ID": "contract id", "Spending Category": ["Capital Contracts", "Contracts"],
      // Six records of one contract name the Department of Small Business Services. The contract is in NYCEDC's own contracts file too.
      "Other Government Entities": ["NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION", "Department of Small Business Services"] },
    select: {
      fiscal_year: '"Fiscal year"::smallint',
      payee_name: text("Payee Name"),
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
      payee_name: `case when ${nychaNamed} then ${text("Vendor")} end`,
      name_left_out: `${text("Vendor")} is not null and not coalesce(${nychaNamed}, false)`,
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
      responsibility_center: center,
      expense_category: text("Expense Category"),
      expense_category_code: text("Expense Category Code"),
      program: text("Program"),
      project: text("Project"),
    },
    money: ["amount_spent", "check_amount"],
    order: "fiscal_year, spending_category, payee_name, issue_date, document_id",
    yearly: "Year",
    input: {
      // A contract has its own rule for names, and Section 8 has another.
      "a line is both a contract's and Section 8's": `"Spending Category" = 'Contracts' and "Section 8" = 'Y'`,
      "the status RECONCILED UNACCOUNTED is not in 2010 to 2012, and every answer says it is": `"Check Status" = 'RECONCILED UNACCOUNTED' and "Year"::integer not between 2010 and 2012`,
      "a check is dated in another year than its file's": `year("Issue Date"::date) <> "Year"::integer`,
      "another column repeats a name that is left out": `not coalesce(${nychaNamed}, false) and ${nameRepeated}`,
      // A number can be on two payments, of two amounts. With one amount too, nothing could tell their lines apart, and voiding one would take out
      // both. A payment and its void have one date; the void's payee is sometimes spelled another way, or withheld.
      "one check number and amount has two payees or two dates": `"Document ID" not in ('', '-', 'N/A') and (${sameCheck(money("Check Amount"), "Vendor")} or ${sameCheck(`abs(${money("Check Amount")})`, "Issue Date")})`,
      "a payroll line has only its check's amount": `"Spending Category" = 'Payroll' and coalesce("Amount Spent", '-') not in ('-', '')`,
      "every line but payroll's has its check's number": `"Spending Category" <> 'Payroll' and coalesce("Document ID", '') in ('', '-', 'N/A')`,
    },
    rules: {
      ...CENTER_RULE,
      // Another way than the one that chose the names.
      "no name of a person got through":
        "payee_name is not null and name_left_out or spending_category = 'Contracts' and " + shapeOnContract("payee_name") + " or " +
        "spending_category <> 'Contracts' and payee_name is not null and not starts_with(payee_name, 'N/A') and (regexp_matches(upper(payee_name), 'INFANT|GUARDIAN|ESTATE OF|ATTORNEY|/N/G|J/W/O|C/O') " +
        "or regexp_matches(upper(payee_name), '[^A-Z](PTR|MBR|ET AL|TRUST|MARSHAL)([^A-Z]|$)') and not regexp_matches(upper(payee_name), 'TRUST FUND|^NYC RETIREMENT SYSTEMS TRUST') or regexp_matches(upper(expense_category), 'STIPEND|SELF.?SUFF'))",
      // Each check is the sum of its lines, or a line's share is not what it says. Five numbers of 2018 and 2019 are on two payments each, of
      // two amounts, to one payee on one day: so by number and amount.
      "a check is not the sum of its lines":
        "not is_void and document_id not in ('N/A') and (document_id, check_amount) in (select (document_id, check_amount) from read_parquet(FILE) where not is_void and document_id not in ('N/A') group by document_id, check_amount having coalesce(sum(amount_spent), 0) <> check_amount)",
    },
  },
};
