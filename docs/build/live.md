# Live documents

A module can serve a collaborative document over a WebSocket with the room engine in `server/src/lib/live`.
Docs pages and Drive files both run on it.
This page lists what a module writes, what the engine does for it, and the rules that are not in the types.

## What the engine does

- One `Room` per document id, kept in memory while it is in use and evicted after `IDLE_EVICT` (60 s) idle.
- One load per room. Every open waits on the same load. An open that gives up leaves it running for the others,
  and the last one to leave cancels it. A failed load answers its waiters and new opens for 1 s.
- The y-protocols sync and awareness frames, fanned out to every peer of the room.
- Writes queued and stored in batches through the module's store, then acknowledged to `?ack=1` sockets.
- Compaction every `COMPACT_EVERY` (200) stored updates.
- Large work off the event loop.
  A document past `OFFLOAD_BYTES` (64 KiB) is folded, checked and applied in the blocking pool.
  The pieces come back in steps, with the event loop free between them.
- The sockets of a module, their caps, and a sweep every 30 s that re-checks each one.
  A credential that is gone closes 4401, lost access closes 4403, and another level closes 4409.

## What a module writes

### 1. A store

A store implements `RoomStore` (`lib/live/room.ts`) over two tables of the module, an update log and a snapshot.

| Member | What it does |
|---|---|
| `KIND` | The entity in errors and logs, such as `page` or `file`. |
| `DELETED` | The close reason peers get when the document is deleted. |
| `MAX_STATE_BYTES` | The largest compacted document an inserting update may leave, or `null`. |
| `TABLE_SPANS` | `true` refuses new updates with a table cell span out of range. Most stores use `false`. |
| `load(id, within, signal)` | Returns the snapshot and the updates after it, oldest first. |
| `appendBatch(id, rows)` | Stores `[update, author]` rows in one round trip and returns the highest seq. |
| `compact(id, upto, state)` | Replaces the log up to `upto` with `state` and returns how many updates went. |
| `onUpdate(room)` | Runs after durable updates land, at most once per 2 s per room plus one trailing call. |
| `onRefused?(id, author, kind, bytes)` | Optional. Hears a peer message that was refused. |

Rules the types do not show:

- `load` must honour `within` and `signal`.
  Bound each statement by `within` (a statement timeout) and cancel it on `signal`.
  An open that gave up then frees its connection too.
- `appendBatch` throws `OmzError.notFound` when the document is gone.
  The room then closes for good and drops what it queued.
- Read large values in pieces (`server/src/db/pieces.ts`).
  A multi-MiB `bytea` read in one message stalls the event loop.

`MemStore` in `server/src/modules/docs/room/tests/engine.test.ts` is a complete store in memory.
Start from it in tests.

### 2. The rooms and the sockets

Keep one `LiveSockets` per server state in an `AppState` extension, and make its `Rooms` on first use:

```ts
const LIVE_KEY = Symbol("notes.live");

export function live(state: AppState): Live {
  return state.extension(LIVE_KEY, () => new Live());
}

export function rooms(state: AppState): Rooms<NotesStore> {
  const l = live(state);
  return l.roomsIfMade() ?? l.roomsOr(() => Rooms.new(new NotesStore(state.db())));
}
```

`Live` extends `LiveSockets` with the module's `LiveKind`.
The kind names a logger, the socket caps per person and per document, and the module's `rooms`.
It also says whether a level writes, and `recheck` answers the level a socket has now.
See `DOCS` in `server/src/modules/docs/live.ts`.

### 3. The upgrade route

`GET /api/v1/<module>/<things>/{id}/live` runs these steps, in this order.
`upgrade` in `server/src/modules/docs/live.ts` is the reference.

1. Read the actor and `live(st).accessMark()` before any access check.
   A change after the mark is checked again when the socket registers.
2. Check the origin.
   A session cookie works only from the server's own origin; `Authorization: Bearer` works from anywhere.
   The caller's principals can be read beside this check.
3. Check access and take the caller's level. Refuse a request that is not a WebSocket handshake.
4. `await room.read(signal)` loads the room. Answer the room's held reason if it has one.
5. Build the `LivePeer` and call `accept` from `lib/live/server.ts`.
   It registers the socket first and re-checks access if it moved since the mark.
   Then the socket joins the room.

### 4. Access and delete hooks

The engine cannot see the module's access rules or its deletes. The module calls these:

| When | Call |
|---|---|
| Access to documents changed (a share, a role, a move) | `accessChanged(st, live, ids, wait, signal)` |
| A person's principals or sessions changed | `recheckPeople(st, live, people, signal)` |
| A document went to the trash | `documentsGone(live, ids, wait)`: stop writes, store the queue, close 4404 |
| A document was deleted for good | `documentsDeleted(live, ids)`: close the room and drop its queue |

A module that skips the delete hooks leaves a writer retrying against a deleted row.

### 5. Stopping

On shutdown, each module flushes its rooms (`flushAll`) before the sockets close, then calls `closeAll`.
Peers hear their final count first.
The stop goes into `server/src/server/serve.ts` by hand, beside Docs and Drive.
A module whose store may still write while the database pool closes also registers `db.beforeClose`, as Docs does.

## The blocking pool

The engine's pool tasks (`fold`, `prescan`, `admit`, `record`, `transact`) are pure Yjs work that every room kind
shares.
They run under the `docs.` prefix (`POOL` in `lib/live/work.ts`).
The Docs module registers them in `server/src/blocking-tasks.ts`, so a new module needs nothing more.

## Tests

- Engine behaviour: `server/src/modules/docs/room/tests/engine.test.ts` (loads, compaction, races).
- Sockets and close codes: `server/src/modules/docs/room/ws.test.ts`.
- Large documents: `server/src/modules/docs/offload_pg_tests.test.ts`.
  No step on a 4 MiB page may stall the event loop for 50 ms.
- Run single files under the gate's runner, and never add a test timeout in code.
