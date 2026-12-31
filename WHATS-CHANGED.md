# What's changed

This page lists the changes to nyc-checkbook-mcp that a reader would notice: new tools, changes to what the tools return, and corrections when the server gave a wrong answer. Newest first. Dates are New York dates, the day a version reached npm. CHANGELOG.md sometimes gives a different date, the day the change merged or the date in UTC.

- **History begins:** 2026-05-21, the first release. Corrections made before this date may be missing.
- **Data refresh:** None to list. Every answer asks the Checkbook NYC API, run by the NYC Comptroller's office, at the time of the question.
- **Spending copy:** This is the one exception. A server that has been set up with BetaNYC's copy of the spending data answers spending questions from the copy, and each answer gives the day of the download.
- **Other copies:** The same goes for contracts, budget and revenue, on a server that has been set up with BetaNYC's copies of them.

To report a bug in this server or ask for a new feature, [open an issue on GitHub](https://github.com/BetaNYC/nyc-checkbook-mcp/issues).

## 2026-12-31: Clearer messages when a search cannot be answered

- **Tags:** MCP
- **What changed:** When a search has a wrong value, the message is shorter and says in plain words what is wrong. Some messages gave advice that did not fit. For example, a spending search with one date before 1990 said to swap two dates. NYCHA's spending totals no longer repeat a note about voided checks before July 2019 when you ask only about later dates. A search of NYCHA's contracts by year now says what the year means. Checkbook NYC counts agreements in effect in that year and purchase orders approved in it. So "no records" for one year does not mean the vendor never had a contract. No numbers changed.
- **Who it affects:** The shorter messages and the note on NYCHA's years are for everyone. The rest is for people who use a server that has been set up with BetaNYC's copies.
- **MCP version:** [nyc-checkbook-mcp 1.11.1](CHANGELOG.md#1111---2026-12-31)
- **More detail:** [The issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/87)

## 2026-12-29: Look up what City employees were paid each year, with names

- **Tags:** MCP
- **What changed:** Three new things. First, a new tool, `search_annual_payroll`, answers questions about City pay by year, 2014 to 2026. Search by an employee's name, agency, job title, borough or pay. It also adds up regular, overtime and other pay by agency, title, year or borough. The data is the City's own yearly payroll file from NYC Open Data, with names as the City publishes them. Every record and field is kept. BetaNYC added one agency name for all years, because the City's file has no agency names in 2026. One record is one employee at one agency in one year, so records are not a count of people. The payroll search from before, `search_payroll`, is the same: it asks Checkbook NYC for single payments, without names. Second, the budget search can put what was spent beside each line of the City's budget: ask with `group_by="budget_line"`. BetaNYC joins the budget and the checks by fiscal year, agency, department and budget code. In each year from 2011 to 2027, that matches 90% to 95% of the dollars outside payroll and capital. Payroll and capital checks are always left out, and each line says how much that is. A line without a match says so. Third, a new tool, `follow_the_money`, starts from one organization, by name or EIN. It gives its City Council awards, its City contracts and what the City paid it, by fiscal year. Payments are everything the City paid that organization. They are not proof that an award was paid. If more than one organization fits, the tool lists them and does not guess. Also changed: two answers were so long that an AI app could cut them off or show nothing. Ask where the data comes from, and you now get a short list of every source; name one to get everything about it. Ask what changed, and you get the newest changes, with a count of the older ones and how to see them. A note from BetaNYC that was on a very long answer is shown again on the next one. The notes also reach AI apps that read only part of an answer.
- **Who it affects:** People who use a server that has been set up with BetaNYC's copies. On other servers `search_annual_payroll` says that it needs the copy, and the other two are not there. The shorter answers are for everyone.
- **MCP version:** [nyc-checkbook-mcp 1.11.0](CHANGELOG.md#1110--2026-12-29)
- **More detail:** [Yearly payroll](README.md#yearly-payroll) · [The City's payroll file](https://data.cityofnewyork.us/d/k397-673e) · [Budget lines and spending](README.md#budget-lines-beside-spending) · [Follow the money](README.md#follow-the-money) · [The payroll issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/99) · [The budget issue](https://github.com/BetaNYC/New-York-City-Budget/issues/366) · [The follow the money issue](https://github.com/BetaNYC/New-York-City-Budget/issues/365)

## 2026-12-28: The server can show short notes from BetaNYC

- **Tags:** MCP
- **What changed:** This tool can show short notes from BetaNYC. Urgent notes tell you when a data source is down, when maintenance is planned, or when there is a newer version. We recommend keeping these on. Without them, you may not know an answer is out of date. News notes are limited. They share BetaNYC events and calls to take part, like NYC Open Data Week. To turn off news, set BETANYC_NOTICES to "urgent". To turn off everything, set it to "off". The tool only downloads our list of notes. It never sends us your question. Also new: a server can answer from BetaNYC's copies of Checkbook NYC's data, faster than before, and add things up. Spending: totals by year, agency, payee or category. Contracts: search by vendor name, each contract counted once, with subcontracts. Budget and revenue: totals by year or agency. NYCHA's budget, revenue and spending are new, and so is the spending of the Economic Development Corporation (NYCEDC). NYCHA's spending goes back to 2010. Each answer gives the day the data was downloaded, says that BetaNYC changed the data, and links to the official record. Names and notes are as Checkbook NYC publishes them. The spending copies have every field; the contracts copies leave some out. You can still ask for the live data. Two things to know. Contract files have no fiscal year, so the server uses the contracts' dates, and says so. NYCEDC's payments are also in the City's spending, so never add the two. Payroll still comes from Checkbook NYC when you ask.
- **Who it affects:** The notes: anyone who runs this server on their own computer. The copies: people who use a server that has been set up with them. Other servers answer as before.
- **MCP version:** [nyc-checkbook-mcp 1.10.0](CHANGELOG.md#1100---2026-12-28)
- **More detail:** [How the notes work](README.md#notes-from-betanyc) · [The notes issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/73) · [How the copies work](README.md#betanycs-copies-of-the-data) · [Spending](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/32) · [Contracts](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/77) · [Budget and revenue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/80) · [NYCEDC and NYCHA spending](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/81)

## 2026-12-23: The spending search listed the wrong category codes

- **Tags:** MCP, Correction
- **What changed:** The spending search's category option listed the wrong codes: it said "c" meant capital and "e" meant expense. "e" matched nothing, so an agency could look as if it had no spending, and "c" gave contract spending labeled as capital. It now takes Checkbook NYC's own codes (cc Capital Contracts, c Contracts, p Payroll, o Others, ta Trust & Agency) and refuses anything else. NYCHA contract searches with only a fiscal year, or no filter, matched over a million records and returned none; the server now asks for another filter instead. When Checkbook NYC is slow, the server now gives up after 50 seconds and says the search did not finish, so your AI app no longer shows only a connection error. Contract searches by fiscal year now note that the amount is that year's version while spending to date is not.
- **If you used the old numbers:** A spending search with category "e" returned nothing, and one with "c" returned contract spending, not capital spending. Ask again with the new codes.
- **Who it affects:** Anyone who searched spending by category, or NYCHA contracts by year alone.
- **MCP version:** [nyc-checkbook-mcp 1.9.0](CHANGELOG.md#190---2026-12-23)
- **More detail:** [The issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/70) · [Release notes](CHANGELOG.md#190---2026-12-23)

## 2026-11-19: Ask the server where its data comes from

- **Tags:** MCP, Correction
- **What changed:** A new tool answers "where does this number come from?", "is this official?", "how current is it?" and "how do I check it?". For each kind of data (spending, contracts, budget, payroll, revenue, and NYCEDC and NYCHA contracts) it names the source, Checkbook NYC, and its publisher, the NYC Comptroller's office. It says that BetaNYC reshapes the Comptroller's records and leaves some fields out, so this copy is not the official record, and links to the official one. It says that every answer asks Checkbook NYC at the time of the question, where to check a figure on checkbooknyc.com, and where to report an error in the data. It also gives BetaNYC's email address for questions about the data, lab@beta.nyc. The same list of sources is published as a data catalog. Each tool now tells your AI app that it only reads data and that it asks Checkbook NYC at the time of the question. Every answer now ends with its source, a link and the time it was fetched, in New York time, and says that BetaNYC changed the data, so the answer is not the official record, with a link to the official one. A list says how many records there are in all and how to get the next page. Two fixes ship with it. The server's examples gave the wrong agency code for the Police Department (040, which is the Department of Education; the Police Department is 056) and for the Department of Finance (002, which is the Mayoralty), and the agency table in the README had 9 of 14 codes wrong. When Checkbook NYC sends back something other than data, such as a database timeout or a bot check, the server now says what it was and what to try, and that it does not mean "no records", instead of "Empty response". Every error now says what to try next. If Checkbook NYC refuses or rate-limits your network, or answers with its bot-check page, the server now stops sending anything to Checkbook NYC until it is restarted, and says so. It tells you to report it to whoever runs the server, with the incident ID when Checkbook gives one, and never asks again on its own. A person should check before restarting it. The other tools that explain the server keep working.
- **If you used the old numbers:** These codes were wrong from May 20, 2026 until this release. If your AI assistant looked up the Police Department with agency code 040, the figures it gave were the Department of Education's; ask again with 056. For the Department of Finance, 002 gave the Mayoralty's figures; ask again with 836. Seven more codes in the README's old table were wrong: 071, 072, 127, 346, 473, 801 and 856. Check any of them against the new table or [Checkbook NYC's agency list](https://www.checkbooknyc.com/ref_code_list/agency).
- **MCP version:** [nyc-checkbook-mcp 1.8.0](CHANGELOG.md#180---2026-11-19)
- **More detail:** [Where the data comes from](DATA-SOURCES.json) · [Data catalog](data.json) · [Release notes](CHANGELOG.md) · [Agency code issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/37) · [Empty response issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/39)

## 2026-11-13: Two tools that explain the server, and this page

- **Tags:** MCP
- **What changed:** This page is new and lists every change to the server that a reader would notice. Two new tools let your AI assistant answer "what's new in this server?" from this page, and "who built this?" with links to BetaNYC and to the place to report a bug in this server or ask for a new feature.
- **MCP version:** [nyc-checkbook-mcp 1.7.0](CHANGELOG.md#170---2026-11-13)
- **More detail:** [Release notes](CHANGELOG.md)

## 2026-10-17: Version 1.6.3 fixes searches of NYCHA, NYCEDC and revenue contracts

- **Tags:** MCP
- **What changed:** Searches of NYCHA contracts without a fiscal year, of NYCEDC contracts with one, and of registered revenue contracts failed with an error from the Checkbook NYC API; they work now. When the API reports matching records but sends none back, the server now says so instead of showing an empty list, and it refuses the one search known to do this, registered revenue contracts filtered by fiscal year. CHANGELOG.md dates this release October 16; it reached npm just after midnight on October 17.
- **MCP version:** [nyc-checkbook-mcp 1.6.3](CHANGELOG.md#163---2026-10-16)
- **More detail:** [NYCHA and NYCEDC issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/40) · [Revenue contracts issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/42) · [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/41)

## 2026-10-11: The server stopped pointing people to a search that is turned off

- **Tags:** MCP
- **What changed:** Version 1.6.0 turned off smart search, but three messages from the tools still suggested it. Version 1.6.2 points instead to the spending search by payee name, whose results carry contract IDs, and to the contract search and lookup by contract ID.
- **MCP version:** [nyc-checkbook-mcp 1.6.2](CHANGELOG.md#162---2026-10-11)
- **More detail:** [The issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/34) · [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/36)

## 2026-08-01: Asking for subcontractors no longer breaks contract searches

- **Tags:** MCP
- **What changed:** From July 16 to August 1, 2026, a search of registered contracts that asked to include subcontractors failed every time, because it asked the Checkbook NYC API for a column the API rejects. Version 1.6.1 drops that column and adds three that were missing: subcontract start date, end date and reference ID. Before July 29 this showed as zero records; see [the correction of July 29](#2026-07-29-errors-from-the-checkbook-nyc-api-looked-like-no-records). CHANGELOG.md dates this release July 31; it reached npm just after midnight on August 1.
- **MCP version:** [nyc-checkbook-mcp 1.6.1](CHANGELOG.md#161---2026-07-31)
- **More detail:** [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/33) · [Subcontractor fields issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/8)

## 2026-07-29: Errors from the Checkbook NYC API looked like "no records"

- **Tags:** MCP, Correction
- **What changed:** From May 21 to July 29, 2026, when the Checkbook NYC API refused a request or could not be reached, the tools answered with a count of zero records and put the error in a separate field. On July 21, 2026, spending searches that the API refused came back this way, and an AI assistant reading the count could report that an organization received no City payments. Version 1.6.0 answers with an error instead, so a failed request can no longer be read as "none found."
- **If you used the old numbers:** If an answer from that period said there were no spending, contract, budget, payroll or revenue records for something, check it again with the current version or on checkbooknyc.com. Answers that found records were not affected by this problem.
- **Who it affects:** Anyone who relied on a "none found" answer from this server before July 29, 2026.
- **MCP version:** [nyc-checkbook-mcp 1.6.0](CHANGELOG.md#160---2026-07-29)
- **More detail:** [The issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/21) · [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/30)

## 2026-07-29: Version 1.6.0 stays within the API's limits and turns off smart search

- **Tags:** MCP
- **What changed:** The server now sends at most one request per second and can return up to 20,000 records in one call, the two limits the Comptroller's office confirmed on July 28, 2026; it used to stop at 1,000. Smart search is off unless you turn it on, because the Comptroller's office confirmed it is not part of the supported API. Contract searches gained five filters: purpose, PIN, registration dates, whether a contract has subcontractors, and received dates for pending contracts.
- **MCP version:** [nyc-checkbook-mcp 1.6.0](CHANGELOG.md#160---2026-07-29)
- **More detail:** [The limits](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/29) · [The five filters](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/31) · [Turning off smart search](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/25)

## 2026-07-21: Tools ignored settings they did not have, without saying so

- **Tags:** MCP, Correction
- **What changed:** From May 21 to July 21, 2026, when an AI assistant passed a setting a tool does not have, the tool dropped it without saying so and answered a different question. On July 21, a contract search with "vendor" set to the name of one organization returned 5,755,099 unrelated contract records, because the setting is called vendor name. Version 1.4.0, which reached npm on July 21 although CHANGELOG.md calls it unreleased, refuses the call and names the settings the tool does accept.
- **If you used the old numbers:** If an answer from that period looked broader than your question, for example citywide when you asked about one vendor, ask it again with the current version. It now refuses a setting it does not know instead of ignoring it.
- **MCP version:** [nyc-checkbook-mcp 1.4.0](CHANGELOG.md)
- **More detail:** [The issue](https://github.com/BetaNYC/nyc-checkbook-mcp/issues/19) · [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/20)

## 2026-07-16: NYCHA and NYCEDC contracts, subcontractors, and contract searches that work

- **Tags:** MCP
- **What changed:** From May 21 to July 16, 2026, searches of registered contracts and contract lookups failed, because they asked the Checkbook NYC API for a column it rejects; version 1.3.1 fixes them, and a search by vendor name now explains that the contracts API cannot search by name and suggests other ways. Before July 29 this showed as zero records; see [the correction of July 29](#2026-07-29-errors-from-the-checkbook-nyc-api-looked-like-no-records). Two new tools search the contracts of NYCHA, the Housing Authority, and of NYCEDC and other government entities, and contract results gained columns such as whether a vendor is a women-owned or emerging business, plus an option to include subcontractors (it did not work until August 1). These changes were written as versions 1.2.0 and 1.3.0, but neither was published on its own; they first reached npm in 1.3.1.
- **MCP version:** [nyc-checkbook-mcp 1.3.1](CHANGELOG.md#131---2026-07-16)
- **More detail:** [The contract search fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/17) · [NYCHA and NYCEDC tools](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/13) · [Release notes for 1.2.0](CHANGELOG.md#120---2026-07-09) · [Release notes for 1.3.0](CHANGELOG.md#130---2026-07-09)

## 2026-07-06: Agency codes lost their leading zero

- **Tags:** MCP, Correction
- **What changed:** From May 21 to July 6, 2026, the server turned values that look like numbers into numbers, so an agency code such as "040" came back as 40, and long ID numbers could come back changed. Version 1.1.0 returns every value exactly as Checkbook NYC sends it.
- **If you used the old numbers:** If you copied an agency code or a long ID number from an answer in that period, check it on checkbooknyc.com or ask again with the current version. An agency code shown without its leading zero, such as 40 for 040, is the same agency.
- **MCP version:** [nyc-checkbook-mcp 1.1.0](CHANGELOG.md#110---2026-07-06)
- **More detail:** [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/4)

## 2026-07-06: Payroll, budget and revenue searches rebuilt to match the API

- **Tags:** MCP
- **What changed:** The payroll, budget and revenue searches each sent a search term the Checkbook NYC API does not accept (budget searches sent a fiscal year term the budget data does not have), and all three failed as a result; version 1.1.0 rebuilds all three from the API's own list of accepted terms. Before July 29 this showed as zero records; see [the correction of July 29](#2026-07-29-errors-from-the-checkbook-nyc-api-looked-like-no-records). Payroll searches now need a fiscal or calendar year, and there is no search by employee name, because the API has none. Smart search, which the Checkbook NYC website blocks for programs like this one, now says it is unavailable and suggests other tools.
- **MCP version:** [nyc-checkbook-mcp 1.1.0](CHANGELOG.md#110---2026-07-06)
- **More detail:** [The fix](https://github.com/BetaNYC/nyc-checkbook-mcp/pull/4)

## 2026-05-21: First release, with City spending, contracts, budget, payroll and revenue

- **Tags:** MCP
- **What changed:** The first version, published on npm, searched Checkbook NYC, the NYC Comptroller's office's record of City finances: spending, contracts, budget, payroll, revenue and agency spending totals, plus smart search. Every answer carried a note that the data comes from the Comptroller's office and that critical figures should be checked at the source.
- **MCP version:** [nyc-checkbook-mcp 1.0.0](CHANGELOG.md#100---2026-05-21)
- **More detail:** [Release notes](CHANGELOG.md#100---2026-05-21) · [The package on npm](https://www.npmjs.com/package/@betanyc/nyc-checkbook-mcp)
