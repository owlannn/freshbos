# Security policy

Freshbos holds invoices, payments, bank credentials and client data, so we take
security reports seriously.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through GitHub:
**Security → Report a vulnerability** on
[github.com/wesbos/freshbos](https://github.com/wesbos/freshbos/security/advisories/new).

Include what you found, how to reproduce it, the affected version or commit,
and a suggested fix if you have one. Never include real customer or financial
data; use fictional examples.

We'll acknowledge the report, keep you updated while we fix it, and credit you
in the advisory unless you'd rather stay anonymous.

## Supported versions

Fixes go into the latest release. Self-hosted installs get them through the
in-app update banner and the weekly **Update Freshbos** pull request (see
[docs/updating.md](docs/updating.md)).

## Security releases

Freshbos is self-hosted, so each install emails its owners and admins about
security releases. Once a day it checks [`security-releases.json`](security-releases.json)
on `main` (falling back to GitHub's advisories API only if that file can't be
read or has no `advisories` list), sending only the app name (`UPDATE_CHECK=off`
turns it off, with the update banner). The process:

1. **A couple of days ahead**, announce the release on `main` in
   [`security-releases.json`](security-releases.json):

   ```json
   {
     "announcements": [
       { "version": "0.9.1", "releaseAt": "2026-12-22T15:00:00Z", "severity": "high" }
     ],
     "advisories": [
       { "ghsaId": "GHSA-xxxx-xxxx-xxxx", "severity": "high", "fixedVersion": "0.9.1" }
     ]
   }
   ```

   In `announcements`, `version` is the release that will carry the fix,
   `releaseAt` its time as `YYYY-MM-DDTHH:MM` (seconds optional) ending in `Z`
   or an offset such as `-05:00` (a time with neither is ignored), and
   `severity` one of `low`, `medium`, `high` or `critical`. Installs running an
   older version email the date and time (in the business's time zone) once,
   within a day, so announce at least two days ahead. Moving `releaseAt` emails
   again. Say nothing about the issue itself. Entries whose time has passed are
   ignored.

2. **When the release ships**, publish the GitHub security advisory with only
   the affected versions, the fixed version (**Patched versions**, e.g.
   `0.9.1`) and a general summary, and add an entry to `advisories` in
   [`security-releases.json`](security-releases.json) with `ghsaId` (the
   `GHSA-xxxx-xxxx-xxxx` identifier), `severity` (`low`, `medium`, `high` or
   `critical`) and `fixedVersion` (e.g. `0.9.1`). Within a day, installs running
   an older version email its severity, the fixed version, a link to the
   advisory on GitHub and how to update. The email doesn't quote the advisory.
3. **A couple of days later**, after installs have been emailed and have had
   time to update, add the details to the advisory.
