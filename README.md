# Agent skills for everyday services

[Agent Skills](https://agentskills.io) for the services a household in the Netherlands runs on (school, public transport,
energy, water, mobile, banking and groceries), for devices at home (a printer, robot vacuums, a humidifier) and for work (Brex and PNC
corporate cards). Each is a small Node.js 22+ CLI without npm dependencies, plus a `SKILL.md` that tells the agent how to
use it.

| Skill | What it does |
|---|---|
| [magister](magister/SKILL.md) | Magister school portal: timetable with homework and tests, grades, absences, messages; reports a child sick and back at school |
| [ovpay](ovpay/SKILL.md) | OVpay public transport: cards, balances, trip history with fares, CSV export; corrects missed check-outs; turns on trip-history protection |
| [htm](htm/SKILL.md) | HTM (Den Haag) public transport: passes, products, trips, Regio Vrij advice; puts a product in the cart, you pay |
| [budgetthuis](budgetthuis/SKILL.md) | Budget Thuis energy: tariffs, contract, monthly instalment, invoices (PDF), usage with costs |
| [dunea](dunea/SKILL.md) | Dunea drinking water: advance payment (voorschot) and its range, invoices and yearly bills (PDF), meter readings and water use per year |
| [vodafone](vodafone/SKILL.md) | Vodafone mobile: numbers, bundles left, usage and costs, invoices (PDF) with per-number breakdown and call records, PUK; switches mobile internet off and on per number |
| [icscards](icscards/SKILL.md) | ICS credit card (also ABN AMRO, ANWB, Bijenkorf): balance, limit and spending left, transactions per statement period, statement PDFs |
| [abn-amro](abn-amro/SKILL.md) | ABN AMRO transaction export (.TAB) to CSV, offline |
| [ah](ah/SKILL.md) | Albert Heijn: online orders, invoices (PDF), in-store receipts with Bonus discounts; invoices to CSV |
| [brex](brex/SKILL.md) | Brex corporate cards: expenses with cardholder, merchant, category, amounts as purchased and billed, memo and receipts, by purchase, posting or change date; receipt downloads |
| [centresuite](centresuite/SKILL.md) | CentreSuite (PNC corporate cards): accounts with balance, limit and last statement; every account's transactions, each once, by statement cycle or date window; logs in with a passcode CentreSuite emails |
| [epson](epson/SKILL.md) | Ink levels of an Epson Expression XP-series network printer |
| [ecovacs](ecovacs/SKILL.md) | Ecovacs DEEBOT robot vacuum: status, consumables, cleaning history, rooms; starts, pauses, stops and docks it |
| [mova](mova/SKILL.md) | MOVA robot vacuum (MOVAhome app): status with the station's water tanks, consumables, cleaning history, rooms; starts, pauses, stops and docks it |
| [vesync](vesync/SKILL.md) | Levoit OasisMist 1000S humidifier (VeSync app): room humidity, target, mode, mist level, water tank; turns it on and off, sets target, mode, mist level, display, night light and an off timer |

Skills that work but less reliably, for example because each login needs you to solve a CAPTCHA, are on the
[experimental](https://github.com/ghuron/skills/tree/experimental#experimental) branch.

## Install

```bash
npx skills add ghuron/skills                    # any agent; pick skills interactively
npx skills add ghuron/skills --skill magister   # just one
```

In Claude Code: `/plugin install magister --marketplace ghuron/skills` (before 2.1.275:
`/plugin marketplace add ghuron/skills`, then `/plugin install magister@ghuron-skills`).

Credentials come from environment variables or a `.env` in the skill's folder; its `.env.example` lists them.
Updating with `npx skills` replaces the folder, `.env` included.

## Disclaimer

Unofficial tools, not affiliated with or endorsed by Magister, OVpay, HTM, Budget Thuis, Dunea, Vodafone, ICS, ABN AMRO,
Albert Heijn, Brex, CentreSuite, PNC, Epson, Ecovacs, MOVA, VeSync or Levoit. Most use the same undocumented APIs as the services' own
websites and apps, which can change without notice; brex uses Brex's public API.

## License

[MIT-0](LICENSE)
