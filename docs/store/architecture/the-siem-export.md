<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The SIEM export" (02bf13af-bb28-4059-8e4e-cd0782c20aa9); change it there. -->

# The SIEM export

afk sends its record to an installation's SIEM as OpenTelemetry log records, over OTLP/HTTP with a JSON body, to a collector each sink names (AFK-1061). [ADR 0094](../adr/0094-the-siem-export-is-a-queue-taken-at-write-routed-per-client-and-emptied-by-its-collectors-acknowledgement.md) says why it is built this way. This page says how to turn it on, and what each record holds.

## Turning it on

**Settings › SIEM export.** There's a sink at All clients and one on each client's Settings. Off by default.

- **Collector endpoint.** The collector's base URL, where afk posts to `/v1/logs`, or a URL already ending in `/v1/logs`.
  - It must be `https`. Plain `http` is allowed only to loopback or a cluster service (`*.svc`, `*.svc.cluster.local`).
  - Never put a credential in the URL.
- **Installation name.** Sent as the resource attribute `afk.installation` on every record.
- **Credential header and credential.** For example `Authorization` and `Bearer …`, or `x-api-key`. The credential is kept in afk's OpenBao (`afk/siem/all`, `afk/siem/client-<id>`), or as a file under `SECRETS_DIR/siem/` where afk has no OpenBao. It is never shown again.
- **Who may change it.** An Admin at the sink's scope.
  - On a hub, turning a sink on or off, or moving it to another endpoint, waits in the Inbox for a Guardrail approver there other than the asker.
  - The installation name, header and credential alone change at once.
  - Every change is an Audit decision.
- **Which records a sink gets.**
  - A client's sink gets its client's records only.
  - The All-clients sink gets the records that belong to no client: sign-ins, and decisions at All clients. Where the installation serves one client (clients with a product), it gets that client's records too.
- **How it's doing.** The card says when it last sent and how many records wait. It warns once the oldest has waited 5 minutes, or while the collector fails, with the collector's error. It also counts records the collector refused as malformed and events retention deleted before they went.

The API is `GET`/`POST /api/siem-export` and `/api/clients/<id>/siem-export`:
- the POST body is `{ endpoint, installation, header, credential }`;
- `{ endpoint: null }` turns it off;
- leaving `credential` out keeps the one held, and null drops it;
- a held change answers 202.

**A collector writing to a file**, which is how the export is proved:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  file:
    path: /out/afk.jsonl
    append: true   # without it, a collector's restart truncates the file
service:
  pipelines:
    logs:
      receivers: [otlp]
      exporters: [file]
```

## The request

One export request per batch, of up to 200 queued rows and about 4 MB:
- one `resourceLogs` entry, whose resource carries `service.name = afk` and `afk.installation`;
- one `scopeLogs` entry, scope `afk.audit` version `1`;
- the log records.

Every log record has:
- `timeUnixNano`: when the thing it records happened;
- `observedTimeUnixNano`: when it was sent;
- `severityNumber` and `severityText`: `INFO` (9), or `WARN` (13) for a failure or a refusal, as each kind below says;
- `eventName`, and the same as the attribute `event.name`;
- `body`: a `stringValue` holding the record as JSON, redacted. A string in it over 256 KB is cut, and says so.
- attributes, all redacted:
  - `afk.stream`;
  - `afk.client.id` and `afk.product.id`, where it has them;
  - `afk.session.id`, `afk.session.ref`, `afk.todo.id`, `afk.todo.ref` and `afk.product.name`, where it belongs to a session.

`afk.todo.ref` is the todo's ref for a Do, and the session's own ref for an exploration or a role.

## The records

| `eventName` | From | Body | Its own attributes | WARN when |
|---|---|---|---|---|
| `afk.session.event` | every event a session writes but stream deltas: what the session was told, the SDK's messages, statuses, permissions, cards, rests, errors | the event's payload | `afk.event.type`, `afk.event.seq` (unique, for dedup), `afk.sdk.type` for an `sdk` event | `error` events |
| `afk.tool.call` | each `tool_use` block in an assistant message | the tool's input | `afk.tool.name`, `afk.tool.use_id`, `afk.event.seq`, `afk.event.type` | — |
| `afk.decision` | every row of `audit_decisions`: card answers, approvals and declines, permissions, policy acceptances, settings and held settings, roles, overrides, installs | the decision, as the Audit page's export has it | `afk.decision.kind`, `afk.decision.verdict`, `afk.decision.on`, `afk.person.id`, `afk.person.name`, `afk.person.role` (the role held) | — |
| `afk.landing` | a landing, once, as it ends | the landing, with its result | `afk.landing.state`, `afk.landing.repo`, `afk.landing.branch`, `afk.landing.sha` | `failed` |
| `afk.delivery` | each change of a delivery's state | the delivery | `afk.delivery.state`, `afk.delivery.target`, `afk.delivery.version`, `afk.job` (who asked: a session's job, `afk` for afk's rollback, `afk_promotion` for its promotion); from the `hub` delivery that carried AFK-11872's change at 20:00 UTC on 30 Nov 2026, a delivery afk made itself on a person's Accept of a stored Delivery item also carries `afk.delivery.made_by` (`afk`), `afk.delivery.item` (the item's id), `afk.person.id` and `afk.person.name` (whose Accept it rests on) | `failed`, `refused` |
| `afk.declared_tool.call` | a declared tool's call, once it has ended | the call, with its arguments and output | `afk.tool.name`, `afk.tool.step`, `afk.tool.state`, `afk.job` | not `ok` |
| `afk.gateway.request` | each request a cell's egress gateway logs (never bodies) | the request's row, whose `bytes_in` is what the session sent out and `bytes_out` what came back to it (AFK-4151) | `afk.gateway.host`, `afk.gateway.method`, `afk.gateway.status`, `afk.gateway.verdict`, `afk.job` | not `allowed` |
| `afk.sign_in` | a sign-in the hub has not seen before: a person's first, or an ID token newer than the one kept (an older token still live counts as none, AFK-9128) | the person and their identity | `afk.person.id`, `afk.person.name`, `afk.person.email`, `afk.identity.issuer`, `afk.identity.subject` | — |

A kill-switch engagement or release (AFK-1062) is recorded as a decision, so it arrives as an `afk.decision`. A Mac sees no sign-ins: its one person is never signed in.

## Delivery

- Records are sent at least once, oldest first, and in order within a session.
- A collector that is down keeps its sink's queue. The sender tries again every few seconds, backing off to a minute, and sends everything once the collector is back. A long outage only grows the queue: there's no cap.
- A batch the collector answers 400 (malformed, not to be retried) is dropped and counted.
- Turning a sink off drops what it still owed.
- The sender runs on the leader every 2 seconds, so the line never waits on it.
