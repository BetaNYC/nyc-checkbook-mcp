# nyc-checkbook-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/BetaNYC/nyc-checkbook-mcp/blob/main/LICENSE)
[![CI](https://github.com/BetaNYC/nyc-checkbook-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/BetaNYC/nyc-checkbook-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@betanyc/nyc-checkbook-mcp.svg)](https://www.npmjs.com/package/@betanyc/nyc-checkbook-mcp)

Bringing New York City's checkbook to AI assistants everywhere.

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server for NYC Checkbook data — spending, contracts, budget, payroll, and revenue — powered by the [Checkbook NYC public API](https://www.checkbooknyc.com/data-feeds/api).

Checkbook NYC is the NYC Comptroller's financial transparency platform. It tracks $129B+ in annual city spending across 52,000+ vendors and 188,000+ contracts.

Vibe coded with [Claude](https://claude.ai) by [BetaNYC](https://beta.nyc).

**[What's changed](WHATS-CHANGED.md)**: new tools, changes to what the tools return, and corrections, newest first.

**[Where the data comes from](DATA-SOURCES.json)**: each kind of data, its publisher, how current it is, its terms, and where to report an error. Also published as a DCAT-US 3.0 catalog, [data.json](data.json).

## Contents

* [Getting started](#getting-started)
* [What it does](#what-it-does)
* [Tools reference](#tools-reference)
* [Example queries](#example-queries)
* [Common agency codes](#common-agency-codes)
* [Installation](#installation)
* [Claude Desktop configuration](#claude-desktop-configuration)
* [Notes from BetaNYC](#notes-from-betanyc)
* [BetaNYC's copies of the data](#betanycs-copies-of-the-data)
* [API notes and limits](#api-notes-and-limits)
* [Getting help and the upstream project](#getting-help-and-the-upstream-project)
* [Contributing](#contributing)
* [Development](#development)
* [About BetaNYC](#about-betanyc)
* [Related BetaNYC MCP servers](#related-betanyc-mcp-servers)
* [Releases](#releases)
* [Acknowledgments](#acknowledgments)
* [License](#license)

---

## Getting started

To use this server you will need:

* Node 18 or later
* An MCP client, such as Claude Desktop or Claude Code

**No API key is required.** Checkbook NYC is a public API, so this server works out of the box — no signup, no token, no environment variables to set.

Note that the API is rate-limited to **one request per second**. This server enforces that internally, so you do not need to manage it yourself. See [API notes and limits](#api-notes-and-limits).

---

## What it does

Exposes 14 tools over MCP. One of them, `smart_search`, is off unless the server is started with the environment variable `CHECKBOOK_ENABLE_SMART_SEARCH` set to `1` or `true`. While it is off, it sends nothing and answers that it is disabled, pointing to the structured tools. A server set up with [BetaNYC's copies of the data](#betanycs-copies-of-the-data) has two more, `sum_spending` and [`follow_the_money`](#follow-the-money), can answer `search_annual_payroll`, and its contracts, budget and revenue tools can count and add up. Contracts can be searched by vendor name, and budget, revenue and spending have NYCHA's too, and spending NYCEDC's.

| Tool | Description |
|---|---|
| `search_contracts` | Structured contract search with filters (agency, vendor, status, amount, dates, MWBE) |
| `get_contract` | Look up a single contract by ID |
| `search_spending` | Search spending (check) records by agency, payee, contract, date, amount |
| `search_budget` | Search budget data by agency, department, fiscal year |
| `search_payroll` | Search payroll records by agency, title, pay frequency, pay date, amount range (single payments, no employee names) |
| `search_annual_payroll` | What each City employee was paid in each fiscal year, with names, and totals by agency, title, year or borough. Only with [BetaNYC's copy](#yearly-payroll) |
| `search_revenue` | Search revenue data by agency and fiscal year |
| `get_agency_spending` | All spending for a specific agency in a fiscal year |
| `search_nycedc_contracts` | NYCEDC / Other Government Entities (OGE) contracts — separate from citywide |
| `search_nycha_contracts` | NYCHA (Housing Authority) contracts at release/line-item granularity |
| `smart_search` | Off by default (see above and the note under *Tools reference*). When switched on, it reads the checkbooknyc.com search page, which usually answers that it is unavailable |
| `whats_changed` | What changed in this server, newest first, from [WHATS-CHANGED.md](WHATS-CHANGED.md) (filter by date or tag). With no filter it gives the newest few and says how many more there are |
| `about_betanyc` | Who built this server, where to report a bug in this server or ask for a new feature, and BetaNYC's links |
| `about_data` | Where each kind of data comes from, from [DATA-SOURCES.json](DATA-SOURCES.json): the publisher, whether it is an official record, how current it is, terms and credit line, where to check a figure and where to report an error (filter by topic or tool name). With no topic it gives a short list of every source; a topic gives the full entry |

Every answer names its source and publisher, links to the Checkbook NYC API page, and gives the time it was fetched (a `source` object and a line after the JSON). An answer from one of [BetaNYC's copies](#betanycs-copies-of-the-data) links to the data feeds page and gives the day of the download instead. `about_data` says BetaNYC modified this data (it turns XML into JSON, asks for fewer fields and trims spaces from values), so that line says so too: "BetaNYC modified this data: … This copy should not be considered the official record. Fetched … Official record: …". Every list says which records it holds, of how many, and which `page` to ask for next (a `showing` sentence).

Every tool only reads data, and says so to your AI app: each declares MCP tool annotations (`readOnlyHint: true`; `openWorldHint: true` on the Checkbook tools, which call the live API).

> **Finding a vendor by name?** On a server with BetaNYC's copy of the contracts, use `search_contracts(vendor_name="…")`. Without one: the contracts API filters vendors only by `vendor_code` (there is no name lookup). Use `search_spending(payee_name="…")` to find checks paid to a named vendor. Note that many NYC contracts are held by resellers, so a software/product name may not match the contract's own vendor.

---

## Tools reference

> **`smart_search` is disabled by default, so it has no parameter table here.** The checkbooknyc.com `/smart_search` path is **not a supported Checkbook NYC API endpoint** — it is a WAF-fronted (Incapsula), JavaScript-rendered web page, confirmed with the NYC Comptroller's office. This server does not call it by default; the tool stays registered but returns opt-in guidance unless `CHECKBOOK_ENABLE_SMART_SEARCH` is `1` or `true` (and even then it is almost always WAF-blocked server-side). For vendor-name lookups use `search_spending(payee_name="…")`.

### `search_contracts`

Search registered or pending NYC contracts with structured filters.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `status` | string | no | `registered` | `registered` or `pending` |
| `category` | string | no | `expense` | `expense`, `revenue`, or `all` |
| `fiscal_year` | string | no | — | e.g. `"2024"` |
| `agency_code` | string | no | — | 3-digit code, e.g. `"858"` for OTI/DoITT |
| `vendor_name` | string | no | — | On a server with [BetaNYC's copy](#betanycs-copies-of-the-data): the vendor's name, or part of it. Elsewhere **not a supported contracts filter**: the Checkbook API has no vendor-name parameter and no name→code lookup. Supplying it returns actionable guidance (use `vendor_code`, or `search_spending(payee_name=…)` for name search). |
| `vendor_code` | string | no | — | Vendor ID code (the live API's only vendor filter for contracts) |
| `contract_id` | string | no | — | e.g. `"CT185820201424467"` |
| `amount_min` | number | no | — | Minimum current contract amount |
| `amount_max` | number | no | — | Maximum current contract amount |
| `start_date_from` | string | no | — | YYYY-MM-DD |
| `start_date_to` | string | no | — | YYYY-MM-DD |
| `end_date_from` | string | no | — | YYYY-MM-DD |
| `end_date_to` | string | no | — | YYYY-MM-DD |
| `award_method` | string | no | — | Award method code |
| `mwbe_category` | string | no | — | M/WBE category code |
| `industry` | string | no | — | Industry code |
| `contract_type` | string | no | — | Contract type code |
| `purpose` | string | no | — | Words in the contract's purpose |
| `pin` | string | no | — | Contract PIN |
| `registration_date_from` / `registration_date_to` | string | no | — | YYYY-MM-DD, registered contracts only |
| `received_date_from` / `received_date_to` | string | no | — | YYYY-MM-DD, pending contracts only |
| `contract_includes_sub_vendors` | number | no | — | `1` for contracts with sub-vendors, registered contracts only |
| `include_sub_vendors` | boolean | no | `false` | Append sub-vendor / subcontractor detail columns (`sub_vendor`, `sub_vendor_mwbe_category`, `sub_contract_current_amount`, …) to the response. Registered `expense` or `all` only; ignored for `pending` and for `category="revenue"`, whose domains list no sub-vendor columns. |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page (max 20000) |

**Amounts with `fiscal_year`, from the live API:** a registered contract's amount and version are the ones in that fiscal year, which can be an older version, while spent to date is not limited to that year. So spending can look higher than the amount (seen 2026-12-23: version 1 at $1.2M beside $2.9M spent; `get_contract` showed version 3 at $2.9M). Such answers carry a `note` saying so. For the latest amount, use `get_contract`.

**Known API limitation:** registered `revenue` searches with `fiscal_year` return no rows. Checkbook NYC reports a match count but sends no records, whatever columns are requested (live, 2026-10-16). The tool refuses that combination with an error and guidance, without sending a request. Search without `fiscal_year` and narrow by date range instead.

Registered `expense` and `all` responses include documented WBE/EBE flags (`prime_woman_owned_business`, `prime_emerging_business`) and lineage/registration columns (`mocs_registered`, `contract_class`, `parent_contract_id`, `prime_contract_version`) in addition to the core fields.

**Record field names depend on `status` and `category`.** The API resolves a different domain for each, and records are returned with the API's own field names, not normalized:

| Shape | Field names | Example fields |
|---|---|---|
| registered, `expense` or `all` | `prime_contract_*` | `prime_contract_id`, `prime_contract_purpose`, `prime_contracting_agency`, `prime_vendor_spent_to_date` |
| registered, `revenue` | plain | `contract_id`, `purpose`, `agency`, `prime_mwbe_category`, `woman_owned_business`, `version` (no spent-to-date, no sub-vendors) |
| `pending`, any category | plain | `contract_id`, `purpose`, `agency`, `received_date` |

```
search_contracts(agency_code="858", fiscal_year="2024")
search_contracts(vendor_code="V0000012345", status="registered")
search_contracts(amount_min=100000, amount_max=500000, mwbe_category="3")
search_contracts(agency_code="858", fiscal_year="2024", include_sub_vendors=true)
```

> **Finding contracts by vendor NAME:** the contracts API filters vendors only by `vendor_code`, not by name (there is no name→code lookup in the API). To search by name, use `search_spending(payee_name="…")` for checks paid to a vendor. Many contracts are held by resellers, so a product/software name may not match the contract's own vendor.

---

### `get_contract`

Look up a single contract by ID.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `contract_id` | string | yes | — | e.g. `"CT185820201424467"` or `"DO185820252009241"` |
| `status` | string | no | `registered` | `registered` or `pending` |
| `category` | string | no | `expense` | `expense` or `revenue`. Field names follow the same per-shape table as `search_contracts`. |

```
get_contract("CT185820201424467")
get_contract("DO185820252009241")
```

---

### `search_spending`

Search NYC spending records (checks issued to vendors).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `fiscal_year` | string | no* | — | e.g. `"2024"` |
| `agency_code` | string | no | — | 3-digit agency code |
| `payee_name` | string | no | — | Payee/vendor name |
| `contract_id` | string | no | — | Filter by contract |
| `issue_date_from` | string | no* | — | YYYY-MM-DD |
| `issue_date_to` | string | no | — | YYYY-MM-DD |
| `amount_min` | number | no | — | Minimum check amount |
| `amount_max` | number | no | — | Maximum check amount. Without `amount_min` the range starts at 0, so negative checks (corrections) are left out |
| `expense_category` | string | no | — | Expense category code |
| `spending_category` | string | no | — | `"cc"` Capital Contracts, `"c"` Contracts, `"p"` Payroll, `"o"` Others, `"ta"` Trust & Agency. Omit for total spending. Any other value is refused. |
| `mwbe_category` | string | no | — | M/WBE category code |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page (max 20000; 1000 from [BetaNYC's copy](#betanycs-copies-of-the-data)) |
| `live` | boolean | no | — | Only on a server with BetaNYC's copy: `true` asks the live API |

*Either `fiscal_year` or `issue_date_from` is required (enforced). On a server with BetaNYC's copies, `entity="nycedc"` and `entity="nycha"` need neither.

The `spending_category` codes are Checkbook NYC's own ([its code list](https://www.checkbooknyc.com/ref_code_list/spending_category), read 2026-12-23). Up to version 1.8.0 the description said `"c"` was capital and `"e"` expense: `"c"` is Contracts, and `"e"` matched nothing, which read as "no spending".

```
search_spending(agency_code="858", fiscal_year="2024")
search_spending(payee_name="SHI International", fiscal_year="2025")
```

---

### `search_budget`

Search NYC budget allocations.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `fiscal_year` | string | no | — | e.g. `"2026"` (sent to the API as the Budget domain's `year` criterion) |
| `agency_code` | string | no | — | 3-digit agency code |
| `department_code` | string | no | — | Department code |
| `budget_code` | string | no | — | Budget code |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page |

---

### `search_payroll`

Search NYC payroll records. **Requires `fiscal_year` or `calendar_year`.**

> The Checkbook NYC API does **not** expose employee names — payroll records are keyed by agency, title, pay frequency, and pay date. There is no employee-name search. For names, or pay for a whole year, use [`search_annual_payroll`](#search_annual_payroll).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `fiscal_year` | string | no* | — | e.g. `"2026"` |
| `calendar_year` | string | no* | — | e.g. `"2025"` |
| `agency_code` | string | no | — | 3-digit agency code |
| `title` | string | no | — | Job title (partial match) |
| `pay_frequency` | string | no | — | e.g. `"BI-WEEKLY"`, `"SUPPLEMENTAL"` |
| `pay_date_from` | string | no | — | YYYY-MM-DD |
| `pay_date_to` | string | no | — | YYYY-MM-DD |
| `amount_min` | number | no | — | Minimum payment amount |
| `amount_max` | number | no | — | Maximum payment amount |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page |

*Either `fiscal_year` or `calendar_year` is required (enforced).

---

### `search_annual_payroll`

What City employees were paid in each fiscal year, names included. It answers only from [BetaNYC's copy](#yearly-payroll) of the City's yearly payroll file; without the copy it says so, and asks nobody else.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | string | no | — | Employee's name, in any case and order: `last first` or `first last`. Extra spaces and signs do not matter |
| `name_match` | string | no | `words` | `words`: whole words of the name. `starts_with`: the start of each word is enough |
| `agency` | string | no | — | Agency name, or its payroll number, e.g. `"056"` for NYPD. Words that several agencies have find them all, and the answer lists them |
| `title` | string | no | — | Job title (partial match) |
| `borough` | string | no | — | Borough of the workplace |
| `fiscal_year` | string | no | — | e.g. `"2026"` |
| `pay_basis` | string | no | — | `per Annum`, `per Day`, `per Hour` or `Prorated Annual` |
| `leave_status` | string | no | — | On June 30: `ACTIVE`, `CEASED`, `ON LEAVE`, `ON SEPARATION LEAVE` or `SEASONAL` |
| `amount_min` / `amount_max` | number | no | — | Pay range, in dollars |
| `amount_of` | string | no | `total` | The pay that range looks at: `total`, `regular`, `overtime`, `other` or `base_salary`. With it, the list is sorted by that pay, largest first |
| `group_by` | string | no | — | Totals by `agency`, `title`, `fiscal_year` or `borough` instead of records |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page (max 1000) |

```
search_annual_payroll(agency="Fire Department", title="paramedic", fiscal_year="2026")
search_annual_payroll(group_by="agency", fiscal_year="2026", amount_of="overtime")
```

---

### `search_revenue`

Search NYC revenue data.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `fiscal_year` | string | no | — | e.g. `"2026"` |
| `budget_fiscal_year` | string | no | — | e.g. `"2026"` |
| `agency_code` | string | no | — | 3-digit agency code |
| `revenue_category` | string | no | — | 2-character revenue category code |
| `revenue_class` | string | no | — | Revenue class code |
| `revenue_source` | string | no | — | Revenue source code |
| `fund_class` | string | no | — | Fund class code |
| `funding_class` | string | no | — | Funding class code |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page |

---

### `get_agency_spending`

All spending for a specific agency in a fiscal year.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `agency_code` | string | yes | — | 3-digit agency code, e.g. `"858"` for OTI |
| `fiscal_year` | string | yes | — | e.g. `"2025"` |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page (max 20000; 1000 from [BetaNYC's copy](#betanycs-copies-of-the-data)) |
| `live` | boolean | no | — | Only on a server with BetaNYC's copy: `true` asks the live API |

```
get_agency_spending("858", "2025")   // OTI/DoITT
get_agency_spending("056", "2025")   // NYPD
```

---

### `search_nycedc_contracts`

Search NYCEDC / Other Government Entities (OGE) contracts (Checkbook domain `Contracts_OGE`), which are separate from citywide contracts. Registered expense contracts only.

Results carry `apt_pin` only when you do **not** filter by `fiscal_year`. The API lists that response column as valid without `fiscal_year` and rejected it on a `fiscal_year` search (#40), so it is requested only then.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `fiscal_year` | string | no | — | e.g. `"2024"` |
| `vendor_name` | string | no | — | Prime vendor name (first 3 chars matched) |
| `contract_id` | string | no | — | Contract number |
| `entity_contract_number` | string | no | — | OGE entity contract number |
| `other_government_entities_code` | string | no | — | OGE agency code |
| `award_method` | string | no | — | Award method code |
| `expense_category` | string | no | — | Expense category code |
| `budget_name` | string | no | — | Budget name (first 3 chars matched) |
| `commodity_line` | string | no | — | Commodity line code |
| `pin` | string | no | — | Contract PIN / tracking number |
| `amount_min` / `amount_max` | number | no | — | Current contract amount range |
| `start_date_from` / `start_date_to` | string | no | — | YYYY-MM-DD |
| `end_date_from` / `end_date_to` | string | no | — | YYYY-MM-DD |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page (max 20000) |

---

### `search_nycha_contracts`

Search NYCHA (New York City Housing Authority) contracts (Checkbook domain `Contracts_NYCHA`), reported at release / line-item granularity (funding source, program/project, responsibility center).

**Results carry a `year` field only when you filter by `fiscal_year`.** The API lists the `year` response column as valid with `fiscal_year` and rejected it on a search without (#40), so it is requested only then. Without `fiscal_year`, results carry no year or fiscal-year field. When the year matters, filter by `fiscal_year`, one call per year, together with another filter. The live API counts a year this way: agreements in effect at any time in that calendar year, with all their releases and lines, and purchase orders approved in it. So a vendor with old contracts only has no records for a later year, and each answer for a year says what it means. Each record still has its own `start_date`, `end_date`, and `approved_date`.

**When the live API answers, give at least one filter besides `fiscal_year`** (BetaNYC's local copy needs none). With no filter, or `fiscal_year` alone, Checkbook NYC matches over a million NYCHA records (1,754,779 for FY2025) and sends none of them back, whatever columns are asked for (live, 2026-12-23). The tool refuses those calls with guidance and sends no request. A broad filter, such as a common vendor name, can still hit Checkbook NYC's database time limit, which the server reports as such.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `fiscal_year` | string | no | — | e.g. `"2024"` |
| `vendor_name` | string | no | — | Vendor name (contains match) |
| `vendor_code` | string | no | — | Vendor number / code |
| `contract_id` | string | no | — | Contract ID |
| `purchase_order_type` | string | no | — | Purchase order type code |
| `responsibility_center` | string | no | — | Responsibility center code |
| `contract_type` | string | no | — | Contract type code |
| `award_method` | string | no | — | Award method code |
| `industry` | string | no | — | Industry type code |
| `other_government_entities_code` | string | no | — | NYCHA agency code |
| `purpose` | string | no | — | Contract purpose (contains match) |
| `pin` | string | no | — | PO header ID / PIN |
| `amount_min` / `amount_max` | number | no | — | Contract amount range |
| `start_date_from` / `start_date_to` | string | no | — | YYYY-MM-DD |
| `end_date_from` / `end_date_to` | string | no | — | YYYY-MM-DD |
| `approved_date_from` / `approved_date_to` | string | no | — | Release approved date range (YYYY-MM-DD) |
| `page` | number | no | `1` | Pagination |
| `page_size` | number | no | `50` | Results per page (max 20000) |

---

## Example queries

Natural-language questions this MCP can answer today, by persona:

- **Watchdog/journalist:** "How much did the city actually pay a given vendor in FY2024, and through which agencies?" — `search_spending` filters payment records by payee name, agency, fiscal year, date range, and amount.

- **Accountability researcher:** "Which registered expense contracts over $500,000 did the Department of Transportation hold in FY2025?" — `search_contracts` filters by agency, fiscal year, amount range, status, industry, and M/WBE category (use `get_contract` for full detail on one contract by ID).

- **Budget analyst:** "What was the NYPD's adopted budget for FY2026, broken down by budget code?" — `search_budget` returns budget lines by agency, department, budget code, and fiscal year (`get_agency_spending` gives the companion "what did they actually spend" view).

- **Labor/compensation reporter:** "What did FDNY paramedics earn in FY2026, and which pay frequencies show the most supplemental pay?" — `search_payroll` filters by agency, job title, pay frequency, pay date, and amount range. On a server with BetaNYC's copy, `search_annual_payroll` gives each employee's pay for the year, and totals by title.

- **Fiscal-policy researcher:** "How much revenue did the Department of Finance collect in FY2025, grouped by revenue category?" — `search_revenue` filters by agency, revenue category/class/source, fund class, and fiscal year.

---

## Common agency codes

Each code below was checked against Checkbook NYC: one `search_budget` call per code (2026-10-12 and 13, #37), and [Checkbook NYC's agency list](https://www.checkbooknyc.com/ref_code_list/agency) (2026-11-18). `836` (Department of Finance) is checked on that list only. The names are the ones on that list, except `858`: Checkbook NYC still calls it the Department of Information Technology and Telecommunications (DoITT), the agency now named the Office of Technology and Innovation (OTI). Check a code you do not see here the same way: `search_budget(agency_code="…", page_size=1)` and read the `agency` field, or look it up on the list.

| Code | Agency |
|---|---|
| `002` | Mayoralty |
| `040` | Department of Education |
| `056` | Police Department |
| `057` | Fire Department |
| `071` | Department of Homeless Services |
| `072` | Department of Correction |
| `127` | Financial Information Services Agency |
| `801` | Department of Small Business Services |
| `826` | Department of Environmental Protection |
| `841` | Department of Transportation |
| `846` | Department of Parks and Recreation |
| `836` | Department of Finance |
| `856` | Department of Citywide Administrative Services |
| `858` | Office of Technology and Innovation (OTI / DoITT) |

---

## Installation

### npx (recommended — no install required)

```bash
npx @betanyc/nyc-checkbook-mcp
```

From 1.6.4, each release is also published to the [official MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.BetaNYC/nyc-checkbook-mcp`.

### Global install

```bash
npm install -g @betanyc/nyc-checkbook-mcp
nyc-checkbook-mcp
```

No API key required — Checkbook NYC is a public API.

---

## Claude Desktop configuration

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "nyc-checkbook": {
      "command": "npx",
      "args": ["-y", "@betanyc/nyc-checkbook-mcp"]
    }
  }
}
```

Or if installed globally:

```json
{
  "mcpServers": {
    "nyc-checkbook": {
      "command": "nyc-checkbook-mcp"
    }
  }
}
```

---

## Notes from BetaNYC

This tool can show short notes from BetaNYC.

Urgent notes tell you when a data source is down, when maintenance is planned, or when there is a newer version. We recommend keeping these on. Without them, you may not know an answer is out of date.

News notes are limited. They share BetaNYC events and calls to take part, like NYC Open Data Week.

To turn off news, set BETANYC_NOTICES to "urgent". To turn off everything, set it to "off". The tool only downloads our list of notes. It never sends us your question.

| `BETANYC_NOTICES` | What shows |
|---|---|
| `all` (normal) | Urgent notes on every answer. News and new-version notes once each time your AI app connects, on an early answer, and in `about_betanyc`. If that answer is very large (over 40,000 bytes), an AI app may drop it, so the next answer has the notes again |
| `urgent` | The same, without news |
| `off` | Nothing, and the list is never downloaded |

In Claude Desktop, add it beside `command`:

```json
"env": { "BETANYC_NOTICES": "urgent" }
```

The list is public: [BetaNYC/mcp-notices](https://github.com/BetaNYC/mcp-notices). While in use, the server downloads [the file](https://betanyc.github.io/mcp-notices/notices.json) from GitHub at most once an hour, in the background. As with any download, GitHub sees your internet address. A note comes after the data, never inside it, and if the list cannot be read, the server keeps using the last copy it read, or shows nothing.

---

## BetaNYC's copies of the data

A server can answer spending, contracts, budget, revenue and yearly payroll questions from files instead of the live API. This is **off** unless `CHECKBOOK_LOCAL_DATA_DIR` is set, and the server itself never downloads the files (a script you run [does](#getting-the-files-betanyc-made)). When it is off, the only difference is that `about_data` lists the copies as not available on this server. `search_payroll` always asks the live API; the yearly payroll with names comes only from a file.

Each table is its own file and works without the others. If one is missing or damaged, its questions go to the live API, and the answers say so. NYCHA's budget and revenue, NYCEDC's and NYCHA's spending, and the yearly payroll have no live version in this server, so there you get a plain error.

### Spending

With the file, `search_spending` and `get_agency_spending` answer from it, and one more tool is listed:

| Tool | Description |
|---|---|
| `sum_spending` | Adds up checks: a total and a count for the same filters as `search_spending`, and with `group_by` the totals by `fiscal_year`, `issue_month`, `agency`, `payee_name`, `contract_id`, `spending_category`, `expense_category`, `mwbe_category` or `industry` (`limit` groups, 25 unless you say, at most 500) |

What to know about the answers:

* **Each one gives the day the data was downloaded.** It also names the fiscal years and months the file covers. A few records are dated outside those months, some of them years ahead and probably mistyped, so a list, newest first, can start with them. After 14 days it says the copy is old. `search_spending` and `get_agency_spending` take `live=true` to ask Checkbook NYC's live API instead; `sum_spending` does not, because the API cannot add up checks.
* **The copy is not the official record.** BetaNYC reshaped the download and added agency codes. Each answer says so, and says how many downloads were joined to make the file. `about_data` with the topic `spending-copy` has the details.
* **Sums can include checks dated after the download.** Checkbook NYC lists some checks a few days ahead. The answer says so.
* **Sums leave out sub-vendor records**, because their money is already in the checks to the prime vendor. The answer shows how much was left out. `search_spending` lists them, marked `sub_vendor: "Yes"`.
* **Pages hold at most 1,000 records**, newest first.
* **A list has the main fields; `all_fields=true` gives them all.** The copies keep every field of the download. When exactly one record matches, it has them all without asking. The City's others: `agency_code`, `department`, `expense_category_code`, `industry`, `associated_prime_vendor`, `sub_contract_reference_id`, `capital_project`, `woman_owned_business`, `emerging_business` and `mocs_registered`. NYCEDC's: `department`, `other_government_entities` and `expense_category_code`. NYCHA's: `invoice_number`, `line_number`, `distribution_line_number`, `section_8` and `expense_category_code`. Not with `live=true`.
* **Some codes and dates are not in the copy**, for example agency `826`, or days after the download. A search with one of those goes to the live API, and the answer says so; a sum says what to do instead. If the file is missing or damaged, searches go to the live API too.
* **Amounts are in whole cents.** `amount_min=99.95` works; `amount_min=99.955` is refused, not rounded, with `live=true` too.
* **When the server is busy, is still checking the file, or a question is too big, you get a plain error**, not a wrong or empty answer.

### NYCEDC and NYCHA spending

`search_spending` and `sum_spending` take these inputs too, and answer for the Economic Development Corporation and the Housing Authority from their own files:

| Parameter | What it does |
|---|---|
| `entity` | `city` (normal), `nycedc` or `nycha`. This server cannot ask the live API for the last two |
| `payee_match` | `contains` (normal, and safer) or `exact`: the whole payee name, in any case. For all three. One payee can be under several names; each answer lists the names it counted, or the ones an exact match left out |
| `keyword` | `nycedc` and `nycha` only: words in the expense category (`nycedc`: also the contract's purpose and budget name; `nycha`: also the note on what the purchase was for, the funding source, responsibility center, program or project) |

* **NYCEDC's payments are in the City's spending too.** Never add the two together. The file has fiscal years, and no dates.
* **NYCHA's records are lines of an invoice.** `check_amount` is the whole check, repeated on each line; `amount_spent` is the line's own share, and the one added up. Checks that were voided are left out. NYCHA's fiscal year is the calendar year, and `s8` is its Section 8 rent. Checkbook NYC's file marks almost no check as voided before July 2019, so sums for earlier dates can include some; the answers say so. Most checks of 2010 to 2012 have the status `RECONCILED UNACCOUNTED`, and none later; the file does not say what it means, and they are counted.
* **Names and notes are as Checkbook NYC publishes them.** `payee_name` can be a person, and `purpose` is NYCHA's own note on what the purchase was for. `N/A` and `N/A(Privacy/Security)` are Checkbook NYC's own words, for payees its file does not name. The file's own Section 8 mark is `section_8`: `spending_category` says the same, but for 251 lines in the category Other.

### Contracts

With the files, `search_contracts`, `get_contract`, `search_nycha_contracts` and `search_nycedc_contracts` answer from them, and take a few more inputs:

| Parameter | Tools | What it does |
|---|---|---|
| `vendor_name` | the three searches | Part of the vendor's name, in any case. The live contracts API has nothing like it for City contracts |
| `vendor_match` | the three searches | `contains` (normal, and safer) or `exact`: the whole name, in any case. One vendor can be under several names, such as with and without `INC.`; when a search joins more than one name, the answer lists them (at most 10), and an exact match lists the names it left out |
| `group_by` | the three searches | Counts and adds up instead of listing: by `vendor`, `agency`, `award_method`, `fiscal_year` and more. `page_size` is then how many groups |
| `records` | `search_contracts` | `contracts` (normal), `delivery_orders` or `sub_vendors` |
| `records` | `search_nycha_contracts` | `contracts` (normal), `releases` or `lines` |
| `parent_contract_id` | `search_contracts` | The orders under a master agreement |
| `live` | all four | `true` asks the live API |

What to know about the answers:

* **Each contract is counted once.** The live API counts versions of a contract, so its totals are higher.
* **Repeats are left out.** The download has about 1,900 subcontracts more than once, the same but for the M/WBE category. Each is counted once, with all its categories, and a search for one category finds it. A pending contract can have several versions: it is counted once, and its latest version that matches is added up.
* **Kinds of record are never added together.** `counts` lists contracts, master agreements and the orders under them apart. A master agreement's amount is a ceiling, and what was spent on it is mostly the same money as on the orders under it, though the two can differ. Other kinds that match are named in `also_match_but_not_counted`: 5.6 million delivery orders, sub-vendor records, revenue contracts.
* **The file has no year.** `fiscal_year` is BetaNYC's own reading, and each answer says so: for the City, contracts registered from July 1 to June 30; for NYCHA, the calendar year of the approval (or of the start, where there is no approval date); for NYCEDC, contracts that start in the City's fiscal year. `live=true` gives Checkbook NYC's own list. For NYCHA that list can differ: it has the agreements in effect at any time in the year, not only what was approved or began in it.
* **Days from start to registration** are given for each City contract that has both dates, with the middle value (the median) for the ones that match.
* **NYCEDC contracts are nearly all orders under a master agreement**; the few master agreements are counted apart. **Their amounts are not added up**, because each line of a contract carries amounts for about the whole contract.
* **Codes or names.** Award methods, contract types, industries, agencies and M/WBE categories can be a code or the name the records show. NYCHA's can only be names. A code of three characters or more always has a digit here: `RFP` is taken for a name. Vendor codes are not in the files, so a search with one goes to the live API.
* **A contract the copy does not have** is looked up in the live API.
* **NYCHA's vendors, titles, notes, items and offices are as Checkbook NYC publishes them**, also where they name a person. On an agreement `purpose` is a title, on a purchase order a note.
* **Some NYCHA orders' lines do not add up to the order.** With `records="lines"`, the sums leave out the lines of those orders, and `lines_left_out_of_current_amount` and `lines_left_out_of_invoiced_amount` say how many. Each line listed says `current_amount_adds_up` and `invoiced_amount_adds_up`.
* **A name match is not proof** that two records are the same company or group.

### Budget and revenue

With the files, `search_budget` and `search_revenue` answer from them, with totals for the records that match, and take a few more inputs:

| Parameter | What it does |
|---|---|
| `entity` | `city` (normal) or `nycha`, the Housing Authority. This server asks the live API only for the City's |
| `keyword` | Words in the names: department, budget name, expense category, or revenue category, class or source |
| `group_by` | Totals by year, agency, department, category and more, instead of records. `page_size` is then how many groups |
| `live` | `true` asks the live API |

What to know about the answers:

* **City revenue: only `recognized` is added up.** Each record is one amount. Its adopted and modified budgets are the whole revenue line's, repeated on each record or left blank. Adding those up would count the same budget thousands of times.
* **Two years for revenue.** `budget_fiscal_year` is the year the money was budgeted for, `fiscal_year` the year it was recorded. They give different totals. The files start with budget year 2011, so a total by the year recorded leaves out amounts for older budget years, which changes 2011 by billions. Use `budget_fiscal_year` for whole years.
* **City budget totals include money that moves between agencies**, so they are higher than the City's own budget total.
* **NYCHA's expense budget amounts, adopted and modified, are all 0 from 2024 on** in Checkbook NYC's own file. What NYCHA spent is there. Its revenue has only the budget year. NYCHA's fiscal year is the calendar year.
* **Names, not codes.** Agencies can be a code or a name. Departments and revenue categories, classes and sources are names in the files; a search with a code goes to the live API. A name is never sent there as a code.

### Budget lines beside spending

`search_budget(group_by="budget_line")` lists the lines of the City's budget, largest first, each with what was spent from it. It is an option and not a tool of its own, because the filters are the same as for any budget search.

* **How BetaNYC joins the two files.** They have no key in common. A budget line is one fiscal year, agency, department and budget code. Checks belong to it when all four are the same. The spending file writes the code with its name behind it, so the first four characters are the code. An agency is the same by its code, or by any name the budget file has for that code.
* **Payroll and capital are always left out** of `spent`, and so are sub-vendor records. `payroll_and_capital_checks_left_out` says how much that is for the line.
* **`cash_expense` is from the budget file, `spent` from the checks.** They can differ, and `cash_expense` has payroll in it. The answer names both files and their dates.
* **`spent` can be more than the budget.** A check counts in the fiscal year it was written. A bill from the year before that was paid after July 1 is in this year's `spent`. In fiscal years 2023 to 2025, more than a third of the matched lines had more in checks than in `cash_expense`. That alone does not mean that a line went over its budget.
* **`spending_matched` says `no` and why** when a line has no such checks. That is not proof that nothing was spent.

How much of the spending matches a budget line, outside payroll and capital, measured on the files of December 28, 2026. A group is one agency, department and budget code. Spending of 2010 has no match: the budget file starts in 2011.

| Fiscal year | Groups matched | Dollars matched | Share | Dollars without a budget code |
|---|---|---|---|---|
| 2011 | 2,506 of 2,610 | $39.10B of $41.63B | 93.9% | $2.31B |
| 2012 | 2,608 of 2,771 | $40.16B of $43.26B | 92.8% | $1.25B |
| 2013 | 2,627 of 2,785 | $40.81B of $44.23B | 92.3% | $3.05B |
| 2014 | 2,649 of 3,001 | $42.67B of $47.16B | 90.5% | $4.05B |
| 2015 | 2,757 of 2,879 | $46.82B of $51.36B | 91.2% | $4.20B |
| 2016 | 2,881 of 3,007 | $49.36B of $53.60B | 92.1% | $3.89B |
| 2017 | 2,918 of 3,042 | $51.34B of $54.80B | 93.7% | $3.11B |
| 2018 | 3,017 of 3,171 | $53.79B of $58.41B | 92.1% | $4.23B |
| 2019 | 3,061 of 3,195 | $55.24B of $59.52B | 92.8% | $3.87B |
| 2020 | 3,146 of 3,280 | $54.80B of $59.06B | 92.8% | $3.73B |
| 2021 | 3,129 of 3,303 | $60.92B of $64.85B | 93.9% | $3.26B |
| 2022 | 3,174 of 3,292 | $66.20B of $71.47B | 92.6% | $4.52B |
| 2023 | 3,190 of 3,315 | $65.73B of $70.28B | 93.5% | $3.68B |
| 2024 | 3,174 of 3,321 | $68.55B of $72.58B | 94.4% | $3.19B |
| 2025 | 3,314 of 3,442 | $76.88B of $80.59B | 95.4% | $3.57B |
| 2026 | 3,287 of 3,414 | $74.04B of $79.48B | 93.2% | $5.36B |
| 2027 | 2,902 of 3,044 | $34.69B of $36.84B | 94.2% | $2.06B |

Most dollars that do not match are on checks without a budget code. The others are mostly codes the budget file has under no line of that agency and department, such as the Mayoralty's `0501` and legal defense in 2020 to 2024.

### Follow the money

`follow_the_money` starts from one organization and gives its City Council awards, its City contracts and what the City paid it, by fiscal year.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `organization` | string | yes | — | The organization's name, or its EIN |
| `ein` | string | no | — | With a name: its EIN, to choose between organizations of one name |
| `fiscal_year` | string | no | all | One fiscal year |
| `limit` | number | no | `20` | How many awards and how many contracts to list (max 200) |

* **Payments are everything the City paid that payee.** They are not proof that an award was paid. No award is tied to a contract or a check.
* **Names link the files.** Checkbook NYC has no EINs. BetaNYC keeps a list of which payee each award recipient is, in [New-York-City-Budget](https://github.com/BetaNYC/New-York-City-Budget). The answer says how each name was matched. A payee that only has the same name is listed and not counted.
* **It does not guess.** When more than one organization fits, it lists them.
* **A name gets only its own money.** One EIN can have several names in the Council's file: a group that changed its name, a fiscal sponsor and the groups it is paid for, the City's own schools and agencies, or a wrong EIN. Asked by name, the answer has the awards and payees of that name and its plain spelling variants. It says how many other names have the EIN and what they were awarded, and does not count them.
* **Asked by EIN, it has every name together**, and each one apart: up to 25, the most awards in the year asked for first. The rest are added up in one line. The City's own EIN, 13-6400434, is on hundreds of schools and agencies, so there you pick a name.
* **One payee name can fit two EINs.** Then the answer says so: the payments can be the other organization's.
* **Awards, contracts and payments are never added together**, and awards are added up apart by status, such as cleared and pending.
* **Sub-vendor records are left out of payments.**
* **A year that a file lacks is "not known", never $0.** The awards file has no 2010.
* **The awards and the name list** come with this program, in `data/council/`: `council_awards.csv.gz` (fiscal years 2009 and 2011 to 2027) and `payee_names.csv`. `about.json` has the day they were copied and the commit. A recipient without a payee in the list gets its awards and no payments, and the answer says so.

### Yearly payroll

`search_annual_payroll` answers from the City's own yearly file, [Citywide Payroll Data (Fiscal Year)](https://data.cityofnewyork.us/d/k397-673e), which the Office of Payroll Administration publishes on NYC Open Data. It is not Checkbook NYC's payroll.

* **Names are as the City publishes them.** Nothing is hidden. The City itself withholds some, mostly of police and district attorney staff: they are `XXX` or blank.
* **A record is not a person.** It is one employee at one agency in one fiscal year. Someone with two jobs has two records that year. The same name can be several people.
* **Regular, overtime and other pay are kept apart.** `total_paid` is the three together, added up by BetaNYC. `base_salary` is a rate, for a year, a day or an hour, and is never added up.
* **BetaNYC added one agency name.** The City's file has no agency names in 2026, and no payroll numbers in 2015 to 2017 and part of 2014. `agency` and `agency_number` fill in the one from the other, with the agency's newest name in every year. `agency_name` and `payroll_number` stay as the City wrote them.
* **The Department of Education has several payrolls**, such as pedagogical, per session and administration. Asking for the department counts them all and lists them.
* **Do not compare overtime hours before and after fiscal year 2023.** The City counts them another way since then. Overtime dollars can be compared.
* **Nearly all records of 2014 have no borough.**

### Settings

| Variable | Normal | What it does |
|---|---|---|
| `CHECKBOOK_LOCAL_DATA_DIR` | not set | The folder with the data. The server only reads it |
| `CHECKBOOK_LOCAL_MEMORY` | `128MB` | The query engine's memory limit. The whole process needs more: in a test with 40 questions at once it peaked about 120 to 155 MB above a server without the copy for sums and normal pages, and about 320 MB above for 1,000-record pages. All the files share this one limit: with every table, 30 mixed questions at once peaked no higher |
| `CHECKBOOK_LOCAL_THREADS` | `1` | Threads for one question |

The query engine, [DuckDB](https://duckdb.org/), is not installed with this package. Install both together, in a folder of your own:

```bash
npm install @betanyc/nyc-checkbook-mcp @duckdb/node-api@2.0.1-r.2
```

With `npm install -g`, name both the same way. If you unpacked the package yourself, into a folder named `package`, run these two in the folder **above** it:

```bash
(cd package && npm install --omit=dev --ignore-scripts)
npm install @duckdb/node-api@2.0.1-r.2
```

Do not install the engine inside the package's own folder with `--omit=dev`: npm leaves it out and does not say so.

If the server cannot use the copy, it says why in its log (stderr): the engine is missing, there is no file, or the file does not match its checksum. It checks when it starts, and again when questions come in, and writes each reason once. People who ask see only that the copy is not available.

Two questions run at a time; up to 40 wait, at most 20 seconds each. A big question can use up to 256 MB in the system's temporary folder while it runs.

### Getting the files BetaNYC made

BetaNYC publishes its files as [releases](https://github.com/BetaNYC/nyc-checkbook-mcp/releases) of this repository named `data-` and a date, about 1.3 GB in all. From a clone of the version you run, with Node 18.15 or newer:

```bash
npm install && npm run build
node scripts/local-data/pull.mjs DATA_DIR
```

It finds the newest data release, downloads only the files `DATA_DIR` lacks, and checks each one's size and SHA-256. Only when all are there does it point each `current.json` at its new file. A running server takes them without a restart. If a download fails, or the release is for another version of the program, every table keeps the file it has. The disk needs twice the size of the download free.

The last line it prints is the result, for a nightly job to read: `checkbook copies: OK (…)`, `checkbook copies: none newer (…)` or `checkbook copies: FAIL (why; …)`. Only `FAIL` exits with code 1.

* **Every run checks the files in use**, also when there is nothing newer: each table's `current.json` and its file are there, and the SHA-256 matches. One that is missing or damaged is fetched again. If that fails, the result is `FAIL` and names the table.
* **It never deletes a data file.** The result gives the number and size of the older ones. Delete them by hand, when no question can still be running on them.
* **To go back**, put the earlier `current.json` back in the table's folder. It is in the `manifest.json` of the earlier data release, under `tables`, the table's name, `current`: save that part as `current.json`. Its data file must still be in the folder. The next run leaves it so while that file is good, until a newer release comes. `DATA_DIR/release.json` is how it knows; without that file it installs the newest release again.
* **`--from DIR`** takes the files from a folder instead: one the build scripts below made. It installs what is there, also when it is older.

`scripts/local-data/publish.mjs BUILT_DIR` is how BetaNYC makes a release. It checks every file and shows what it would upload; only `--publish` sends anything.

### Building and replacing the files

From a clone of this repository, after `npm install`:

```bash
node scripts/local-data/build-spending.mjs --input spending.parquet --out DATA_DIR --data-date 2026-12-26 --downloads 1
```

The input is Checkbook NYC's own [spending download](https://www.checkbooknyc.com/data-feeds), as CSV or Parquet. `--downloads` is how many downloads were joined to make it: 1 for a plain download. The script first checks every amount, date, year and category as Checkbook NYC wrote it, and stops at one it cannot read exactly. Then it checks the copy's records and dollars against the input, writes `DATA_DIR/spending/spending-<date>-<hash>.parquet`, and only then points `DATA_DIR/spending/current.json` at it. A running server notices within about five minutes of use, checks the new file in full, and switches without a restart. If the check fails it keeps the file it has. Point `CHECKBOOK_LOCAL_DATA_DIR` at the folder itself: if it is a link, moving the link has no effect until a restart. Never edit a data file in place: the server refuses a file that changed after it was checked. Leave the older file in place for a while, for questions still running.

The other files come from the same page, with every column. Unzip the download first:

```bash
node scripts/local-data/build-table.mjs --table contracts --input 'download/*.csv' --out DATA_DIR --data-date 2026-12-26 --expect-rows 5943769
```

`--table` is `contracts` (registered City contracts), `contracts-pending`, `contracts-nycedc`, `contracts-nycha`, `budget`, `budget-nycha`, `revenue`, `revenue-nycha`, `spending-nycedc` or `spending-nycha`. Budget, revenue and NYCHA spending come as one download per year: repeat `--input` or use a glob, and give their number as `--downloads`. If they were made on more than one day, `--data-date` is the first and `--data-date-to` the last; answers give both. `--expect-rows` is the count the site gave for the download. The script stops at a value, a category or a column it does not know, and checks the rows and every amount column, by kind of record, against the download. The same download always makes the same file, with the same hash in its name. When you update from a version that left out names, notes or fields, build the four NYCHA files and all three spending files again: the server refuses the older ones. City searches then go to the live API, and NYCEDC and NYCHA spending cannot be answered.

The spending script stops at an agency name it does not know. Add the name to `scripts/local-data/agency-codes.json`: under its code if you can confirm it, otherwise under `unresolved`. The budget and revenue tables stop the same way: add the spelling to `agency-codes.json`, or to `NO_CODE` in `scripts/local-data/tables.mjs` if it has no code.

The yearly payroll is one file from [NYC Open Data](https://data.cityofnewyork.us/d/k397-673e), as CSV, in one piece or more:

```bash
node scripts/local-data/build-table.mjs --table payroll-annual --input 'download/*.csv' --out DATA_DIR --data-date 2026-12-26 --expect-rows 7337410
```

It checks the records and every amount column in each fiscal year.

### Refreshing the files every week

An answer says its copy is old after 14 days. `scripts/local-data/refresh.mjs` makes a new set of files from new downloads and the saved older ones. It sends nothing: `scripts/local-data/feeds.mjs` asks for the files on the [data feeds page](https://www.checkbooknyc.com/data-feeds), or a person does.

```bash
node scripts/local-data/feeds.mjs SAVED WORK                                       # ask for what is due, pick up what is ready, and file it
node scripts/local-data/refresh.mjs ask SAVED                                      # what to ask for now
node scripts/local-data/refresh.mjs add SAVED spending-2027 file.zip --rows 1418174  # file one download
node scripts/local-data/refresh.mjs build SAVED BUILDS                             # build, and compare with the last build
node scripts/local-data/refresh.mjs check SAVED BUILDS                             # for a daily job: is a week missed?
```

1. **Ask.** `feeds.mjs` does this step and the next. It fills in the public form, one request at a time with five seconds between them, and says who it is. Checkbook NYC makes the bigger files in the background, so run it again, every hour or so, until it says `OK` or `none due`. It asks for a file once a day at most, and it sends nothing more if the form, the columns or the site's own summary of the request are not what it knows. After a 403, a 429, a redirect or a bot check it stops, and stays stopped until a person has looked and moved `WORK/stopped.json` away. Only one copy of it may run on a network.

   Every week that is 17 files: this year and last year of spending, budget and revenue, and the contracts whole. Older years are listed again after three months, because the City can change old records. By hand: ask for one file at a time, at most one request a second, and on a 403, a 429 or a page that checks for bots, stop.
2. **Add** each download with `--rows`, the count the site gave. A file with a lost or new column, another year or another count is refused, and so is the same file twice. `SAVED` keeps every download, or with `--in-place` notes where it is. If the site has nothing yet for a year that just began, use `--rows 0` and no file. To replace a download of the same day, move its folder out of `SAVED` first.
3. **Build.** It makes `BUILDS/<today>`, with the newest download of each year. Tables with no newer download are copied from the last build. `report.md` in it shows every year or kind whose records or money changed.
4. **Publish** that folder with `publish.mjs`.

`scripts/local-data/age.mjs` is the alarm. Every day GitHub runs it ([data-age.yml](.github/workflows/data-age.yml)), away from the computer that does the refresh. It fails when any weekly table in the newest release was downloaded more than nine days ago, or when a file is missing or changed. It looks at each table's own day, not the day of the release. A table made from several downloads has the day of its newest one, so this alarm does not see that one year of it was missed; `refresh.mjs check` does.

The yearly payroll has no week. Once a year, when the City has published a new one, a person files it: `refresh.mjs add SAVED payroll-annual FILE... --rows N`. The next build takes it, and every later build copies it on. `publish.mjs` keeps the last release's when the folder has none. `ask` and `check` never mention it, and `feeds.mjs` never asks for it.

These stop a build, and the last one stays as it is: a closed year whose records or money moved by more than 1%; this year or last year with over 1% fewer records; a year that is gone; a kind of contract with over 1% fewer records or less money (not the pending ones: they come and go every day). That build is kept as `BUILDS/<today>-stopped-<time>`, with its report. If a person finds the change right, `--accept budget:2024` lets it through.

An agency or category the scripts do not know, a download that was changed since it was filed, or a table that is missing from the last build stops it too, before there is anything to compare. Then the last line says why, and no build is kept.

The last line of each command is the result: `checkbook refresh: OK (…)`, `none newer (…)`, `LATE (…)` or `FAIL (…)`. `LATE` and `FAIL` exit with code 1. The downloads and the files are never committed to git.

---

## API notes and limits

### Limits

The NYC Comptroller's office set these limits for the Checkbook NYC API. Both were confirmed directly with their team on 2026-07-28 and in writing on 2026-07-31. This server follows them by default.

| Limit | Value | How this server handles it |
|---|---|---|
| Request rate | **1 request per second**, per IP address, for POST requests to `/api` | Enforced internally. One request at a time, process-wide, retries included. Each starts at least 1.1 seconds after the previous one finished (its reply arrived, or it failed or timed out), timed on the monotonic clock. For a 2xx or 3xx reply, "arrived" means the whole reply, because the server reads it for the bot-check page first. Two copies of this server on one network share the limit, and this server cannot see the other (#28). |
| Records per call | **20,000** | Accepted as the ceiling for `page_size`. The default stays at 50, because the practical limit for an MCP response is your context window rather than the API. |

**Exceeding the rate limit has consequences beyond a throttle.** The API sits behind an Imperva edge that will place a client into a blocked state that persists well past the burst that caused it, and presents as an HTTP 403 on every subsequent request, including from an ordinary browser on the same network. If you fork this server or write your own client, pace your requests.

A whole tool call waits at most 50 seconds for Checkbook NYC, retries and time waiting for its turn included. Each request times out after 60 seconds or when those 50 seconds run out, whichever comes first. Many AI apps give up on a tool call after about a minute, and then show only a transport error; ending first lets the server say plainly that Checkbook NYC did not answer in time and that this is not "no records" (test bench, 2026-12-23: payroll calls ran about two minutes and the app gave up first). Checkbook NYC's own database cancels a slow query after about 30 seconds and says so, which the server reports too.

| Reply | Retried? |
|---|---|
| 2xx | No: it is the answer. |
| 3xx redirect | No: never followed, returned as an error. `smart_search` also says to stop calling Checkbook NYC and to report it. |
| **403 or 429** | **Never**, not even once, not even with `Retry-After`. The server stops sending anything to Checkbook NYC until it is restarted (see below). |
| **The bot-check page** (a 2xx or 3xx the server recognizes as it) | **Never.** The same as a 403 or 429: the server stops until it is restarted (see below). |
| Other 4xx | No: it is an answer. |
| 5xx | Yes, up to 2 retries, waiting as long as `Retry-After` asks or a growing backoff. |
| Network error | Yes, up to 2 retries, with a growing backoff, within the 50 seconds. |
| Timeout | No: a request that timed out has used the call's 50 seconds. |

Every attempt, first or retry, waits its turn in the same pacer, so a retry is never sent within 1.1 seconds of the end of the request before it. No attempt, the first included, starts more than 50 seconds after the call began, time spent waiting in the pacer's queue included. A call that waited that long for its turn is not sent, and says so.

**After a 403 or 429, or the bot-check page, the server stops until someone restarts it.** Checkbook NYC answers 403 or 429 when it has blocked or rate-limited your network. Sometimes it answers with its bot-check page instead, with a status of 200 or a redirect. That is the same block in another form, so it stops the server the same way. The server counts a reply as the bot-check page only when it already recognized it as one: a page with the Incapsula markers (on either path), or, from `/api`, a web page where the API's XML was expected. A plain redirect without those markers is an error, but does not stop the server. The bot-check rule was decided on 2026-11-18 and waits for the owner to confirm it (`BOT_CHECK_LOCKS` in `src/checkbook.ts`). From that moment the server process sends nothing more to Checkbook NYC: not the call that got the reply, not the calls already waiting their turn, and not any later call, from any tool. There is no timer and it never unlocks by itself. Each of those calls answers with an error that says when the block happened, that asking again will not help and could make the block last longer, and to report it to whoever runs the server, with the incident ID if Checkbook gave one. `about_data`, `about_betanyc` and `whats_changed` keep working, because they never ask Checkbook NYC. To start again, a person checks first (has the block cleared? did something send too many requests?), then restarts the server. Decided in #51.

This server also declines to follow HTTP redirects. A redirect chain is followed inside a single `fetch()` call, where rate pacing cannot reach it, so one logical API call can arrive at the origin as dozens of requests.

### Other notes

- **Endpoint:** `POST https://www.checkbooknyc.com/api`
- **Format:** XML (handled internally — tools accept and return JSON)
- **Authentication:** none. Requests identify themselves only by User-Agent: `betanyc-checkbook-mcp/<version> (github.com/BetaNYC/nyc-checkbook-mcp)`, never a browser's.
- **Coverage:** Citywide agencies + NYCEDC and NYCHA as other government entities (OGE)
- **Fiscal year:** NYC fiscal year runs July 1 – June 30 (FY2025 = July 2024 – June 2025)
- **Known gap: one list of records per reply.** The server reads only the first list of records under `result_records`. Every reply seen so far has one. Whether a real reply can have more cannot be checked without live calls; if one did, the records in the other lists would be left out.
- **`smart_search` is disabled by default:** the `/smart_search` web path is not a supported API endpoint (WAF-fronted, JS-rendered), so the server does not call it unless `CHECKBOOK_ENABLE_SMART_SEARCH=1` is set. Use the structured XML-API tools; see the note under *Tools reference*.

---

## Getting help and the upstream project

**Questions about this MCP server** belong in our [issue tracker](https://github.com/BetaNYC/nyc-checkbook-mcp/issues).

**Questions about Checkbook NYC itself**, the data, the API, or the platform, belong upstream with the Comptroller's office. Checkbook NYC is open source, and the office runs a public technical discussion forum:

| | |
|---|---|
| Source code | [github.com/NYCComptroller/Checkbook](https://github.com/NYCComptroller/Checkbook) |
| Discussion forum | [groups.google.com/group/checkbooknyc](https://groups.google.com/group/checkbooknyc) |
| Forum by email | `checkbooknyc` at `googlegroups.com` |
| API documentation | [checkbooknyc.com/data-feeds/api](https://www.checkbooknyc.com/data-feeds/api) |

You can post to the forum by web or by email, and you do not need to be subscribed to post.

Please take questions about data accuracy, field definitions, coverage gaps, and API behavior to the forum rather than to our tracker. They are better answered by the people who maintain the platform, and asking in the open helps everyone else building against the same API.

---

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to report an issue, propose a change, and what we ask of code contributions.

One request specific to this project: **do not add code that queries undocumented endpoints or that would exceed the published rate limit.** This server talks to a public service run by a city agency on a fixed budget, and our access depends on being a well-behaved client.

---

## Development

```bash
git clone https://github.com/BetaNYC/nyc-checkbook-mcp.git
cd nyc-checkbook-mcp
npm install
npm run build
```

| Command | What it does |
|---|---|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run dev` | Compile in watch mode |
| `npm test` | Build, then run the test suite |
| `npm run check:columns` | Build, then check every default response-column list, per call shape, against `probe-results.txt` (no network; see [scripts/README.md](scripts/README.md)) |
| `npm run check:shapes` | Build, then ask the live API once for each kind of contract search (9 live requests; only before a release, see [Releases](#releases)) |
| `npm run eval` | Build, then ask the evaluation set's questions offline and write `eval/runs/YYYY-MM-DD.json` (see below) |
| `npm start` | Run the built server |

### Testing

Tests use the Node built-in test runner and live in `test/`. They run against recorded fixtures in `test/fixtures/` rather than the live API, so the suite needs no network access and cannot trip the rate limit. `npm test` loads `test/helpers/no-network.mjs` into every test file: the real `fetch` throws, so a test must install a fake one, and a test that reaches the real one fails even if the code under test swallows the error. Run the suite with `npm test`, not bare `node --test`, so the guard is on.

Three areas carry tests worth knowing about before you change them:

- **`test/pace.test.mjs`** and **`test/upstream-lock.test.mjs`** guard the rate limiter and the lock after a 403 or 429, including several tool calls in flight at once. They run on a virtual clock with no timing slack. If you change how requests are dispatched, these are the tests that catch a regression into bursting.
- **`test/strict-schema.test.mjs`** asserts that unknown tool parameters are rejected rather than silently dropped.
- **`test/check-default-columns.test.mjs`** tests the default-column checker against a recorded probe snapshot. It proves the checker works, not that the columns are valid today. Only a fresh probe run can show that (see Releases).

Live tests, if any are ever added, go in `test/live/`. `npm test` and CI run `test/*.test.mjs` only, so they never run by default.

### Evaluation set

`eval/questions.json` holds 14 questions people ask of Checkbook data (Parks' budget lines, a vendor's contracts by name, NYPD's spending, subcontractors on DOT contracts, …), each with a known right answer, written before scoring. Each runs offline against a recorded reply: the answer is what the server must send and say, for example that a vendor-name search is refused with guidance and sends no request, or that a database timeout is not "no records". `npm run eval` scores them and saves the result in `eval/runs/`; `test/eval.test.mjs` runs the same questions in `npm test`. A failing question is a bug or a wrong expectation, never a skip: `eval/runs/2026-11-18-first-run.txt` records the one expectation corrected after the first run.

### Server instructions

Text several tools share (agency code examples, the fiscal year, vendor names, contract field names) is in the server instructions once (`CHECKBOOK_GUIDE` in `src/betanyc.ts`), not in each tool description. `test/instructions.test.mjs` fails if it is repeated in a tool, and `test/tool-size.test.mjs` caps the size of the tool list plus the instructions. `test/stdout.test.mjs` checks that the server writes nothing but protocol to stdout.

### Source layout

- `src/index.ts` starts the server and registers tools
- `src/checkbook.ts` holds the API client, request pacing, XML construction, and response parsing
- `src/tools.ts` defines the tools and answers every call; `src/schemas.ts` has the inputs they share, `src/requests.ts` the criteria and columns sent to the API, `src/answers.ts` the source, link and date on every answer and the words of errors, and `src/copy-answers.ts` the answers from the local copies
- `src/local-store.ts` opens BetaNYC's local copy of a table, by name, and runs questions on it within fixed limits; `src/local-spending.ts` is the spending table, `src/local-contracts.ts` the contracts tables, `src/local-budget.ts` budget and revenue, `src/local-other-spending.ts` NYCEDC and NYCHA spending, and `src/local-tables.ts` what tables other than spending share
- `src/betanyc.ts` adds `whats_changed`, `about_betanyc` and `about_data`, the three tools BetaNYC adds to each of its MCP servers, from `src/betanyc-tools.ts`. That file, `scripts/whats_changed.py`, `scripts/tests/catalog_validate.py` and `scripts/mcp_shared/` are copies of shared files in BetaNYC's workspace: never edit them here
- `DATA-SOURCES.json` says where each kind of data comes from; `about_data` answers from it. `data.json` is generated from it with `python3 scripts/whats_changed.py about-data catalog DATA-SOURCES.json`: never edit it by hand

---

## About BetaNYC

This project is built and maintained by [BetaNYC](https://beta.nyc), New York's
civic technology and open-data community. We work to improve lives in New York
through civic design, technology, data, and public-interest technology.

**Come do civic tech with us.** We run public events, meetups, and hands-on
data classes — including [NYC School of Data](https://www.schoolofdata.nyc/)
and [CityCamp NYC](https://citycamp.nyc), and we host frequent civic-tech gatherings. See what's coming up on our
[events calendar](https://www.beta.nyc/events/).

**Sustain this work.** These MCP servers are free and open source. To help keep this work going and find BetaNYC's
tools, please consider [donating and becoming a Beta
Builder](https://beta.nyc/donate).

## Building on this? Tell us!

If you build something with this project, we'd love to hear about it. We can help other New Yorkers find it. BetaNYC publishes a weekly newsletter,
*This Week in NYC's Civic Technology and Open Data*.

- **[Subscribe to the newsletter](https://beta.nyc/newsletter)** to keep up with
  NYC civic tech, open data, and public-interest technology.
- **Built something, or found a story worth sharing?** [Submit a link for the
  newsletter](https://www.beta.nyc/newsletter-inbox/) and we'll consider it for
  an upcoming issue.

## Related BetaNYC MCP servers

BetaNYC maintains a suite of open-source MCP servers for NYC and NYS civic data.
See the full directory, with install details for each, at
**[beta.nyc/ai-tools](https://beta.nyc/ai-tools)**.

This server pairs directly with:

- **[nyc-budget-mcp](https://github.com/BetaNYC/New-York-City-Budget)**: trace agency spending and contracts back to the Council discretionary awards (Schedule C) that funded them.
- **[nyc-record-mcp](https://github.com/BetaNYC/nyc-record-mcp)**: connect a registered contract to the procurement solicitation and award notice that preceded it.

---

## Releases

**Before tagging, check the default response columns against the live API.** A single rejected response column fails the whole request, so it can disable a tool outright, and default columns have been wrong four times (#16, v1.6.1, #40, #42). With no MCP client running:

```bash
bash scripts/probe-api-spec.sh   # 43 paced requests, ~65s; run it once, alone
npm run check:columns            # must exit 0
```

**Then ask once for each kind of contract search, and check that each returns at least one record:**

```bash
npm run check:shapes             # 9 paced live requests, under a minute; run it once, alone; must exit 0
```

The searches are the `SHAPES` list in `scripts/check-contract-shapes.mjs`. It sends one request for each and tries none again. It stops at the first reply that is not HTTP 200, or is the bot-check page: then wait it out, and do not run it again to check. The checker cannot catch this: a column the API *accepts* can still make it return no rows (`contract_class` on revenue contracts, #42). The server now reports that case as an error ("matched N records but returned none"), not as an empty page, so an `isError` here is the signal to bisect the column list. If even `contract_id` alone returns no rows, the defect is upstream, not in a column: registered revenue with `fiscal_year` is one such case (live, 2026-10-16; 399 matched, no rows for any column set).

If the probe aborts with a 403, that is a rate-limit block: stop, and do not re-run it to check. If the checker reports `UNVERIFIED`, follow [scripts/README.md](scripts/README.md#checking-the-default-response-columns-pre-release). `probe-results.txt` is git-ignored.

Publishing is automated. Pushing a tag of the form `v<version>` (matching `package.json`) runs `.github/workflows/release.yml`, which tests, publishes to npm with provenance, and creates a GitHub Release with generated notes. Requires the `NPM_TOKEN` repository secret. Changes are tracked in [CHANGELOG.md](CHANGELOG.md) for developers and in [WHATS-CHANGED.md](WHATS-CHANGED.md) for everyone else.

**Release day.** A version bump merges with its `WHATS-CHANGED.md` entry headed `## Unreleased: Title` and its `CHANGELOG.md` heading undated (`## [X.Y.Z] - Unreleased`), the entry's MCP version linking to `CHANGELOG.md` with no anchor. On the day the tag goes on, make one commit that:

1. changes `## Unreleased: Title` to `## YYYY-MM-DD: Title` (same title, today's date in New York; `check` rejects a future date);
2. gives the `CHANGELOG.md` heading the same date (`## [X.Y.Z] - YYYY-MM-DD`);
3. adds the dated anchor to the MCP version link, computed with the script, never by hand: `python3 -c "import sys; sys.path.insert(0,'scripts'); import whats_changed as w; print(w.github_slug('[X.Y.Z] - YYYY-MM-DD'))"`;
4. runs `python3 scripts/whats_changed.py check WHATS-CHANGED.md --release`.

That commit may also reword the entry's body, since an entry counts as published only once it has a date, so no `Whats-changed-edit:` trailer is needed. Its title may never change, while Unreleased or when dated: CI checks it. Then tag that commit `vX.Y.Z` and push the tag. The Release workflow runs the same `check --release` before `npm publish` and stops while an Unreleased entry is left. A release that changes nothing a reader would notice (metadata only) gets no entry; its commit carries a `No-whats-changed: <reason>` trailer instead.

---

## Acknowledgments

Thank you to the [NYC Office of the Comptroller](https://comptroller.nyc.gov/) for building and maintaining Checkbook NYC as a public resource, and for open-sourcing the platform at [github.com/NYCComptroller/Checkbook](https://github.com/NYCComptroller/Checkbook). Financial transparency infrastructure like this makes civic research and accountability work possible.

---

## Support our work

Freedom isn't free. [Support BetaNYC](https://beta.nyc/donate/).

## License

MIT © [BetaNYC](https://beta.nyc)
