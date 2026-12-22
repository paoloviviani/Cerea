# The event bus (ADR 0160, step 1)

`src/lib/server/bus/`: doorbells between chat processes over Valkey pub/sub.
Read the ADR for the whole plan; this page is what step 1 built.

- **A doorbell says "look now" and carries nothing of record.** The message is
  the sender's id only. Mongo stays the record and the replay source;
  `Last-Event-ID` replay is unchanged. No change streams (MongoDB 4.4 works).
- **`getBus()`** connects when `CHAT_VALKEY_URL` is set (the kit sets it,
  database 1: it separates KEYS from the gateway's db 0; pub/sub ignores the db
  number, so the `cerea:bus:` channel prefix is what separates channels), and is
  in-process otherwise. `bus.publish(channel)` rings this
  process's subscribers and, with Valkey up, the others. Nothing throws into a
  caller; a connection that fails reconnects with backoff (100 ms doubling to
  5 s, jittered) and logs once per outage. The subscriber connection does not
  auto-resubscribe: the Bus re-subscribes its live channels on each "up" (so a
  channel unsubscribed during an outage stays gone), publishes time out after
  1 s, and an idle subscriber is PINGed every 15 s and dropped if it is silent.
- **Channels** (`bus/channels.ts`): `abort` (the stop route), `turn:<conv>:<msg>`
  (the writer after an insert, and every turn-state change), `live:u:<userId>` /
  `live:s:<sessionId>` (a generation began or ended, a turn-state change: one
  doorbell per owner, so a feed wakes for its own user only) and `live:any` (a
  change that cannot name its owner, such as the reaper: every feed wakes),
  `app-sign-in:ended:<id>` (an app's sign-in ended, `appSignIn/ended.ts`).
  A live feed sweeps at most once a second on doorbells and closes after 4 s
  with nothing running (time, not ticks).
- **Safety poll** (`POLL_MS`, code constants): aborts 500 ms down / 5 s up (the
  abort row is only visible for 90 s, so this is the one that must stay short),
  turn tail 250 ms / 2 s, live feed 2 s / 10 s. The interval is read each time
  a reader waits, and the bus calls every listener when Valkey goes up or down,
  so a reader drains once after a reconnect and drops to the short poll at once
  when the connection is lost.
- **`CHAT_REPLICAS` above 1 and no live Valkey** fails `/healthcheck` (503). One
  replica never fails on Valkey.
- **Specs:** `bus/fakeTransport.ts` is an in-memory Valkey (several transports on
  one hub behave like processes). `valkeyTransport.integration.spec.ts` runs
  against a real server (docker `valkey/valkey:8-alpine`, else a `valkey-server`
  or `redis-server` binary on PATH, else it says it did not run).
- **Not moved yet** (later steps of the ADR): the in-memory registries (machine
  links, terminal tickets, relay views, rate limits). The single-replica limit
  stays.
