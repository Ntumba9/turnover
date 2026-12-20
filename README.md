# Turnover

Offline-first housekeeping and maintenance for small lodges.

A housekeeper marks a room clean in a corridor with no signal. At the same moment the front desk adds a note to that same room. When the phones find signal again, both changes land. The one case that cannot be merged is shown to a person, with both values, instead of one of them being overwritten in silence.

It is a sync engine with the phone app on top: a housekeeping phone and a front desk phone, each with its own local copy of the rooms, each able to work with no signal at all.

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

1. A write goes to the phone's own copy of the data and into an outbox. Nothing waits for the network.
2. When there is signal, the outbox is sent as one batch. Every operation carries the version of the field it was based on.
3. The server applies a change only if that field still sits at that version. If it moved, the change becomes a conflict row holding both values.
4. The server returns every change since the phone's cursor, so both phones end up on the same data.

## The app

Open the page in two tabs. Each tab is a phone with its own database, its own outbox and its own switch for cutting sync, so the two tabs share nothing but the server.

| Screen | What it is for |
| --- | --- |
| Housekeeping phone | The rooms for today, one tap from dirty to cleaning to ready to inspected, plus the note for the next person |
| Front desk phone | The same rooms from the desk's side: notes, who a room is assigned to, and a maintenance ticket raised against a room |
| Conflict card | Both values for one field, who wrote each one and when, with `Keep mine` and `Use theirs` |
| Sync panel | What is waiting on this phone, and what the server did with everything it has already been sent |

The phones write to IndexedDB and to the outbox, and nothing waits for the network. The engine is shared code: the browser imports the same `Outbox`, `LocalStore` and field rules the tests run against, compiled from `src/` by `npm run build:web`. Only the storage changes, from a map in memory to IndexedDB, and that is the one interface the engine already had.

### The two tab demo

```bash
npm install
npm run demo          # builds the browser bundle, seeds the rooms, serves on http://localhost:4000
```

1. Open `http://localhost:4000` and use the two buttons: one tab for the housekeeping phone, one for the front desk.
2. Turn sync off in both tabs. That is the corridor with no signal.
3. Open Room 4 in both and write a note. Both notes are on their own phone and nowhere else.
4. Turn sync back on in the housekeeping tab. Its note lands.
5. Turn sync on in the front desk tab. Its note comes back as a conflict card: the note that landed, who wrote it, when, and the note that did not.
6. Decide. `Keep mine` writes the front desk note as the next version and both phones pull it. `Use theirs` closes the conflict and keeps what the server holds.

`Reset the demo data` on the front page puts the seeded rooms back. It exists only when the service was started with `TURNOVER_DEMO=1`, which `npm run demo` does.

## The decisions

**The server decides, the phone does not.** Every accepted value comes from the server, with a version the server assigned. A phone can work alone for hours, but it cannot declare itself correct.

**Versions belong to fields, not records.** `status`, `assignee`, `priority` and `note` each have their own version. Two people editing different fields both land and nobody is interrupted. Two people editing the same field from the same version produce exactly one conflict, on that field, and the rest of the record still merges. One version for the whole record would throw away the housekeeper's note because someone else changed the status.

**Operation ids make a retry safe.** The id is generated on the phone and is the primary key of the `operation` table. If a connection drops after the server commits but before the phone hears back, the retry finds the stored result and returns it unchanged. The change is applied once. The same property means two edits to one field before a flush can collapse into a single operation that keeps the original base version.

**A conflict is data, not a dialog that steals the screen.** The losing value, the winning value, who wrote the winning value and when are stored in `conflict`. One open conflict per field. Nothing blocks the person mid shift; the field is marked and waits.

**Device clocks are not trusted for ordering.** The server's version counter and its own timestamps decide what happened first. A phone that has been offline for a day has a clock that drifted, so its `clientTs` is stored as a hint and never used to resolve anything.

**Status changes are checked against the kind of item.** `dirty` cannot jump to `inspected`; `open` cannot jump to `done` without passing through work. A change that breaks the rule is rejected and writes nothing.

## Data model

| Table | Holds |
| --- | --- |
| `work_item` | id, kind (housekeeping or maintenance), room, service date |
| `work_item_field` | one row per field: value, version, last writer |
| `change` | every applied field change, in order, with a cursor for phones |
| `operation` | every operation received, keyed by the phone's operation id, with its stored result |
| `conflict` | one field, both values, base and current version, resolution |

