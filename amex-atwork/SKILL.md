---
name: amex-atwork
description: "Read an American Express corporate card program (US) through American Express @ Work as its Program Administrator: the program's balance, limit and what's left to spend, its cards with cardholder and balance, and every card's posted transactions (billed or not yet billed, with statement date, merchant, industry and amount) and pending authorisations, over any date range. Use when the user asks about Amex corporate card spending, an Amex @ Work program, a cardholder's Amex charges, or wants Amex corporate card transactions for bookkeeping, a reconciliation or an expense report."
license: MIT-0
compatibility: "Requires Node.js 22+ and network access to www.americanexpress.com and functions.americanexpress.com; `login` needs Chrome, Chromium or Edge and a person at its window. Env: AMEX_ATWORK_USERNAME and AMEX_ATWORK_PASSWORD (typed into the login page), AMEX_ATWORK_CODE_BY (email or text), AMEX_ATWORK_SESSION (set by `login`), AMEX_ATWORK_CHROME (browser) and AMEX_ATWORK_STATE (browser profile, default ~/.amex-atwork), from the environment or the skill folder's .env (the environment wins)."
---
# Commands

```bash
node scripts/amex-atwork.mjs login                   # log in in a browser window; saves the session
node scripts/amex-atwork.mjs code <123456>           # hand the verification code to the waiting login
node scripts/amex-atwork.mjs account                 # program balance, limit and what's left to spend
node scripts/amex-atwork.mjs cards [--all]           # the program's cards (--all: canceled ones too)
node scripts/amex-atwork.mjs transactions [from [to]] [--pending] [--card <last5|name>[,...]]
                                                     # posted transactions of every card, newest first
```

`from` and `to` are dates (`YYYY-MM-DD`, both included). Without them the window is the current
month so far; without `to`, it runs through today. Any window works; long ones are fetched in
pieces. `--pending` adds authorisations not posted yet. `--card` keeps cards by their last five
digits or part of the cardholder's name. Every command prints JSON; none changes anything at AmEx.

# Auth

AmEx's login page needs a real browser and a person: it shows a CAPTCHA and then sends a 6-digit
verification code. `login` opens the @ Work login in a browser window, types the user ID and
password from the env, and waits up to 15 minutes while the user clicks **Log In** and solves the
CAPTCHA. Run it in the background with a timeout of at least 16 minutes, and tell the user to do
those two things in the window that opens. Don't click Log In for them: AmEx turns scripted clicks
away ("Our system is temporarily unavailable").

When AmEx sends the code, `login` prints where it went ("...we texted to *****1234" or "...we
emailed to a***n@example.com"); with `AMEX_ATWORK_CODE_BY` set it picks that route itself. The user
can type the code in the window, or hand it over with `code <123456>`, which `login` types in and
submits. Do that within 5 minutes: AmEx logs an idle verification page out. A code sent by email
comes from AmericanExpress@welcome.americanexpress.com with the subject "Your American Express
one-time verification code", and the codes collect in one thread; if you can read the user's mail,
take the code from the newest message in that thread, sent after `login` printed where it went
(search results can lag behind the thread). `login` then adds the browser as a trusted device, so
later logins from it ask for a code less often; its profile is kept in `AMEX_ATWORK_STATE`.

The session goes into the skill's `.env` as `AMEX_ATWORK_SESSION`. AmEx ends it 5 minutes after
its last use; every command extends it and saves the new token, so keep it in `.env` rather than in
the environment. Log in right before the work and run the commands back to back. Once it has ended,
commands fail with "The @ Work session has expired: run `node scripts/amex-atwork.mjs login`". Ask
the user before logging in again, since each login needs them at the browser window.

Three wrong passwords lock the @ Work login, so fix the credentials before trying again.

# Output notes

Amounts are numbers in the program's billing currency (USD for a US program); negative ones are
refunds and payments.

`account`: per control account (the company's Master Control Account), `outstandingBalance` is
owed now, `statementBalance` what the last statement asked for, `exposure` the balance plus
authorisations not posted yet, and `availableToSpend` is `programLimit` minus `exposure`.

`cards`: `card` is the last five digits of the card number (the full number is never printed),
`balance` the card's balance now and `statementBalance` its last statement's.

`transactions`: `type` is `charge`, `credit` (a refund, with its merchant) or `payment` (the
company paying the card's statement, with no merchant). `status` is `billed` (on a closed
statement), `unbilled` (posted, on the next statement) or `pending` (authorised, not posted yet;
its amount can still change).
The window is by transaction date. A charge that posts more than 30 days after it was made is
missed; AmEx posts within a few days. `statementDate` is the closing date of the statement the
charge is on or will be on. `description`
is the merchant as on the statement, `merchant` its trading name, and `category` and `subCategory`
AmEx's industry for it. Pending rows may have `foreignAmount`, the amount in the merchant's
currency (`foreignCurrency`, when AmEx gives it). `totals` sums them per currency into
`charges`, `credits`, `payments` and, with `--pending`, `pending`. For a statement,
`charges` + `credits` of its rows is what it billed, and `payments` paid the one before. Declined
charges aren't available: AmEx's service for them doesn't answer.
