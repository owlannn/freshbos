# Size limits

Each business's books live in one database that answers one request at a time. So that a single
record can't hold enough text or rows to make every page wait while it's read, BosBooks caps the
size of what is saved. The limits are far above what real invoices, imports and time billing
produce. Saving something past a limit fails with a message naming the field, and nothing is
written.

## Text and rows you save

These apply to invoices, estimates, credits, bills, expenses, clients, items and every other record,
whether saved in the app, through the API, a connected app or MCP.

| What                                                                                                   | Limit                                 |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| Names, vendors, organizations, categories, SKUs, emails, phone numbers, titles, references, PO numbers | 500 characters                        |
| Tax names                                                                                              | 500 characters                        |
| Invoice, estimate, credit and bill numbers                                                             | 100 characters, no control characters |
| A line's name                                                                                          | 1,000 characters                      |
| Notes, terms, memos, descriptions                                                                      | 100,000 characters                    |
| A line's description                                                                                   | 1,000,000 characters                  |
| All lines on one document, as saved (UTF-8 bytes)                                                      | 1,500,000 bytes (1.5 MB)              |
| Lines on one invoice, estimate, credit, bill, recurring template or journal entry                      | 5,000                                 |
| Invoices a recurring invoice template makes ("How many")                                               | 1,000 (or 0 for no end)               |
| How far back a retainer or recurring expense may start                                                 | 10 years                              |

A value that isn't text (a number, or a list) counts by the text it would be saved as. A line's
description is much longer because a grouped time line lists each entry's date, hours and note on
its own row: 1,000,000 characters is about 8,000 entries with 100-character notes. A document's
lines are stored together in one row, so their saved JSON must also stay under 1,500,000 UTF-8
bytes (1.5 MB; Durable Object SQLite caps a row at 2 MB). Multi-byte notes count by their bytes,
and a grouped line past either limit ends with "…and N more entries" (its hours and amount still
count every entry). Rich text in proposals and agreements keeps its own limit of 100,000
characters per section, and nests at most 32 tags deep.

Records imported from FreshBooks keep what FreshBooks had. The limits apply when such a record is
saved again.

## Bank statements

| What                       | Limit                   |
| -------------------------- | ----------------------- |
| Rows in one statement      | 10,000                  |
| Columns in a CSV statement | 100                     |
| A payee (merchant) cell    | Cut to 500 characters   |
| A description cell         | Cut to 2,000 characters |

Transfer suggestions between your accounts compare up to the 200 most recent unmatched transactions
of each amount in each direction. Duplicate checks score a row against at most 100 others of the
same amount within the date window, and the Expenses page's duplicate review scores at most 20,000
pairs of each amount.

## PDFs

In a PDF, a very long note, terms or description wraps at 500 characters a line, and stops after
5,000 lines or 200 pages, whichever comes first. Line items are never left out: an invoice with
5,000 lines prints in about 360 pages.

An agreement's images can add up to 25 MB, the most its signed PDF holds: sending an agreement with
more says so, and asks for smaller images. A drawn signature can be at most 1,200 × 1,200 pixels
(the signature pad draws 600 × 160).

If an agreement's signed PDF can't be made or stored, the background job tries again five times at
its usual pace (every five minutes), then waits longer between tries, up to six hours. After a week
of failed tries it stops and tells you in Notifications; downloading the PDF from the agreement tries
again, and once it works the signed copy is emailed to everyone.

## Background jobs

Recurring expenses and retainers catch up on missed periods 24 at a time, for up to 25 templates
each time the background job runs (every second or so while there is a backlog), like recurring
invoices.

## Receipt scanning

Each team member can start up to 120 scans an hour (each one is a paid call to your AI provider).
Receipts emailed in aren't counted. Likewise, **Categorize now** in Settings → AI can be run 60 times
an hour by each member; the categorizing that runs by itself isn't counted. Files over 8 MB, and file types that can't be read, are turned
down before the file is read.
