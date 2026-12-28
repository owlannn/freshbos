# Connect your AI assistant (MCP)

BosBooks includes a built-in **Streamable HTTP** MCP server at `/api/mcp`. Connect an AI assistant (Claude, ChatGPT, Codex, Cursor, VS Code or any MCP client) to your BosBooks to ask questions about your books, run reports, draft invoices, log expenses and track time.

In BosBooks, open **AI Assistants** in the sidebar (`/settings/mcp`). It shows your MCP URL with a copy button, setup steps for each client filled in with that URL, and example prompts. Every team member can open it; the assistant acts as that member, with their role's permissions.

There are two ways to authenticate:

- **Sign in with OAuth**: Claude, Claude Code, ChatGPT, Codex, Cursor, VS Code and other clients that support MCP authorization. You approve the app in BosBooks; there is no token to copy.
- **Personal access token** (`fbos_...`): for scripts and clients without OAuth.

Either way, your BosBooks must be reachable over HTTPS (a `workers.dev` address or your custom domain). In the examples below, replace `https://your-freshbos.workers.dev` with your address.

## Quick setup by client

| Client                        | Setup                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude (web, Desktop, mobile) | claude.ai → **Customize → Connectors → Add → Add custom connector**, paste the URL, **Add**, then **Connect**. [Details below](#add-freshbos-to-claude-web-and-mobile).                                                                                                                         |
| Claude Code                   | `claude mcp add --transport http bosbooks https://your-freshbos.workers.dev/api/mcp`, then `/mcp` → **Authenticate**.                                                                                                                                                                           |
| ChatGPT                       | chatgpt.com → **Plugins** → **+** → **Add custom MCP server**, paste the URL, choose **OAuth**, **Create as a plugin**, then install it. Business and Enterprise workspaces may need an admin to allow it. ([OpenAI help](https://help.openai.com/en/articles/12584461))                        |
| Codex CLI                     | `codex mcp add bosbooks --url https://your-freshbos.workers.dev/api/mcp`, then `codex mcp login bosbooks`. For a token instead, set `bearer_token_env_var = "BOSBOOKS_TOKEN"` under `[mcp_servers.bosbooks]` in `~/.codex/config.toml`. ([Codex docs](https://developers.openai.com/codex/mcp)) |
| Cursor                        | Add `{ "mcpServers": { "bosbooks": { "url": "https://your-freshbos.workers.dev/api/mcp" } } }` to `~/.cursor/mcp.json`; Cursor asks you to sign in. ([Cursor docs](https://cursor.com/docs/mcp))                                                                                                |
| VS Code / GitHub Copilot      | **MCP: Add Server** → **HTTP**, or `{ "servers": { "bosbooks": { "type": "http", "url": "https://your-freshbos.workers.dev/api/mcp" } } }` in `.vscode/mcp.json`. ([VS Code docs](https://code.visualstudio.com/docs/agents/reference/mcp-configuration))                                       |
| Any other MCP client          | The URL alone if it supports MCP sign-in, otherwise a [personal access token](#personal-access-tokens) in an `Authorization: Bearer fbos_...` header.                                                                                                                                           |

## Things to try

Once connected, ask in plain language:

- "Which invoices are overdue, and by how much?"
- "Summarize this month's profit and loss."
- "What did I spend on software this year?"
- "Which clients brought in the most revenue this year?"
- "Do I have any duplicate expenses?"
- "Draft an invoice for Acme Inc. for 10 hours of design at my usual rate." (needs write access)
- "Categorize last month's uncategorized expenses." (needs write access)
- "Log 2 hours on the Website Redesign project for today." (needs write access)

## Add BosBooks to Claude (web and mobile)

Claude connects to your server from Anthropic's infrastructure, so your BosBooks must be reachable on the public internet over HTTPS.

1. In Claude on the web, open **Customize → Connectors** (claude.ai/customize/connectors), select **Add**, then **Add custom connector**. On a Team or Enterprise plan, an Owner adds it under **Organization settings → Connectors** instead, and each member then connects with their own BosBooks account.
2. Enter your MCP endpoint, for example `https://your-freshbos.workers.dev/api/mcp`, and a name such as `BosBooks`. Keep the sign-in settings Claude detects (**OAuth**, with Claude's own OAuth client). Click **Add**.
3. Click **Connect**. Claude opens BosBooks; sign in if you aren't already.
4. On the consent screen, check the app name and the host it sends you back to (`claude.ai`), tick **Read-only** if you only want Claude to look things up and run reports, and click **Allow**.

That's it. The connector then works in Claude Desktop and the Claude mobile apps too (connectors are added on the web). You'll find the connection under **AI Assistants → Connected apps**, where you can disconnect it at any time.

**Several businesses:** each business has its own MCP endpoint. Your first business uses `/api/mcp` (not `/api/mcp/<its id>`, which answers 404), and another business uses `/api/mcp/<business id>`. Each OAuth approval grants access to one specific business at a time, named on the sign-in screen; add one connector per business. You can review connected apps per business under **Settings → AI Assistants**. Disconnecting an app in one business leaves your other businesses connected, and reconnecting it to that business later requires approving it again.

Claude Code can sign in the same way: `claude mcp add --transport http bosbooks https://your-freshbos.workers.dev/api/mcp`, then run `/mcp` in Claude Code and choose **Authenticate**.

### How it works

Sign-in for MCP clients uses [Better Auth](https://www.better-auth.com)'s OAuth 2.1 provider (`@better-auth/mcp`), running inside the same Durable Object and SQLite database as the rest of BosBooks (no extra binding):

- An unauthenticated request to `/api/mcp` gets `401` with `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/api/mcp"` ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)).
- The issuer is `https://<host>/api/auth`. Its metadata is at `/.well-known/oauth-authorization-server/api/auth` ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)), and the endpoints are `/api/auth/oauth2/authorize`, `/api/auth/oauth2/token`, `/api/auth/oauth2/register` and `/api/auth/oauth2/revoke`. The sign-in and consent page is `/oauth/consent`.
- Clients identify themselves with a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#client-id-metadata-documents) (an `https://` client_id; fetched only from public host names, without redirects, in 5 seconds and 16 KB at most) or register with Dynamic Client Registration ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591), public clients, rate limited).
- Authorization code with PKCE (`S256`). Redirect URIs must be registered exactly; loopback redirects (`http://localhost:<port>/…`, `http://127.0.0.1:<port>/…`) match on any port.
- Access tokens are short-lived JWTs bound to `https://<host>/api/mcp`, and only work there. Refresh tokens rotate on every use (a retry within 30 seconds gets the same answer; a later replay is refused).
- Scopes: `mcp:read` and `mcp:write`. A token needs one of them to use `/api/mcp`. A connection approved as read-only has no `mcp:write` and can't use write tools. Apps may also ask for `openid`, `profile`, `email` and `offline_access`; the consent page then says the app will see the member's name and email. An app that asks only for `mcp:read` can only connect read-only: add `mcp:write` to its scopes to offer Read & write.
- A token acts as the member who approved it, with their role and module permissions, exactly like a personal access token. Disconnecting the app, or suspending the member, stops its tokens at once.
- Grants: `authorization_code` and `refresh_token` only. Tokens are plain Bearer tokens: DPoP isn't offered, and a client that sends a DPoP proof gets an unbound Bearer token (`token_type: "Bearer"`). The discovery documents list only what's served.

### Limits

- A JSON-RPC batch holds at most 20 messages; a larger one gets a JSON-RPC `Invalid Request` error (-32600) and none of it runs. Current MCP clients send one message per request.
- Each member can send 120 messages a minute to `/api/mcp`, across all their tokens and connected apps (each message of a batch counts). Past that, requests get `429` with a `Retry-After` header.
- Requests with no token or a bad one are limited per IP address: after 30 in a minute, the next ones from that address get `429` with a `Retry-After` header instead of `401`. Only failed requests count, so a member's own traffic never uses this up, and a valid token still works from that address. For a limit enforced before requests reach the Worker, add a Cloudflare rate-limiting rule: see [Rate-limit `/api/mcp` at Cloudflare](deploy-cloudflare.md#optional-rate-limit-apimcp-at-cloudflare).

## Personal access tokens

1. Sign in to BosBooks and open **AI Assistants** in the sidebar (`/settings/mcp`).
2. Create a **Personal Access Token** (`fbos_...`).
   - Optionally check **Read-only** if you only want the assistant to query data and run reports without creating, editing, or deleting records.
   - Optionally set an expiry in days.
   - Copy the token when created — only its SHA-256 hash is stored in the database, so it is shown once.
3. Pass the token in the `Authorization: Bearer fbos_...` header when configuring your MCP client.

### Permissions & Safeguards

- **RBAC inheritance**: Every token, and every app connected with OAuth, belongs to the team member who created or approved it and enforces the same role and module permissions as the web UI and REST API.
- **Read-only tokens**: Write tools are hidden from `tools/list` and blocked at execution time if invoked directly. They never get a client's share link either (the link lets anyone act as the client): the share-link routes refuse them, comments come without `shareUrl`, and document links are removed from sent email bodies.
- **Blocked tables**: Identity, credential, session, and raw settings tables (`users`, `memberships`, `businessSettings`, etc.) are never accessible via MCP.
- **Token management**: Personal access tokens cannot mint or revoke other tokens, approve OAuth requests or manage connected apps; that only works from a signed-in browser session.
- **Connected apps**: Disconnecting an app in **AI Assistants** revokes its tokens at once. Removing a team member disconnects their apps. Backups leave connected apps out, so apps connect again after a restore.

## Client Configuration

### Generic MCP JSON with a token

```json
{
  "mcpServers": {
    "bosbooks": {
      "url": "https://your-freshbos.workers.dev/api/mcp",
      "headers": {
        "Authorization": "Bearer fbos_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

### Claude Code with a token

```sh
claude mcp add --transport http bosbooks https://your-freshbos.workers.dev/api/mcp \
  --header "Authorization: Bearer fbos_YOUR_TOKEN_HERE"
```

### Quick test with `curl`

```sh
curl -sS -X POST https://your-freshbos.workers.dev/api/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer fbos_YOUR_TOKEN_HERE" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Available Tools

### Overview & Financial Reports

- `get_business_profile` — business name, currency, address, timezone, tax settings
- `get_dashboard_summary` — outstanding invoices, P&L by month, spending by category, unbilled time
- `run_report` — run any BosBooks report (`profit-loss`, `balance-sheet`, `cash-flow`, `tax-summary`, `trial-balance`, `general-ledger`, `account-balances`, `expense-report`, `revenue-by-client`, `invoice-details`, `payments-collected`, `accounts-aging`, `accounts-payable-aging`, `item-sales`, `time-entry-details`, `project-profitability`, `team-utilization`, `retainer-summary`, `recurring-revenue`, `bank-reconciliation`, `audit-log`, etc.)

### Clients

- `list_clients`, `get_client`, `create_client`, `update_client`

### Invoices & Estimates

- `list_invoices`, `get_invoice`, `create_invoice`, `update_invoice`, `invoice_action`
- `list_estimates`, `get_estimate`, `create_estimate`, `update_estimate`

On invoices, estimates, credit notes and recurring templates, send `taxName1: "GST"` and
`taxPercent1: 5` for 5%. Use `taxName2` and `taxPercent2` for a second tax. A name alone means 0%,
even for a tax saved in Settings. On these lines, `taxAmount1` and `taxAmount2` also mean percentages.
On expenses and bills, those fields are money.

### Expenses & Payments

- `list_expenses`, `get_expense`, `create_expense`, `update_expense`, `find_duplicate_expenses`
- `list_payments`, `create_payment`

Pass a unique `clientRequestId` (such as a UUID) on money-creating tool calls (`create_invoice`, `generate_invoice_from_time`, `create_payment`, `create_expense`, `create_resource` for `bills`, `billPayments`, `creditNotes`, `otherIncomes`, `manualJournalEntries`, and `invoice_action` with `apply_credit` or `duplicate`) so a retried call counts once and returns the original record instead of creating a duplicate.

### Bank matching

In **Banking**, show the account's transactions, or open a statement in **Reconcile**.
Choose **Match** on one deposit, then **Match multiple transactions**. Tick the other
deposits and select one record. For example, a $99.99 deposit and a later $0.01
deposit can match one $100 payment, even across statements. Choose **Match** when
the difference is zero. For one payout covering several payments and fees, use
**Match several records** instead.

- `bank_match_candidates` takes a `transactionId` from `list_resources` (resource `bankTransactions`). It returns available records and other unmatched bank lines. An optional `search` filters records by name, amount or date.
- `match_bank_transactions` takes one transaction and several records, or several unmatched transactions from one account and one record. All amounts must be in the same currency. Bank deposits are negative in the API. The signed totals must agree exactly.
- `unmatch_bank_transaction` takes a `transactionId`. Unmatching any line releases the whole group. In the app, choose **Change** to see how many transactions will be unmatched. Clear each line on its own statement. Finishing either statement locks the match until that reconciliation is undone.

For the two deposits, use these tool arguments with the IDs returned by the lookup.

```json
{
  "transactionId": "deposit-9999",
  "additionalTransactionIds": ["deposit-1"],
  "records": [{ "type": "payment", "sourceId": "payment-100" }]
}
```

For REST, use `GET /api/banking/transactions/:transactionId/match?several=1`,
then `POST /api/banking/transactions/:transactionId/match-several` with the same JSON
except for `transactionId`, which goes in the path. Each record has a `sourceId` and
a type of `payment`, `other_income`, `expense`, `bill_payment`, `tax_payment` (including
tax refunds) or `credit_refund`. Use `POST /api/banking/transactions/:transactionId/unmatch`
to release the match.

### Projects & Time Tracking

- `list_projects`, `create_project`, `list_time_entries`, `create_time_entry`

### Generic Resources

- `list_resources`, `get_resource`, `create_resource`, `update_resource`, `delete_resource` — supports `items`, `taxes`, `expenseCategories`, `bills`, `billVendors`, `creditNotes`, `recurringProfiles`, `retainers`, `journalEntryAccounts`, `manualJournalEntries`, `bankConnections`, `bankTransactions`, `otherIncomes`, and more.

## MCP Resources

- `bosbooks://business` — business profile JSON
- `bosbooks://dashboard` — dashboard summary JSON
- `bosbooks://schema/resources` — catalog of supported resource names and report types

The `freshbos://` URIs from before the rename still read the same resources.
