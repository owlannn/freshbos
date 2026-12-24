# Importing from other invoicing apps

BosBooks can bring in clients, invoices and payments from any app that exports
them as CSV, such as Zoho Invoice, QuickBooks, Xero, Wave, Harvest or Invoice
Ninja. Coming from FreshBooks? Use [its own import](importing-from-freshbooks.md)
instead: it brings over more.

## The order

1. **Clients** (optional): Clients → More Actions → Import Clients. An
   invoice's client that isn't in BosBooks yet is also added with the invoice,
   with only a name, email and currency. Import clients first to keep their
   addresses and phone numbers.
2. **Invoices**: Invoices → More Actions → Import Invoices.
3. **Payments**: Payments → More Actions → Import Payments (CSV). It finds each
   invoice by its number, so the invoices have to be there first.

## What to export

Export your invoices **with their line items**, as CSV. If the app only exports
Excel files, open the file in a spreadsheet and save it as CSV.

The first row must be the column names. BosBooks picks the columns by those
names, and you can change each one before importing:

| Column                  | Needed             | Notes                                                                                               |
| ----------------------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| Client, or client email | Yes                | Matched by company, contact name or email, archived clients too                                     |
| Amount, or rate         | Yes                | The line's amount before tax                                                                        |
| Invoice number          | For history        | Rows with the same number become one invoice. A row without a number becomes a new draft of its own |
| Issue date              | With a number      | `2026-01-31`, `31/01/2026` or `01/31/2026`. When a file's dates could be either, BosBooks asks      |
| Due date                | No                 | Without one, the client's payment terms apply                                                       |
| Item, description       | No                 |                                                                                                     |
| Quantity                | No                 | 1 when it's missing                                                                                 |
| Tax name, tax percent   | No                 | One tax per line, as a percent                                                                      |
| Invoice total           | No, but include it | Compared with what BosBooks works out                                                               |
| Currency                | No                 | A code such as `USD`. Your business's currency when it's missing                                    |
| Notes                   | No                 |                                                                                                     |

Harvest's line item export has no issue date: add a column for it, filled from
Harvest's invoice export.

## Before you import

The window lists every invoice, with what needs attention first:

- **Ready**: imported as shown.
- **Already in BosBooks**: the number is used, by an archived or deleted invoice
  too. It's skipped, so importing the same file again only adds what's missing.
  Rows without a number can't be recognized: they are added again.
- **Differs from the file**: the total isn't the file's, or the file has
  something the import doesn't bring over, such as a discount. These are left
  out unless you tick the box to import them anyway.
- **Can't be imported**: with the reason, such as a void invoice, a missing issue
  date, or a date in a period your books are locked for.

Numbered invoices come in as **Sent**, or as drafts if you choose that. Nobody is
emailed: imported invoices send no payment reminders and gain no late fees, and
your clients' own reminder and late fee settings stay as they are. If you set up
[webhooks](webhooks.md), they do receive an event for each new invoice.

After the import, new invoices continue from the imported numbers. To use another
number, type it on your next invoice.

You can stop a long import. What was imported stays, and importing the same file
again adds the rest.

## What doesn't come over

- Payments: import them as above. Until then a sent invoice shows as unpaid
- Discounts, deposits, shipping charges and credit notes
- A second tax on a line, or a tax given only as an amount
- Attachments, time entries and recurring invoices
