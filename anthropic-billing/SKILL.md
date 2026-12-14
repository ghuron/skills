---
name: anthropic-billing
description: "Read the billing of the Anthropic organizations a person belongs to, as on the Billing pages of the Claude Console and claude.ai: every invoice (number, date, type, status, amount; Console credit purchases and auto-reload, claude.ai Team and plan subscriptions with seats), invoice PDFs, credit balances with auto-reload, a claude.ai subscription's next invoice with its lines, and a claude.ai organization's members with their seat tier and join date. Use when the user asks about Anthropic, Claude or Claude Console invoices, API credit purchases, a Claude Team bill or its seats, or wants Anthropic card charges matched to invoices or seat changes for bookkeeping or an expense report."
license: MIT-0
compatibility: "Requires Node.js 22+ and network access to platform.claude.com, claude.ai and pay.stripe.com; `login` needs Chrome, Chromium or Edge and a person at its window. Env: ANTHROPIC_BILLING_CONSOLE_SESSION and ANTHROPIC_BILLING_CLAUDE_SESSION (set by `login`), ANTHROPIC_BILLING_CHROME (browser) and ANTHROPIC_BILLING_STATE (browser profile, default ~/.anthropic-billing), from the environment or the skill folder's .env (the environment wins)."
---
# Commands

```bash
node scripts/anthropic-billing.mjs login [console|claude]      # log in in a browser window; saves the session(s)
node scripts/anthropic-billing.mjs orgs                        # organizations: kind, role, balance, subscription
node scripts/anthropic-billing.mjs invoices [from [to]] [--org <name|id>]
                                                               # every readable organization's invoices, newest first
node scripts/anthropic-billing.mjs pdf <invoice number> [file] # saves an invoice's PDF (default <number>.pdf)
node scripts/anthropic-billing.mjs members [--org <name|id>]   # claude.ai organizations' members, seat tiers, join dates
```

`from` and `to` are dates (`YYYY-MM-DD`, both included); without them `invoices` lists everything.
`--org` (`invoices`, `members`) keeps the organizations whose name contains it, or whose id it is. Every command prints
JSON; none changes anything at Anthropic.

# Auth

There are two kinds of organization, each read with its own session: Claude Console (API)
organizations with a Console session, claude.ai organizations (Team, Enterprise, a personal plan)
with a claude.ai session. A session of one kind is refused for the other kind's organizations.

`login` opens an ordinary browser window with the login pages (both by default; `login console`
or `login claude` for one), which nothing drives, and waits up to 15 minutes while the user logs in
there as on the website, with Google (2FA included) or an emailed code. Run it in the background
with a timeout of at least 16 minutes, and tell the user to log in in the window that opens, to each
site in its own tab, and to close the window when done (on macOS, quit the browser with Cmd+Q: closing
the window leaves it running). Once the browser has exited, or the 15 minutes are over, `login`
reads the sessions from the browser profile in a blank window that opens and closes at once, and
saves those Anthropic accepts to the skill's `.env`. The browser profile (`ANTHROPIC_BILLING_STATE`)
keeps the login, so a later `login` takes a session the profile still holds without opening the
login pages. Without `ANTHROPIC_BILLING_CHROME` it uses a Chrome, Chromium or Edge on `PATH` or in its
usual place, else Playwright's Chromium (`~/.cache/ms-playwright`, x64 and ARM64).

Anthropic gives a Console session 7 days and a claude.ai session 28; commands don't extend them.
Once one has ended, commands fail with "The Claude Console session has expired: run `node
scripts/anthropic-billing.mjs login console`". Ask the user before logging in again.

What a session can read depends on the user's role in each organization: an owner of a claude.ai
organization and a billing member of a Console one can read its billing; other roles may not. An
organization the role can't read is listed in `invoices`'s `skipped` with the reason, and `orgs`
shows a note. A claude.ai admin who is not an owner can't read billing but can read the members, so
`members` still shows the seat changes behind a Team plan's charges.

# Output notes

Amounts are numbers in the invoice's currency (USD); `credits` balances and auto-reload limits too.

`orgs`: `kind` is `console` or `claude`; `role` the user's role there. `credits` is the prepaid
credit balance; `autoReload` tops it up to `topUpTo` once it falls `below`. For a claude.ai
organization, `subscription` has the plan's status, interval, next charge date and seats per tier,
and `nextInvoice` the coming invoice with its `lines` (`proration` marks a mid-period seat change).

`invoices`: `type` for a Console organization is Anthropic's: `usage_invoice` (the page's "Monthly
invoice"; on a prepaid organization each auto-reload purchase is one, its PDF says "Auto-recharge
credits"), `prepaid_credits` (the page's "Credit grant": credits bought, with `creditsExpire`) or
`free_credits` (promotional, no invoice number, status `free`). For a claude.ai organization `type`
is `subscription` (a plan's invoice, with `seats`; seats added mid-period are billed separately,
prorated) or `other`. `date` is the invoice's date in UTC; in the cases checked it was also the
card charge's date. `paid` sums the paid invoices per currency.

`members`: per claude.ai organization, `role` is the user's role there, `count` the members,
`seats` the members per seat tier, `pendingInvites` the open invites, and `members` each member
(`id`, `name`, `email`, `role`, `seat`, `joined`, `updated`, times in UTC), oldest first. `seat` is
Anthropic's tier name: `team_standard`, `team_tier_1` (the higher tier) or `unassigned`. `updated`
changes with any edit to the membership and doesn't say what changed. A `total` is shown only when
the member list holds fewer members than the organization has. A Team plan bills a seat bought
mid-period at once, prorated to the renewal, so the member who joined or changed seat at the time
of a "seat changes" invoice explains it; a member who takes a seat already paid for costs nothing.
An organization whose members the role can't read is listed in `skipped`.

The invoice PDF names what was bought, line by line; `pdf` saves it. The PDF and hosted-invoice
links are Stripe's and open the invoice for anyone who has them, so commands don't print them.
