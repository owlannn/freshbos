# Multiple businesses

One Freshbos install can hold several businesses, each with its own books, under
one login per person (FreshBooks: the business menu). The business you set up
on first run is business #1. Every other business has an id like
`biz_0123456789`.

## Creating a business

- Open the business menu at the top of the sidebar and choose **Create a
  business**. Give it a name, country, base currency and time zone.
- Only an **Owner** of at least one business on the install can create one.
  Admins, managers, employees, contractors and accountants can't.
- You become the new business's Owner, with the login you already have.
- If you manage Settings in the business you create it from (Admin or
  Owner), the new business starts with the same email setup (provider,
  server or key, From address). Templates, the signature and the reply-to
  address aren't copied.
- Personal access tokens and connected apps can't create businesses. Only a
  signed-in person can.

## Switching, and each tab

- The business menu lists your businesses with your role in each, plus any
  invitations waiting for you. Pick one to switch.
- **Each tab keeps its own business.** Switching in one tab never changes
  what another tab shows or saves to. A new tab opens the business you
  switched to last.
- Links you copy from a business (`?business=<id>`) open that business.
- If a tab names a business you've left, or one you're no longer in, it opens
  one of your other businesses instead.
- Client links (invoices, estimates, the client portal, checkout) always open
  the business they came from, whatever business you have open.

## Inviting someone who already has a login

- Add them in **Team Members** with the email they sign in with. They don't
  get a second login: the invitation waits in their business menu (and on
  **My Account**) to **Accept** or **Decline**.
- **Accepting needs a confirmed sign-in email.** If theirs isn't confirmed
  yet, Accept emails them a link, using the inviting business's email
  settings. They open it, then accept again. A password reset email also
  confirms the address.
- **Without email set up** in the inviting business, that link can't be sent,
  so they can't join yet. The owner is told when inviting (with a link to
  **Settings → Email**), and their Accept says the install can't send email
  yet and to ask the owner to set it up. See
  [configuration.md](configuration.md#email).
- A business can't change someone's sign-in email or password, or send them a
  set-password link. Each person manages those on **My Account**.
- **Leave** (on My Account) takes you out of a business. To join it again you
  need a new invitation.

## Roles per business

- Your role (Owner, Admin, Manager, Employee, Contractor, Accountant), module
  permissions, client access, job title and rates are set separately in each
  business. You can be an Owner in one and a contractor in another.
- Suspending or removing someone in one business doesn't affect the others,
  or sign them out of them.

## What's shared and what's separate

| Shared by every business (one per person)                                  | Separate in each business                                               |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Login: sign-in email, password, two-factor, sessions                       | Books: clients, invoices, estimates, expenses, time, projects, reports  |
| Profile on **My Account**: name, email, phone, time zone, language         | Settings: business profile, taxes, templates, payments, email, webhooks |
| The Worker, its secrets and environment variables (except Stripe's, below) | Team members, roles and permissions                                     |
| The R2 bucket (each business's files are under `b/<business id>/`)         | Personal access tokens and connected apps (MCP)                         |
|                                                                            | Activity log, restore points and backups                                |

There are no combined reports across businesses.

## MCP and webhook URLs

Each business has its own URLs. Business #1 keeps the plain ones, so anything
set up before you added a business keeps working.

| What                                                 | Business #1            | Another business                     |
| ---------------------------------------------------- | ---------------------- | ------------------------------------ |
| [MCP](mcp.md) (AI assistants)                        | `/api/mcp`             | `/api/mcp/<business id>`             |
| Stripe webhook                                       | `/api/webhooks/stripe` | `/api/webhooks/stripe/<business id>` |
| PayPal webhook                                       | `/api/webhooks/paypal` | `/api/webhooks/paypal/<business id>` |
| Plaid webhook                                        | `/api/webhooks/plaid`  | `/api/webhooks/plaid/<business id>`  |
| [Emailed receipts](receipts.md#emailing-receipts-in) | `receipts@your-domain` | `receipts+<business id>@your-domain` |

- Settings → Payments shows each business's Stripe and PayPal webhook URL, and
  **AI Assistants** shows its MCP address. Add one MCP connector per business:
  a connector's sign-in works only for the business it was added for.
- [Outgoing webhooks](webhooks.md) are set up per business.

## Stripe keys

- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PUBLISHABLE_KEY` set
  on the Worker apply to **business #1 only**.
- Another business connects its own Stripe account in **Settings →
  Payments**, with its own webhook URL (above).
- Other environment settings (email, Plaid, AI) apply to every business.

## Backups and restores

- **Settings → Backups** works on the business you're in: its restore points,
  restore to a moment, backup download and restore from a file. Other
  businesses aren't touched.
- Logins live in a separate directory, so restoring a business's books doesn't
  change anyone's password or two-factor. Restoring a backup file signs that
  business's members out.
- From the command line, `pnpm run backup` and `pnpm run restore` take
  `--business biz_...` (or `FRESHBOS_BUSINESS`). Without it they use business
  #1. See [deploy-cloudflare.md](deploy-cloudflare.md#backups).
- Files in R2 aren't in the database backup. Each business's files are under
  `b/<business id>/` in the bucket (business #1's are at the top level).

## Limits

- A business can't be archived or deleted yet.
- Only an Owner can create a business.
- Env Stripe keys are business #1's only (above).
- Inviting someone who already has a login needs email set up, unless their
  sign-in email is already confirmed.
