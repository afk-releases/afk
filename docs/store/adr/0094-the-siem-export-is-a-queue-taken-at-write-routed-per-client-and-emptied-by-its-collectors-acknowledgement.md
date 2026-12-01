<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0094 The SIEM export is a queue taken at write, routed per client, and emptied by its collector's acknowledgement" (f9cc36d7-0a0b-4186-9b8d-7e6d2c0d41c7); change it there. -->

# 0094 The SIEM export is a queue taken at write, routed per client, and emptied by its collector's acknowledgement

**Accepted**, AFK-1061, 19 Oct 2026. Settled with AFK-1033, the exploration that drew it, and AFK-870's constraints for data leaving afk. How each record and field reads is [The SIEM export](../architecture/the-siem-export.md).

## The decision

**afk exports its record to an installation's SIEM as OpenTelemetry log records over OTLP/HTTP (JSON).** Each record goes to a collector a *sink* names, and the OpenTelemetry Collector can forward to any SIEM. Records are taken as they are written, into one queue table, `siem_outbox`. A sender on the leader routes each row to the sinks that take it, then sends each sink's rows in order. It deletes rows once that sink's collector acknowledges them.

- **Sinks are per client, plus one at All clients.**
  - A client's sink (`siem_export:client:<id>`) carries only that client's records.
  - The All-clients sink (`siem_export:all`) carries the records that belong to no client: sign-ins, and decisions at All clients. It carries clients' records too, but only where the installation serves a single client, counted as clients with a product.
  - A hub is shared, and each client is kept apart (AFK-870). An enterprise's own installation usually has one client, so its All-clients sink carries everything.
- **Off by default, and off means nothing is written.** Every writer's statement carries `SIEM_ON`, an `EXISTS` over the sinks' settings keys, seeking on `settings`' primary key. So an installation that never turns the export on pays one index probe per write and stores nothing. A sink switched on sends from that moment, never the past.
- **Taken at write, never by scanning `session_events`** ([ADR 0048](0048-the-server-never-scans-session-events-and-the-store-refuses-a-statement-that-would.md)).
  - A session event's row is a pointer to the event's primary key, `(seq, created_at)`, queued by a CTE in the same statement as the event (`appendSessionEvent`, `appendRunnerDelivery`). Stream deltas are never queued ([ADR 0047](0047-a-stream-delta-is-deleted-once-its-message-lands.md)).
  - The sender reads the events by their keys, which is a seek on each month's primary key.
  - Every other record is copied as it is written: an audit decision (`recordDecision`), a landing as it ends, a delivery's change of state, a declared tool's call once it ends, a gateway request, and a sign-in the hub has not seen before.
- **Redacted as it leaves, with the current rules.** Every record, body and attributes, goes through `redactValue` with `currentRules()`, exactly as a read of the record is redacted (AFK-994). The queue holds no transcript, only pointers. The rest is records of acts, and the history roles can't read the table (`history-grants.sql`, withheld).
- **The queue is the cursor.** Each sink's rows are sent in queue order, oldest first. Within a session that is the order the session wrote them, since a session's event inserts are serialised by its advisory lock. A row is deleted once the collector answers 2xx, so delivery is at least once.
  - A cursor over a sequence would skip a row whose transaction committed after a later one. Deleting rows on acknowledgement can't skip anything.
  - Each sink is sent independently, and backs off to a minute while its collector fails, so one dead collector holds up nobody else's.
- **The line never waits on it.** The sender runs on its own timer on the leader. A writer's cost is the one extra insert, and a queue insert never throws into its writer (`siemQueue`).
- **What can't be retried isn't.**
  - A batch the collector refuses as malformed (400, which OTLP says not to retry) is dropped and counted.
  - Any other answer, or none, keeps the rows. There's no cap: a long outage grows the queue, and Settings says it is behind once the oldest row has waited 5 minutes.
  - An event that record retention dropped before it was sent is counted as lost. Retention never waits on the queue.
- **Changing where a sink sends is held on a hub.** Turning a sink on or off, or moving it to another endpoint, goes through `setSiemSink` in `held-settings.ts`. It waits for a Guardrail approver at the sink's scope other than the asker, because it blinds the SIEM or sends the record somewhere new.
  - A new credential waits beside the held change in OpenBao (`siem/pending-<id>`), never in the held row.
  - The installation name, the header or the credential alone are written at once.
  - A Mac's one person writes any of it at once. Every change is an Audit decision.
- **Credentials live in afk's own OpenBao folder `siem/`** (`all`, `client-<id>`), which is loaded into memory with afk's other own secrets. So the redaction rules take them out of transcripts. An afk with no OpenBao keeps them as files under `SECRETS_DIR/siem/`.
- **Guardrail code.** `siem-export.ts`, `siem-route.ts` and `store/siem.ts` are on `.afk/guardrails.yaml`. A change that quietly stops sending a kind of record blinds the SIEM just as turning the setting off does.

## What it does not do

- **Delivery isn't exactly once.** A collector that acknowledges after a restart has read the batch may get it twice. A SIEM dedups on `afk.event.seq` or the record's id.
- **Its counts are kept in memory.** Sent, refused and lost counts, and the last error, start again at a restart. The backlog itself is read from the table.
- **It sends no metrics or traces.** It sends log records only.
