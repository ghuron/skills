---
name: magister
description: "Read a Dutch secondary-school student's Magister (magister.net) data as JSON: timetable (rooster) with homework (huiswerk) and tests (toetsen), grades (cijfers), absences and absence notices, and inbox messages (berichten); and report a child sick (ziekmelding) or better again (betermelding) with parent credentials. Works with parent (ouder) and student (leerling) accounts. Use when the user asks about a child's school schedule, homework, upcoming tests, grades, absences or school messages, or wants to call a child in sick or report them back at school."
license: MIT-0
compatibility: "Requires Node.js 22+ and network access to accounts.magister.net, attendance.magister.net and the school's host. Credentials: MAGISTER_HOST (the school's *.magister.net host), MAGISTER_USER and MAGISTER_PASSWORD, from the environment or a .env in the skill folder (the environment wins)."
---
# Commands

```bash
node scripts/magister.mjs students                       # each student's id and aanmelding_id
node scripts/magister.mjs schedule <id> <from> <to>      # lessons with homework and tests, YYYY-MM-DD dates
node scripts/magister.mjs grades <aanmelding_id> [top]   # grades (default top=50)
node scripts/magister.mjs infractions <id> <from> <to>   # absences
node scripts/magister.mjs messages [top]                 # inbox (default top=25)
node scripts/magister.mjs message <id>                   # one message: body, recipients, attachment names
node scripts/magister.mjs absence-notices <id> [top]     # sick and other absence reports, newest first (default top=10)
node scripts/magister.mjs report-sick <id> <date> [note] # report sick (ziekmelding)
node scripts/magister.mjs report-better <id> <when>      # report back at school (betermelding)
```

`messages` and `message` read the inbox of whoever is logged in, and never mark a message as read.

`schedule` leaves out cancelled lessons. A lesson's `homework` is `null` or `{type, text, done}`.
`type` is `homework`, `test`, `exam`, `quiz`, `oral`, `info`, `note` or `null`; `done` means the
student ticked it off.

`absence-notices` gives each report's `type` and `code` (`ZK` is sick), `start`, `end` (`null` while
it is open) and `reportedBy` (`Parent`, `Student` or a school role).

# Reporting sick and better

`report-sick` and `report-better` notify the school and can't be undone from the CLI: confirm the
student and the date or time with the user before running them. They need parent credentials and a
school that lets parents report absence for that student.

`report-sick`: `date` is today or tomorrow (Europe/Amsterdam) and a weekday. It reports sick from the
start of that day, or from now on when it is today and past noon, with the return date left open.
It refuses a student who is reported sick already.

`report-better`: ends the open sick report. `when` is `tomorrow` (back from tomorrow), `HH:MM` (back
from that time today, now or later) or `today` (back for the whole of today: before 09:00 only, and
not for a report that started today).
