---
name: centresuite
description: "Read commercial (corporate) card accounts on CentreSuite (centresuite.com, the card portal PNC uses for its corporate cards) as a user who manages them: every account with balance, credit limit, what's left to spend and its last statement, and every account's transactions (posting and transaction date, merchant and location, cardholder, card, MCC, amount as billed and as charged, reference), each listed once, for the current cycle or any date window within the statements CentreSuite keeps (about a year). Use when the user asks about PNC or CentreSuite corporate card spending, a cardholder's charges, the company card statement, or wants corporate card transactions for bookkeeping, a reconciliation or an expense report."
license: MIT-0
compatibility: "Requires Node.js 22+ and network access to www.centresuite.com. Env: CENTRESUITE_USERNAME and CENTRESUITE_PASSWORD (the login), CENTRESUITE_CODE_BY (email or text, when CentreSuite can send the passcode either way), CENTRESUITE_SESSION (set by `login` and `code`) and CENTRESUITE_STATE (device id and a login waiting for its passcode, default ~/.centresuite), from the environment or the skill folder's .env (the environment wins)."
---
# Commands

```bash
node scripts/centresuite.mjs login                  # sends the user ID and password; may email a passcode
node scripts/centresuite.mjs code <passcode>        # finishes that login with the passcode
node scripts/centresuite.mjs accounts [--all] [--card <last4|name>[,...]]
                                                    # accounts: balance, limit, available, last statement
node scripts/centresuite.mjs transactions [from [to]] [--card <last4|name>[,...]]
                                                    # every account's transactions, each once, newest first
```

`from` and `to` are dates (`YYYY-MM-DD`, both included) compared with the posting date; without
them `transactions` lists the current cycle (posted since the last statement), and without `to`
the window runs through today. `--card` keeps accounts by the last digits of their number or part
of their name. `--all` adds accounts inactive for longer than 45 days. Every command prints JSON;
none changes anything at CentreSuite.

# Auth

`login` sends the user ID and password from the env. CentreSuite then usually emails an 8-digit
passcode, valid 15 minutes: `login` prints `codeSent` and the masked address. Right after a
passcode, CentreSuite may let the same device straight in: `login` prints `loggedIn` and nothing
more is needed. The email comes from CentreSuite.Notices@pnccentresuite.com with the subject "Your
access code". If you can read the user's mail, take the code from the newest such message sent
after `login` ran (open the thread rather than trusting search snippets, which can lag);
otherwise ask the user for it. Then run `code <passcode>`. Each `login` sends a new passcode, so
don't run it again while waiting for one.

A few wrong passwords or passcodes lock the user. If `login` or `code` is refused, report
CentreSuite's message and don't retry: ask the user to check the login. If CentreSuite asks for
something else after the password (security questions, a new password, new terms), `login` says
so; the user logs in once in a browser, then `login` works again.

The session ends 15 minutes after its last use; every command renews it. Once it has ended,
commands fail with "The CentreSuite session has expired: run `node scripts/centresuite.mjs
login`".

# Output notes

`accounts` lists every account the user can see on CentreSuite's Account Activity page. `number`
is masked as on the site; `last4` is its last four digits. A program with a central bill has a
billing account, usually named after the company: its balance and limit are the program's.
`balance`, `pastDue`, `available` and `limit` are as of now; `lastPayment` is the payment since the
last statement; `lastStatement` has its `date`, `balance`, `minimumDue` and `dueDate`. An account
without recent activity shows an old last statement.

`transactions` reads every account (or those `--card` names) and lists each transaction once. The
billing account lists every card's transactions plus the payments, and each card's own account
lists its transactions again, with the same `reference`; the billing account's copy is kept.
`cardholder` and `card` (last four digits) are the card the transaction was made with; `account`
is the account it was read from. `kind` is `charge`, `credit` (a refund) or `payment` (a credit
whose description says PAYMENT). `amount` is as billed, in US dollars, positive for a charge;
`originalAmount`, `originalCurrency` and `conversionRate` are as charged. `statement` is the date
of the statement it is on, null while it is in the current cycle. `totals` sums `amount` per kind.

CentreSuite offers the current cycle and the last 12 statements; a window that starts before the
oldest gets a `note`. Reading takes two requests per account and statement cycle, about a second:
expect 15 to 20 seconds for ten accounts over two cycles.
