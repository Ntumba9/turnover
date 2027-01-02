# Turnover

Offline-first housekeeping and maintenance for a small lodge. Two phones, no signal, one record.

| Housekeeping phone, sync cut, a change waiting | Front desk phone, the same room, a decision to make |
| --- | --- |
| ![Housekeeping phone with Room 4 marked Dirty and one change waiting to sync](screenshots/offline.png) | ![Front desk phone showing the conflict card for Room 4's note, with both values and who wrote each](screenshots/conflict.png) |

Both are the running app, captured by `scripts/screenshots.mjs`, which drives two browser tabs through the demo below. Every picture in this README comes from that script, so they can be regenerated rather than trusted.

## The problem

A housekeeper marks a room clean in a corridor with no signal. At the same moment the front desk adds a note to that same room. Neither phone can reach the server, and both people keep working. When the phones find signal again, both changes have to land. The one case that cannot be merged is shown to a person with both values, who wrote each one and when, instead of one of them disappearing in silence.

This repository is the whole thing: the sync engine, the phone app, and the demo that shows the disagreement.

## How it works

```
phone A (no signal)      phone B (no signal)
 local copy + outbox      local copy + outbox
          \                     /
           \                   /
            push: change + the version it was based on
                     |
                  server
     version matches: applied
     version moved:   held as a conflict
     operation id seen before: skipped
                     |
            pull: everything changed since the last sync
          /                     \
     phone A                  phone B
```

1. A write goes to the phone's own copy and into an outbox. Nothing waits for the network. A sentence typed and not saved yet is kept on the device too, so a phone that locks, reloads or dies mid-note still has it when it comes back; saving it clears the draft.
2. With signal, the outbox is sent as one batch. Every operation carries the version of the field it was based on.
3. The server applies a change only if that field still sits at that version. If it moved, the change becomes a conflict holding both values.
4. The server returns every change since the phone's cursor, so both phones end up on the same record.
5. A removal can be taken back. The row was kept, so putting the room back returns the same room, with its notes and its history, as one more change in the same stream: it works with no signal, lands exactly once, and the other phone sees the room return. A removal that never left the phone is taken out of the outbox instead, and the room never goes anywhere. The phone keeps its list of removed rooms across a reload, so a phone that locked or ran out of battery still has the way back, and the list belongs to the day the room was on: yesterday's removal is not shown under today's rooms, and removing the last room of a day does not take the way back off the screen with it.
6. A room can be added from the phone, as a change like any other: it goes through the outbox, so it works with no signal and lands exactly once. A room already on the day's list under the same name and kind is refused on the phone with a sentence rather than sent as a duplicate, and the server refuses it too, because two phones adding the same room at once never see each other. One live room per name, kind and day; a ticket on the same room number, or the same room tomorrow, is its own entry.
7. Removing a room is a change like any other. The row stays behind marked as gone, so a phone that was away learns about it on its next pull. A removal that would throw away a change made after that phone last looked is held as a decision on the room itself.

## The sync model, and why it is not a CRDT

**The server decides.** Every accepted value carries a version the server assigned. A phone can work alone for hours, but it cannot declare itself correct. Device clocks drift and are never used to order anything; the server's counter does.

**Versions belong to fields, not records.** `status`, `assignee`, `priority` and `note` each carry their own version. Two people editing different fields both land and nobody is interrupted. One version per record would throw away the housekeeper's note because someone else changed the status.

**Conflicts are data, not a dialog.** The losing value, the winning value, who wrote the winning value and when are stored. The field is marked and waits; nothing blocks a person mid shift.

**Not a CRDT, on purpose.** A CRDT earns its keep on data that has a merge function: counters, sets, collaborative text. The fields here are choices a person made about a room, and merging them produces something nobody wrote. Merging two notes into one paragraph gives a sentence that says neither thing; last-writer-wins deletes one person's note without telling them. So a disagreement is held with both values and a person decides. The cost is a decision someone has to make. That is the honest cost, and it is the reason the conflict card exists.

**Deletes are tombstones, not missing rows.** A row that disappeared would be indistinguishable from a row the phone has never seen, and a phone that was offline for a day would keep showing a room nobody works in any more. The removal travels on the same change stream as a field write, so every phone drops the room at the same cursor position.

**The phone reconnects on its own.** After a failed sync it tries again in two seconds, doubling to half a minute, and the line at the top says how long until the next try. Coming back into signal or reopening the tab tries immediately. Nobody has to touch the switch.

**Every change is kept.** The change stream is the record: opening a room reads back who changed what and when, newest first, from the same rows the phones sync from. A long record pages backwards with Show earlier, and a room that has been removed keeps its history: it appears under Removed on the list and opens read only, so the question "what happened to Room 6" still has an answer.

**Retries are safe.** The operation id is generated on the phone and is the primary key of the `operation` table. If a connection drops after the server commits but before the phone hears back, the retry finds the stored result and returns it unchanged.

**Status rules are enforced where they cannot be skipped.** `dirty` cannot jump to `inspected`; a resolution is not a way around the rule either, so keeping your own value is refused when the room has since moved somewhere that value cannot follow.

## Run it

```bash
npm install
npm run demo          # builds the browser bundle, seeds the rooms, serves http://localhost:4000
```

## The live demo

<https://turnover-alpha.vercel.app>

The same build runs on Vercel as a single serverless function with a Neon Postgres database behind it. Two things differ from the local run:

- **A copy of the rooms per visitor.** The first time a browser opens the deployed app it is given its own seven rooms, with ids of its own, and it keeps them: a note you leave is there when you come back, and nobody else is writing into the rooms you are looking at. The name it is given lives in the browser's storage, is not a login, and says nothing about the person.
- **The board keeps the shared set.** The screen in the office reads the original seven rooms, which is what a board is for. On the deployed demo those rooms are the ones the seed put there, untouched by visitors. A deployment that has been up for a week would still be showing the day it was first seeded, so on its first start of a new day the shared set is put on that day's list, with the old day left behind as history. The board shows one day, and a board pointed at a demo a week old showed nothing at all.
- **Start again.** The way-in page has one quiet link that puts a visitor's own rooms back to how they started, and clears the copy this browser kept. Nobody else's rooms move.
- **No reset.** The reset route is not part of the deployed build; it exists only in `npm run demo` on a laptop. `TURNOVER_PUBLIC_DEMO=0` turns the per-visitor copies off, which is what a deployment used by real staff would want: one set of rooms for everybody.
- **Starting a lodge for real.** Two settings, both environment variables: `TURNOVER_PUBLIC_DEMO=0` for one set of rooms, and `TURNOVER_SEED=0` so the database starts empty instead of with the fictional seven. Without the second, a deployment real staff used would still get seven made-up rooms, put back on the current day every morning, mixed in with the lodge's own. With both, the first phone opens on an empty day that says so and offers Add a room, and every room on the board after that is one somebody wrote down. `TURNOVER_STAFF="Ayanda,Thandi,Sipho"` is the other one: the names the phones offer for who is holding them and for who a room is assigned to. Unset, they keep the three they ship with, which is what the demo wants.

`npm run dev` runs the same service without the demo seed and without the reset route. With no configuration the database is PGlite, Postgres compiled to WebAssembly, kept in `data/pglite`; set `DATABASE_URL` to run against a real Postgres.

#### Making the pictures

```bash
npm run demo                      # in one terminal
npm i -D puppeteer-core           # once; the app itself needs no browser
node scripts/screenshots.mjs      # in another, writes into screenshots/
```

It cuts the signal on both phones, writes a note on the same room from each, and takes the pictures as the conflict appears and is decided, then does the same for a removal. `CHROME=/path/to/chrome` if Chrome is somewhere unusual, `BASE` if the demo is not on port 4000, `OUT` to write somewhere else.

The board's picture is not from that script, because the board is PHP and the script drives the app: start `npm run demo`, start the board against it with `TURNOVER_API=http://localhost:4000 php -S 127.0.0.1:8080 -t board`, settle a decision with one of its own buttons, and take the page.

#### Checking it still works

The unit tests hold the engine. They do not open a browser, so there is one script that walks through a day's work on a phone against a running demo and prints a line per step: plan tomorrow, add a room, assign it, report a problem, put a picture on it, wait for the queue to drain, remove the room and put it back, and then ask the board whether tomorrow's page has it.

```bash
npm run demo                                            # in one terminal
TURNOVER_API=http://localhost:4000 php -S 127.0.0.1:8080 -t board   # in another
PHOTO=/path/to/a.jpg node scripts/journey.mjs           # in a third
```

Every step prints `ok` or `FAIL`, and it exits non-zero if any of them failed. `PHOTO` is optional and the picture steps are skipped without it; `BASE` and `BOARD` point at other ports, `CHROME` at another browser.

## The two tab demo

1. Open `http://localhost:4000` and use the two buttons: one tab for the housekeeping phone, one for the front desk.
2. Turn sync off in both tabs. That is the corridor with no signal.
3. Open Room 4 in both and write a note. Each note exists only on its own phone.
4. Turn sync back on in the housekeeping tab. Its note lands.
5. Turn sync on in the front desk tab. Its note comes back as a conflict card: the note that landed, who wrote it, when, and the note that did not.
6. Decide. `Keep mine` writes the front desk note as the next version and both phones pull it. `Use theirs` closes the conflict and keeps what the server holds.

Each tab is a separate phone: its own IndexedDB database, its own outbox, its own switch. The only thing they share is the server.

The room list is the screen a housekeeper works from: the room, its state, who has it, the note from the last person, and the one thing to do next. Nothing on it is decoration.

![The housekeeping phone's room list: seven rooms with the counts for the day as buttons that filter the list, and the all or mine switch above them, each room with its state, its assignee, the note and the next action](screenshots/room-list.png)

A room opens to the full record: status and who can move it, the assignee, the picture the housekeeper took if there is one, the note, the way to report a problem to maintenance, and the way to remove the room. The status change is the only filled button on the screen.

![One room on the housekeeping phone: status, assignee, note, the form that reports a problem to maintenance, and the remove action](screenshots/room-detail.png)

The same phones remove rooms. Open one and use `Remove this room`. If the other phone changed the room after this one last synced, the removal comes back as a decision with what changed and who changed it.

![The conflict card for a removal, showing what changed since the phone last synced](screenshots/delete-conflict.png)

The sync panel, below the rooms, is the receipt: every operation that left the phone with its id, and what the server did with it.

![The sync panel open: each operation with its id, and what the server did with it](screenshots/sync-panel.png)

## What is tested

```bash
npm test              # 98 tests, 0 failures, about a minute
npm run typecheck     # server and browser projects, no errors
```

| File | Covers |
| --- | --- |
| `test/sync.test.ts` | Field versions: different fields both land, the same field produces one change and one conflict, replays apply once, illegal status changes are refused, resolutions work and are refused when the field moved |
| `test/outbox.test.ts` | Two edits to one field collapse into one operation keeping the original base version, a dropped connection keeps the queue, the retry applies exactly once, a removal that never left the phone is taken back out of it, a removal the server took comes back as one restore, and a note written after the phone changes hands is in the new holder's name |
| `test/http.test.ts` | The same cases through the real server and routes, and the room list answering for a window of days, with a window that is not a day or that runs backwards refused |
| `test/two-devices.test.ts` | The demo end to end: two local copies, both offline, the same field, one lands, the other becomes a conflict with both values, the winner and its time, then `mine` and `theirs` both converge |
| `test/edge-cases.test.ts` | A phone back after a long time with three edits and two fields moved under it, two open conflicts on one item resolved one at a time, a held status change that the rules forbid, a decision against a field that moved again, a second stale write refreshing one conflict instead of piling up, a duplicate create refused, a field the kind does not carry refused, a conflict whose winning value is empty resolved either way, a phone with a wrong clock changing nothing about the order |
| `test/pagination.test.ts` | Paging through changes delivers every change once, in order, and the cursor continues where the last page stopped |
| `test/deletes.test.ts` | Removing a room takes it out of the list and leaves one tombstone, a removed room comes back with its notes and its versions as one more change, a restore that arrives twice writes nothing new, a restore for a room the server has never heard of is refused, a room removed and put back cannot be added again as a duplicate, a removal against a change made after it is held with what moved and who moved it, both decisions, a decision refused when the room moved again, removing twice, removing a room that does not exist, a write to a room that has been removed, and the room disappearing from the other phone |
| `test/history.test.ts` | A room's record of who changed what, newest first, including the first write, paging backwards without losing or repeating a change, a removed room keeping its history, the decisions filter, a room put back the same day keeping one record, the shift across every room with its counts and the newest change outside the window, and a 404 for a room that never existed |
| `test/sessions.test.ts` | The public demo gives each browser its own rooms, one visitor's note is not in another's, a pull carries only that visitor's changes, the board keeps the shared set, a session name that is not a plain name is refused, a visitor can put their own rooms back without touching another's, and a deployment that is not a public demo ignores the header |
| `test/days.test.ts` | A day later across months, leap days and the turn of a year, the day a phone is on does not move with the clock in either direction, only a plain day counts as a day, a phone left open past midnight follows the new date unless somebody picked a day, and the demo's day is the lodge's day rather than the server's |
| `test/duplicate-room.test.ts` | Two phones adding the same room at once leave one room, case and spacing do not make a new one, a ticket on the same room and the same room tomorrow are separate entries, and a room removed earlier can be added again |
| `test/readd.test.ts` | A room removed and put back the same day keeps one record, and a maintenance ticket on the same room number does not inherit the removal |
| `test/web.test.ts` | The app is served and nothing outside it is, the rooms are seeded once, a shared set left over from an older day is put on today's list while the older day stays, a reset restores them, the reset route only answers in a demo run |
| `test/rooms.test.ts` | The one rule for two rooms being the same room, the counts a phone shows for a day, only my rooms matching the way people type a name, and what a ticket's urgency is worth showing |
| `test/photos.test.ts` | A picture stored once and returned as bytes with its type, the same picture sent twice storing one copy, one over the cap refused before it is stored, only a jpeg or png on a room that exists accepted, a picture on a room of either kind and taken off again, priority still refused on a housekeeping room, and the queue uploading once while keeping a failed one for the next try |
| `test/removed.test.ts` | The list of rooms a phone can put back: newest first, nothing older than a week, thirty at most, and a removal with a timestamp the phone cannot read kept rather than lost |
| `test/waiting.test.ts` | The line that says what the phone still owes, at zero, at one, and with changes and pictures together |
| `test/limits.test.ts` | A set of demo rooms stopping at its ceiling, a removed room still holding its place in the count, the picture ceiling by number and by weight, and another set of rooms not being able to write to a room that is not theirs |
| `test/backoff.test.ts` | The wait after a failed sync doubling from two seconds to half a minute, and coming back into signal trying at once |
| `test/vercel.test.ts` | The deployed handler serving the app and the API from one router, applying a batch and reporting a conflict, having no reset route, migrating and seeding a fresh database before it answers, and saying what is missing rather than falling back to a file database |

Two of those tests found real bugs, both now fixed: a resolution could write a status the transition rules forbid, and a decision against a field that had moved again left a conflict nobody could ever resolve.

## What is not handled

- **Accounts and roles.** Who changed what is self-declared. A phone can say who is holding it, but the server takes the name the client sends: there is no login, no password and no check that the person holding the phone is who the phone says. Real use needs that, and a role check on what each person may do.
- **A write the server refuses.** A write is normally applied or held as a decision. A refusal is the server saying no outright: the room went on another phone, the status cannot move that way, the field is not one this kind of room carries. The phone says so in a sentence above the list ("Room 4: the room was removed on another phone. This phone now shows what the record has.") and reloads the room, because the value it had already written on its own copy was never accepted. A refusal for a write the service worker sent while the app was closed is in the sync panel rather than on that line: the app was not there to be told.
- **One picture per room.** A room or a ticket carries one, and putting a new one on replaces it. The replaced picture stays in the record and on the board's disk cache (which keeps the newest 200) for as long as the room does: a room's record shows the picture that was added, so those bytes are pointed at by the history and are kept on purpose. What is swept is the other case: a picture that arrived and never got a field pointing at it, because the phone died between the upload and the write. A picture older than a day that no field and no change mentions is deleted on startup.
- **Getting a room back later.** A room removed by mistake comes back from the Removed screen on the phone, or from the board for the days it shows, with its notes and its history. The phone keeps its list across reloads: the newest thirty removals and nothing older than a week. Past that, and on the board for a day more than one either side of the one on screen, there is no way back to a room.
- **Removing one field's history.** Field changes accumulate; nothing prunes them.
- **Background sync on every browser.** The queue is sent by the service worker when the browser has a connection again, with no tab open. That is the Background Sync API, which only Chromium browsers have: Chrome, Edge, Samsung Internet. On Safari and Firefox the queue goes when the app is next open. The browser also decides when to wake the worker, so it is not instant, and a phone whose browser has killed the worker waits for the next open.
- **Merging two edits of one long note.** That stays a conflict a person resolves, by design.
- **One timezone.** The demo seeds its rooms onto the lodge's day, in `TURNOVER_TZ` (Africa/Johannesburg by default), because the deployed function runs in UTC and at one in the morning UTC is still yesterday. A lodge in another timezone sets that variable. The phones use their own clock, so a phone set to the wrong timezone shows the wrong day.
- **A login on the board.** Anyone who can reach the board's address can settle a decision from it. The value on the form stops another site, or a stale tab, from posting one; it is not a login and does not say who is at the desk. The record names the desk from the config, so it says a decision was made from the board and not by which person. A board on a lodge's own network behind the router is the shape this fits.
- **Rate limits and abuse.** There is no login and no per-address rate limit. What there is: a body cap, at most 200 operations in one sync, a ceiling of 400 rooms, 120 pictures and 24 MB of pictures per set of rooms, and a picture can only be written to a room in the same set. That stops one set of rooms from filling the database, not a determined script from opening one visitor session after another. The local demo runs on a laptop and the deployed one is a public demo; nothing real belongs in it.

## The back office board (PHP)

The phones are for people moving around the lodge. The front desk also needs one screen that shows the whole property, and a manager wants that on a wall without a build step. `board/` is that: a server rendered status board on the same API, PHP 8 and nothing else. It asks the API for three days of rooms, the day on screen and the days either side, rather than for every room the lodge has ever had, because it refreshes every minute and a year of rooms would arrive every minute with it. The rooms and the decisions are asked for together rather than one after the other, so a slow API costs the board one wait instead of two: measured against an API answering in four seconds, a page took eight seconds to draw and takes four now.

![The back office board: the day stepper with a date field and a box for adding a room, the decision waiting with both notes and the two buttons that settle it, then who is holding what, then every room grouped by state, dirty first](screenshots/board.png)

### Running it

```bash
cd board
cp config.php.example config.php   # api, title, refresh seconds, timezone
php -S 0.0.0.0:8080                # any host with PHP 8: shared hosting, a Pi, a laptop
```

Point the web root at `board/` and that is the whole install. `TURNOVER_API` in the environment overrides the config for a quick check. `desk` in the config is the name a decision settled from the board is written under, so a room's record says the desk settled it rather than naming a phone that was not there. The board needs its `cache/` directory writable: that is where the last good board, the photo cache and the form value live.

Which rooms it reads: the board shows the shared set, the rooms the seed put there. The example config points at `npm run demo` on your machine, where the board and the phones move together. The public demo at `turnover-alpha.vercel.app` gives each visitor their own copy of the rooms, so a board pointed at that link shows the seeded rooms and will not follow what a visitor does on their phone.

### What it shows

- **Conflicts first, when there are any.** Each one reads as a sentence: which room, which field, what was written, what the server holds, who wrote it, and how long the decision has been waiting ("Waiting since 08:16, 4h ago"). A removal reads as a removal, and says how long that has waited too. Every open decision is on the board whatever day its room belongs to, and one about another day's room says which day, because a decision raised about Friday's rooms is still waiting on Monday and the board is the screen that is always on.
- **Adding a room, from the desk.** A booking arrives at the front desk, so the desk puts the room on the board: a name and the day on screen, and it goes in through the same route the phones use, which is why the phones pick it up at their next sync and why the record says who added it. A room already on that day's list is refused with a sentence rather than added twice.
- **Settling one, from the screen it is on.** Under each decision sit two buttons, "Use what Nomsa wrote" and "Keep what the room already says", and the room follows at once. The person holding the phone may have gone home, and walking to a phone to answer a question the board is already showing is how a room stays dirty. The page answers with a redirect carrying a short code, so a refresh cannot settle the same decision twice, and the sentence it says back is written by the board rather than passed through the address bar. Whichever way it is settled, the phones hear about it: keeping the room's value writes the change that puts the phone which wrote the other one right, and a phone that wrote into a decision stops showing its own value as though it had landed. A form that came from another site, or from a tab left open since the last restart, is refused and nothing is settled. A refusal from the API is said plainly: the decision was already settled, the room moved again while the page was open, the rules for that room do not allow the change, or the server did not answer.
- **A ticket's urgency, on the list and on the ticket.** An urgent ticket carries a badge on its row, so the front desk can see it without opening every one, and the urgency can be changed on the ticket itself rather than only chosen when it was written. A low one is marked quietly; a normal one is not marked at all.
- **Reporting a problem**, from either phone. Whoever finds the broken thing writes it on the room in front of them, picks low, normal or urgent, adds a picture if it helps, and the phone writes a maintenance ticket on that room. The housekeeper is usually the one standing in the room, so making her walk to the desk to say it is how a tap stays dripping until the afternoon. She gets a line back saying it was reported, and the ticket's own badge says whether it has reached the server yet.
- **A shared phone says who is holding it.** Small lodges hand one phone around, so the phone asks: the name at the top is the name in the record for whatever happens next, and it is remembered across a reload. Nomsa's morning stays hers when Lerato takes over after lunch.
- **Only my rooms**, on a phone that belongs to somebody: the housekeeping phone is Nomsa's, so it offers All 7 and Mine 3 above the list, and Mine follows whoever is holding the phone. The counts follow the filter, and it opens on All every time, because a phone that hides work by default is how a room gets missed.
- **How much is left, and the way to those rooms**, on the phone, under the day's title: the counts, worst state first, as buttons. Twenty rooms sorted by number say nothing at a glance about how much work is still there, and somebody about to walk the property wants the dirty rooms rather than all twenty, so tapping Dirty 3 leaves those three on the list and tapping it again puts the rest back. The counts follow the All and Mine switch, and the filter goes when the day or the switch changes, because a filter somebody forgot about is how a room gets missed.
- **What the phone still owes, in one line.** The bar at the top counts changes and pictures together: "Offline. 1 change and 1 picture waiting." A photograph taken with no signal is not a field write, it has its own queue, and it used to be invisible in the one line that is supposed to tell the truth about what has not gone yet. The sync panel lists it too, as a row of its own, and a picture field reads as "picture: added" rather than as an id. A picture the server refuses outright, because the room was removed on another phone or the file is not one it will store, comes off the queue and says so in the panel; a picture that failed because there was no signal stays and goes on the next try. Before that, a refused picture stayed in the queue for ever and the bar went on saying one picture was waiting, with nothing to say why.
- **The queue goes out with the app closed.** A note written in a corridor does not wait for somebody to open the app again: the service worker sends it when the browser has a connection, using the same operation ids, so it lands exactly once. The phone's own copy is loaded first, so the answer from the server is reconciled against it rather than against nothing.
- **The app itself, on the phone.** A service worker keeps the page and the code it is made of on the device, network first so an online phone always gets the deployed build and the copy is only ever used when there is no network. A phone that reloads in a corridor comes back with its rooms and its queue; a note written there lands on the next sync. Nothing under the API is cached: the rooms have one copy on the device and a second, staler one in the cache would be a lie.
- **One day at a time.** The phone works a day: Today and Tomorrow sit at the top of the list, the rooms below are that day's, and a room added there belongs to the day being worked. A day with nothing booked in says so and offers the same Add a room line, which is what a manager planning tomorrow needs. The board shows one day too, with the day before and the day after either side of it, so a room booked in for tomorrow does not turn up in tonight's list. A phone left open across midnight moves itself on to the new date, unless somebody has picked a day by hand, in which case it stays where they put it.
- **What the day before did not finish**, when there is anything: "Room 8 was not finished on 1 January. Show that day." The phone only says it on today, because that is the morning question; the link takes the phone to that day so the room can be finished or moved on. The board says the same thing on its own day, from the same rule. A room belongs to its day, so one nobody got to does not follow itself forward, and the first thing a manager needs in the morning is that it is still there.
- **A room's history**, one click from its row: every change, who made it and when, with Show earlier for a long record. A change that added a picture carries the picture, so "added a picture" can be checked without opening a phone. It works for a room that has been removed, and for a room that was removed and put back the same day: the record carries on instead of starting again, because the phone sends a new id for it.
- **A day's record**, and the rolling window beside it: `shift.php?day=2026-12-30` shows everything that happened that day from midnight to midnight, with the days either side and a link back to the last twelve hours. With rooms belonging to days, "this shift" and "this day" are different questions and the board answers both.
- **The shift**: every change in the last twelve hours across the whole property, newest first, with a count of what happened. A link on each room jumps to that room's record, and the page walks back or forward a window at a time. A quiet window says when the property was last touched and offers to show that shift, and a day that has not started yet says that rather than saying nothing changed on it, which reads as a board that has lost tomorrow's rooms. Both views have a decisions and removals filter for when the note edits are noise, and it means what it says: a decision the desk settled and a room that was removed, not every status move. A change carries why it happened, so the filter can ask for that rather than guessing from the field. A room put back reads as put back rather than as a removal, and the count says so: one removal and one room put back, not two removals.
- **What somebody removed from this day, and the way back.** A room taken off the list by mistake is the desk's problem as much as the phone's, and the board is the screen that is always on, so the removals for the day on screen sit under the rooms with a Put it back button. It goes in through the same sync route a phone uses, so the record says the desk put it back and every phone picks the room up at its next pull. The section is quiet on purpose: it is not work waiting, it is a mistake somebody may want to undo.
- **Every room, grouped by state, worst first.** Dirty, then cleaning, ready, inspected, then the maintenance states. Each row is the room, who has it, the note, and how long ago it was last moved ("3h ago"), so a room left dirty since the morning stands out from one marked a minute ago. Who moved it and the exact time are in the tooltip rather than in the row, because the column beside it already names who has the room. A ticket marked urgent carries that beside the room number in clay, so the hot water that is out does not look like the loose towel rail; a normal ticket says nothing, because normal is what a ticket is unless somebody says otherwise. A room number that is on both lists that day (the room is dirty and the air conditioner is broken) carries the list it is on, because the same number twice with nothing to tell the rows apart reads as a mistake. The phone keeps one list but says on every card which list the row is from, and a housekeeping phone only moves housekeeping states while the front desk moves tickets.
- **A picture on the room itself.** A housekeeper who sees a stain photographs it from the room and the picture goes with the room, not on a ticket somebody has to raise first. It is shrunk on the phone before it leaves, queued like everything else so it works with no signal, and it is a field like any other: replace it, take it off, and the board and the other phone follow on the next sync. The board shows it as a thumbnail on the room's row.
- **A ticket's picture**, on its row: a maintenance ticket can carry a photo from the phone, and the board shows it as a thumbnail that opens full size in a new tab. The picture is fetched through `photo.php`, which keeps it on disk after the first look, so a screen refreshing every minute does not pull it again; the cache keeps the newest 200 pictures and drops the oldest, because it sits on whatever box runs the board and nothing else was going to empty it. A photo id that is not a uuid never reaches the page.
- **A summary line** the person walking past can read: "6 rooms. 3 dirty. 1 being cleaned. 1 needs a decision."
- **Who is holding what**, under it: "Nomsa 3, Lerato 2, unassigned 1, plus 3 tickets". That is the handover question, and it was the one thing the board could not answer while it only counted states. Tickets are counted apart from the rooms, because a dripping tap is not a room with nobody on it, and the unassigned number is the one somebody chases.
- **It refreshes itself** every 60 seconds with a meta refresh, so a screen left on shows the current board with no JavaScript and no tab left open.
- **It prints as a list**, not as a web page: the links and the footer go, the colours go, a room row is never split across two pages, and the sheet carries its own date instead of saying Today. Somebody printing the morning list gets the list.

### When the API is down

- It keeps the last board that was true in `board/cache/` and shows it with a banner saying when it was captured and how long ago that was ("as it stood 3h ago, at 07:32"), so a board left on a wall overnight cannot pass for this morning's. A screen on the wall goes stale rather than blank.
- With no cached board it answers 503 with a plain page: the server is not answering, nothing here is a guess, it will fill in by itself. It does not invent rooms or show zeros that look like real counts.
- The reason is printed in small type at the bottom for whoever maintains the host.

### What is tested

```bash
php board/tests/run.php
```

197 checks, no framework: the counts, the group order, the conflict sentence for a field and for a removal, that a room name or note from the API cannot inject markup, the history page for a room including its removal and its Show earlier link, the board showing one day and not another, stepping a day either way, a whole day of the record with its own stepper, who is holding rooms with the unassigned last and tickets counted apart, a room number on two lists labelled on both rows and an ordinary board labelled on none, how long a room has been waiting in minutes, hours and days, an urgent ticket flagged and a normal one left plain, a ticket's picture shown as a link to the picture and the same picture in the room's record, the rooms the day before did not finish named and counted, a printed sheet carrying its own date, and the photo cache keeping the newest pictures and dropping the oldest, and the URL the board asks the API for, a decision that has been waiting saying how long and a photo id that is not a uuid refused before it reaches the page, the shift page with its counts, room links and window links, and an empty shift saying when the property was last touched, the stale page and the no-cache page, the cache round trip, and the API client against the deployed API plus a dead port.

### What it cannot do

- **It only reads.** No resolving a conflict, no moving a status, no editing a note. Those stay on the phones, which carry the version numbers a write needs.
- **No login.** Anyone who can reach the URL sees the board. It belongs on a private network or behind the host's basic auth.
- **One lodge per install.** There is no selector for several properties.
- **The cache is per server.** Two web servers behind a load balancer would each keep their own last board.

## The end-of-shift report (Python)

The phones show a housekeeper what to do next. Nobody can see the shift as a whole from a phone, so `report/` is a scheduled job that reads the same API at the end of a shift and writes the handoff a manager needs: what changed today and who changed it, which conflicts are still unresolved, which rooms are still dirty after checkout and how long they have been that way, and which rooms were removed.

It is built to run on its own, not to be watched:

```bash
cp report/config.example.json report/config.json   # set api, checkout time and the report path
npm run report                                     # writes report/out/shift.md
```

- **Exit status is the contract.** `0` the report was written or there was nothing to say, `1` the report was written and something in it needs a person, `2` no report could be built because the config was wrong or the API did not answer.
- **It stays quiet when there is nothing to say.** A shift with no changes, no open conflicts and no overdue rooms writes no file and prints one line.
- **It never guesses.** If the API does not answer, it says so and exits `2` rather than writing a report from half the data.
- **Sending is off until somebody turns it on.** `email.enabled` is `false` in the example config. With it off, `--send` prints that nothing was sent; with it on, the handoff goes out over SMTP with the subject the job's headline uses, and the credentials come from the environment variables the config names.

### Running it on a schedule

`report/deploy/` holds both routes:

- `turnover-report.service` and `turnover-report.timer`: a systemd timer at 15:00 and 19:00, `Persistent=true` so a missed run catches up after a reboot.
- `crontab.example`: the same two runs as a cron line, for a host without systemd.

Both call `python3 -m turnover_report.cli --config /etc/turnover/report.json --quiet --send`. The unit treats exit status `1` as success: the job did its work, and the thing that needs a person is in the report.

### What is tested

```bash
npm run report:test     # 24 tests, no dependencies beyond the standard library
```

`report/tests/test_report.py` pins the rules: only today's changes, a conflict needs a person, a removal conflict reads as a removal, a dirty room is overdue only after checkout and carries the time it went dirty, a room an earlier day left unfinished is named once with its day instead of being overdue every day after, a maintenance ticket is never overdue, a tombstone becomes one removal line and its old writes are dropped, a room removed and put back in the same shift says so instead of reading as gone, and an urgent ticket that is still open is named at handover and counted as something needing a person. `report/tests/test_cli.py` runs the job against a fake API: a shift with changes writes the file and exits `0`, an open conflict exits `1`, a quiet shift writes nothing, an unreachable API exits `2` with no file, sending is off by default, and sending switched on sends exactly one message. `report/tests/test_render.py` pins what the handoff says about an overdue room: the time it went dirty and how long ago that was, in minutes, hours or days, without saying the same thing twice.

## Where the code is

| Path | What |
| --- | --- |
| `src/sync/` | Applying a batch, recording conflicts, pulling changes, resolving |
| `src/outbox/` | The queue, the operation ids, the phone's local copy |
| `src/domain/` | The rules with no transport in them: fields and the status moves that are legal, days, the one rule for two rooms being the same room, the rooms a phone can put back, what it still owes, and the demo's ceilings |
| `src/browser/` | The app: screens, IndexedDB stores, HTTP client |
| `public/` | The page, its stylesheet, and the service worker that keeps both on the phone. `public/js` is built from `src` by `npm run build:web` |
| `migrations/` | Plain SQL |
| `test/` | Everything above |
| `scripts/` | The script that makes the README pictures by driving the app |
| `api/` | The deployed function's entry: the same router as the server, without the demo's reset route |
| `report/` | The Python end-of-shift job: API client, the report rules, rendering, the CLI, its tests and the scheduler files |
| `board/` | The PHP back office board: one entry file, the API client, the renderer, its stylesheet, its tests and the font it ships with |

## How it is deployed

`vercel.json` sets `framework` to `null` so Vercel does not claim `src/server.ts` as a function, builds the browser bundle and the server, and rewrites every path to `api/index.js`. That entry is thin: it memoises a bootstrap that migrates the database and seeds the rooms once, then hands each request to the same router the local server uses. The compiled server and the SQL migrations are emitted under `api/`, because that is the only directory the deployed function carries.

## Data

The rooms, names and notes are fictional and written for the demo. No client data is in this repository, and nothing here connects to a live property system. The shape of the app comes from work on a booking and operations platform for KwaNomzi Boutique Lodge; no code or data from that work is here.
