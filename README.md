# Turnover

Offline-first housekeeping and maintenance for small lodges.

A housekeeper marks a room clean in a corridor with no signal. At the same moment the front desk adds a note to that same room. When the phones find signal again, both changes land. The one case that cannot be merged is shown to a person, with both values, instead of one of them being overwritten in silence.

This repository is the sync engine. There is no user interface yet.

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
npm run dev          # http://localhost:4000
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

## What is not built yet

- The phone app. The engine and the outbox exist; the screens, the IndexedDB store and the two tab demo do not.
- Accounts, passwords and roles. Who changed what is self-declared, and the server takes the name the client sends.
- Photos. Damage reports need them, and they need their own upload queue.
- Hard deletes, and conflicts between two people deleting the same item.
- Background sync while the app is closed.
- Merging two edits of the same long note. That stays a conflict a person resolves.

## Data

The rooms in the seed data are fictional. No client data is in this repository, and nothing here connects to a live property system.