## API

All routes return JSON.

`POST /sync`

```json
{
  "deviceId": "phone-housekeeping",
  "actor": "Nomsa",
  "cursor": 0,
  "ops": [
    { "type": "set", "opId": "uuid", "itemId": "uuid", "field": "status", "value": "cleaning", "baseRev": 1 }
  ]
}
```

Response, one result per operation plus everything changed since the cursor:

```json
{
  "results": [
    { "opId": "uuid", "status": "applied", "itemId": "uuid", "revs": { "status": 2 }, "seq": 4 }
  ],
  "changes": [
    { "seq": 4, "itemId": "uuid", "field": "status", "value": "cleaning", "rev": 2, "actor": "Nomsa", "deviceId": "phone-housekeeping", "at": "2026-12-20T14:05:35.086Z" }
  ],
  "cursor": 4,
  "hasMore": false
}
```

A conflicting operation returns the other side instead of a version:

```json
{ "opId": "uuid", "status": "conflict", "itemId": "uuid", "field": "status",
  "conflictId": "uuid", "yours": "ready", "theirs": "cleaning",
  "theirsRev": 2, "theirsActor": "Nomsa", "theirsAt": "2026-12-20T14:05:35.086Z" }
```

A rejected operation returns `{ "status": "rejected", "reason": "..." }`. Nothing was written.

Other routes:

| Route | Purpose |
| --- | --- |
| `GET /changes?cursor=&limit=` | Pull changes without pushing |
| `GET /items` | Every work item with its fields and versions |
| `GET /items/:id` | One work item |
| `GET /conflicts?open=false` | Open conflicts, or all of them |
| `POST /conflicts/:id/resolve` | `{ "resolution": "mine" or "theirs", "actor": "...", "deviceId": "..." }` |
| `GET /health` | Liveness |

Taking `mine` writes the value as a new change, and only while the field still sits at the version the conflict recorded. If it moved again the request is refused with `409` and the client reloads, rather than overwriting a change the person has not seen.

## Running it

```bash
npm install
npm run migrate
npm run dev          # http://localhost:4000, builds the browser bundle first
```

With no configuration the service runs on PGlite, the Postgres engine compiled to WebAssembly, kept in `data/pglite`. That keeps a local run to one command and no database install.

Against a real server, set the connection string:

```bash
DATABASE_URL=postgres://user:pass@localhost:5432/turnover npm run dev
```

`src/db/pg.ts` and `src/db/pglite.ts` implement the same small interface, and every query is ordinary Postgres.

```bash
npm run typecheck
npm test
```

## What the tests prove

`test/sync.test.ts`

- Two edits to different fields both land, and neither person is interrupted.
- Two edits to the same field produce one applied change and one conflict carrying both values, while the record keeps the winning value.
- A replayed operation returns the same result, adds no change row and does not move the version.
- An illegal status change is rejected and changes nothing.
- Resolving a conflict with `mine` writes the value and closes the conflict.
- A resolution is refused when the field moved again after the conflict.

`test/outbox.test.ts`

- Two edits to one field before a flush collapse into one operation that keeps the original base version.
- A dropped connection keeps the queue, and the retry applies exactly once.

`test/http.test.ts`

- The same two cases over HTTP, through the real server and routes.

`test/two-devices.test.ts`

- The demo, driven the way the app drives it: two phones with two local copies, both offline, the same field edited on both. The first to reconnect lands, the second gets a conflict carrying both values, the winner and its time. Resolving with mine writes the next version and both phones converge on it. Resolving with theirs keeps what the server holds.
- A status change that breaks the rule is refused with the reason, and the record is untouched.

`test/web.test.ts`

- The app is served from the repository, and a path outside it is not.
- The demo rooms are seeded once, a reset puts the same rooms back, and the reset route answers only in a demo run.

## What is not built yet

- Accounts, passwords and roles. Who changed what is self-declared, and the server takes the name the client sends.
- Photos. Damage reports need them, and they need their own upload queue.
- Hard deletes, and conflicts between two people deleting the same item.
- Background sync while the app is closed.
- Merging two edits of the same long note. That stays a conflict a person resolves.

## Data

The rooms in the seed data are fictional, and the notes in the demo are written for it. No client data is in this repository, and nothing here connects to a live property system. The shape of the app comes from work on a booking and operations platform for KwaNomzi Boutique Lodge; no code or data from that work is here.
