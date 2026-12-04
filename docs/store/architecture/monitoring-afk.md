<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Monitoring afk" (49504558-a660-4df6-afe0-33c2cd2ee05f); change it there. -->

# Monitoring afk

afk sends its own health to the monitoring an installation already runs: OpenTelemetry metrics, over OTLP/HTTP with a JSON body, to a collector the installation names (AFK-2223). The collector forwards them to Prometheus, CloudWatch, Azure Monitor or anything else, so afk ties itself to none. [The SIEM export](the-siem-export.md) sends the record out for security. This is the operational half, and the record never goes to this endpoint.

## Turning it on

**Settings › Health metrics,** at All clients. There is one collector for the whole installation. It is off by default.

- **Collector endpoint.** The collector's base URL, where afk posts to `/v1/metrics`, or a URL already ending in `/v1/metrics`. It must be `https`. Plain `http` is allowed only to loopback or a cluster service (`*.svc`, `*.svc.cluster.local`), and a credential never goes in the URL. These are the SIEM export's own checks.
- **Installation name.** Sent as the resource attribute `afk.installation`.
- **Credential header and credential.** For example `Authorization` and `Bearer …`. The credential is kept in afk's OpenBao at `afk/metrics/collector`, or as a file under `SECRETS_DIR/metrics/` where afk has no OpenBao. It is never shown again.
- **Who may change it.** An Admin at All clients.
  - On a hub, turning it on or off, or moving it to another endpoint, waits in the Inbox for a Guardrail approver other than the asker, as a SIEM sink's change does. A new credential waits with it in OpenBao.
  - The installation name, the header and the credential alone change at once.
  - Every change is an Audit decision.
- **How it's doing.** The card says when afk last sent, and warns while the collector fails, with its error. It also counts figures held back for breaking the attribute rule below, with the last reason.

The API is `GET`/`POST /api/metrics-export`. The POST body is `{ endpoint, installation, header, credential }`, `{ endpoint: null }` turns it off, leaving `credential` out keeps the one held and null drops it. A held change answers 202.

## What is sent, and when

- **Once a minute,** on the `health metrics` clock, from every replica. Each replica sends `afk.server.leader` and its own routes. Only the leader sends the figures for the whole installation, so two replicas never double them.
- **Counts are running totals with a start time** (cumulative temporality, the OpenTelemetry default). State is a gauge.
  - A route's totals start with its server process.
  - The leader's start when it takes the lead, dated 90 seconds earlier. It reads what the store holds (landings, deliveries, the gateway's refusals, the spend ledger) each minute, over a window that ends 90 seconds ago, so a row written late is still counted, once. Its first window starts at the series' start time, so nothing it counts is older than that.
  - A new leader or a restarted replica starts a new series with a new start time, which every backend reads as a counter reset.
- **Nothing waits on it.** Nothing is queued, and a request gives up after 10 seconds. A minute the collector misses loses resolution, never counts, since the next send carries the totals.
- **One OTLP request per minute:** one `resourceMetrics` entry, whose resource carries `service.name = afk`, `service.version` (the build), `service.instance.id` (the replica: its pod on a hub, the host on the dev server) and `afk.installation`, and one scope, `afk.health` version `1`.

## The metrics carry no content

Every attribute is held to one list (`src/lib/metric-attributes.ts`) as it is sent. A point that breaks it is dropped, never sent, and counted on the card.

- **Allowed:** `afk.cell` (a cell's name), `afk.clock` (a clock's name), `http.route` (a route's pattern, such as `/api/todos/[id]`, never a path), `http.request.method`, `afk.job`, `afk.outcome`, `afk.siem.sink`, `afk.token.type` and `afk.wait`, beside the resource's four.
- **Never:** a client, product, todo, session or person, or text from the record. A value that carries a secret by the current redaction rules, an id, a ref (`ABC-123`), or more than 120 characters is refused whatever its key.

That is what makes one endpoint for the whole installation safe, where the SIEM export keeps each client apart. A cell is allowed because it is the installation's own unit of infrastructure, and whoever is on call needs to know which one is down. A spend ceiling is per product, so the metrics say how close the nearest product is, not which.

## The metrics

| Metric | Kind | Unit | Attributes | What it says |
|---|---|---|---|---|
| `afk.server.leader` | gauge | 1 | — | 1 where this replica leads, 0 where it stands by. Every replica sends it. |
| `afk.postgres.up` | gauge | 1 | — | 1 where the store answered a statement within 5 s. |
| `afk.openbao.up` | gauge | 1 | — | 1 where OpenBao read unsealed at its watch's last reading. Absent where afk has no OpenBao. |
| `afk.dos.waiting` | gauge | {todo} | — | Todos waiting for a slot. |
| `afk.sessions.live` | gauge | {session} | `afk.cell` | What holds a cell's slots: every holder off a hub, its live Dos on one. |
| `afk.sessions.ceiling` | gauge | {session} | `afk.cell` | How many a cell runs at once, where that is a count. A hosted cell's room is memory, so it has none. |
| `afk.clock.since_last_run` | gauge | s | `afk.clock` | Seconds since a clock's tick last ran, or since it started where it hasn't run yet. |
| `afk.clock.failing` | gauge | 1 | `afk.clock` | 1 where a clock's last tick failed. |
| `afk.cell.connected` | gauge | 1 | `afk.cell` | 1 where a joined cell has been heard from lately. |
| `afk.cell.starts_failing` | gauge | 1 | `afk.cell` | 1 while a cell's start alert is up in the Inbox (AFK-4410). It goes up when a start there whose pod no node could take has gone 10 minutes without a hello from its runner (AFK-7447). In a quiet cell, where no start reached its first turn in the last 15 minutes, it also goes up when two starts there failed within 30 minutes, or one went 10 minutes without a hello from its runner, leaving out time its pod waited for room. In a busy cell, the failed starts of those 15 minutes and the starts overdue now must be two or more and outnumber the first turns, across the cell or within one job (AFK-9122). 0 again once a start there reaches its first turn and none fails for 10 minutes. A cell a person paused is watched as any other, at every strength (AFK-5154), since some sessions still start there. Read from the leader's watch, which the store keeps across a restart (settings key `cell_start_watch.v1`, AFK-4735), so a new leader reads it as it stood. |
| `afk.cell.start_failures` | gauge | {start} | `afk.cell` | Session starts that failed in a cell in the last 30 minutes: a runner that didn't say hello, an admission that timed out, a pod the cell couldn't make or refused, or a session that ended after its runner's hello and before its first turn without the hub closing it (AFK-4627). |
| `afk.gateway.refused` | sum | {request} | `afk.cell` | Requests a cell's gateway refused, or refused for want of a token. |
| `afk.siem.waiting` | gauge | {record} | `afk.siem.sink` | Records waiting to go: `all` for the All-clients sink, `client` for every client's sink pooled. Sent only while a sink is on. |
| `afk.siem.oldest_age` | gauge | s | `afk.siem.sink` | How long the oldest waiting record has waited. |
| `afk.siem.behind` | gauge | {sink} | `afk.siem.sink` | Sinks whose oldest record has waited past 5 minutes. Settings says which. |
| `afk.kill_switch.engaged` | gauge | 1 | — | 1 while the kill switch is engaged. |
| `afk.spend.hour` | gauge | USD | — | Spend in the last hour, from the spend ledger. |
| `afk.spend.ceiling.used_max` | gauge | 1 | — | The highest share of its weekly spend ceiling any product has used (1 is at the ceiling). |
| `afk.spend.ceiling.at_cap` | gauge | {product} | — | Products at or past their weekly ceiling, which start no new work. |
| `afk.landings` | sum | {landing} | `afk.outcome` | Landings that ended, by their state: `landed`, `opened`, `nothing`, `conflict`, `failed`, `interrupted`, `held`, `declined`. |
| `afk.landing.duration` | histogram | s | `afk.outcome` | How long a landing ran, from its start to its end. |
| `afk.deliveries` | sum | {delivery} | `afk.outcome` | Deliveries that finished, by their state. |
| `afk.tokens` | sum | {token} | `afk.job`, `afk.token.type` | Tokens in the spend ledger: `input`, `output`, `cache_read`, `cache_creation`. |
| `afk.spend` | sum | USD | `afk.job` | Spend in the ledger. |
| `afk.http.server.requests` | sum | {request} | `http.route`, `http.request.method`, `afk.outcome` | Requests the replica answered: `ok`, or `error` for a 5xx. |
| `afk.http.server.duration` | histogram | ms | `http.route`, `http.request.method` | How long a person's request took. Software's requests, prefetches, answers held open and the first 10 minutes after a start are left out, as the route readings leave them out. |
| `afk.http.server.slow.time` | sum | ms | `http.route`, `http.request.method`, `afk.wait` | Where slow requests' time went (AFK-2213): `wait` (in flight behind a full pool), `turn` (a transaction's turn), `query` (its own statements) and `other`. |

`afk.job` is a standing role's job or a Verify's (`verify`, `verify_plan`, `verify_range`), as the spend ledger names them, and from the `hub` delivery that carried AFK-10942's change at 09:06 UTC on 1 Dec 2026 also `go_ahead`, for afk's go-ahead check. Otherwise it is `do` for a todo's session, `explore` for an exploration's and `other` for spend no session made.

## A starter set of alerts

| Alert | When |
|---|---|
| No leader | `max(afk.server.leader)` across replicas is 0 for 2 minutes, or no replica has sent for 3. |
| The store is down | `afk.postgres.up` is 0 for 2 minutes. |
| OpenBao is sealed or gone | `afk.openbao.up` is 0 for 5 minutes. |
| A clock gone stale | `afk.clock.since_last_run` passes three of that clock's intervals, or 15 minutes for one that runs every few minutes. `afk.clock.failing` at 1 for 10 minutes too. |
| A cell disconnected | `afk.cell.connected` is 0 for 5 minutes. |
| A cell not starting sessions | `afk.cell.starts_failing` is 1. afk's own Inbox alert says the same to the Admins, but this one reaches a person when nothing of afk's push does. |
| A SIEM sink behind | `afk.siem.behind` above 0 for 10 minutes. |
| The kill switch engaged | `afk.kill_switch.engaged` is 1. |
| Spend near the ceiling | `afk.spend.ceiling.used_max` at or above 0.9, and `afk.spend.ceiling.at_cap` above 0. |
| Landings failing | The rate of `afk.landings{afk.outcome="failed"}` over an hour above the installation's usual. |
| A route erroring | The rate of `afk.http.server.requests{afk.outcome="error"}` over 5 minutes above 1% of all requests. |

## A collector for each backend

Every set-up below receives OTLP/HTTP on 4318, which afk's endpoint names. Run the collector beside the hub, for example as a Deployment in its own namespace, and give afk the Service's address (`http://otel-collector.monitoring.svc:4318`) or an https one.

**Prometheus** reads cumulative counts natively:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  prometheusremotewrite:
    endpoint: https://prometheus.example.com/api/v1/write
service:
  pipelines:
    metrics:
      receivers: [otlp]
      exporters: [prometheusremotewrite]
```

**CloudWatch**, through the collector's `awsemf` exporter, which turns cumulative counts into deltas itself. The collector's role needs `cloudwatch:PutMetricData` and `logs:PutLogEvents`, from IRSA or EKS Pod Identity on EKS:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  awsemf:
    region: eu-west-2
    namespace: afk
    log_group_name: /afk/metrics
    dimension_rollup_option: NoDimensionRollup
    resource_to_telemetry_conversion:
      enabled: true
service:
  pipelines:
    metrics:
      receivers: [otlp]
      exporters: [awsemf]
```

**Azure Monitor**, through the collector's `azuremonitor` exporter into Application Insights, with the connection string from a Secret. Azure Monitor wants deltas, so `cumulativetodelta` comes first:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
processors:
  cumulativetodelta: {}
exporters:
  azuremonitor:
    connection_string: ${env:APPLICATIONINSIGHTS_CONNECTION_STRING}
service:
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [cumulativetodelta]
      exporters: [azuremonitor]
```

Any other backend that wants deltas takes the same `cumulativetodelta` processor.

**A collector writing to a file,** which is how the metrics are proved:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  file:
    path: /out/metrics.jsonl
    append: true
service:
  pipelines:
    metrics:
      receivers: [otlp]
      exporters: [file]
```

## Logs

afk's server writes its log as one JSON object per line where a cluster reads it (AFK-2224), so a log agent can filter it by level, module, replica and request, and alert on it.

- **`AFK_LOG_FORMAT=json`** turns it on. The hub chart sets it on the server, and the cell chart on the cell agent. Info goes to stdout, and warnings and errors to stderr.
- **Without it** (a Mac tier, a dev server, an environment's pods' logs) each line is plain: `[afk] <module>: <message>`, the call's own fields after it as `key=value`, and an error's stack below. The cell agent's plain lines read `[cell-agent] …`.
- **Every server line goes through one logger,** `src/lib/log.ts` (`log.info`, `log.warn`, `log.error`). A guard (`src/lib/console-calls.guard.ts`) refuses a `console` call anywhere else in server code. Next's own lines and its libraries' go through the logger too, as module `console`. Next's banner and its "Ready" line come before the server can route them, so the hub image runs `server.js` behind a preload (`images/hub/console-json.mjs`) that writes them in the same shape.

| Field | What it carries |
|---|---|
| `time` | When the line was written, in ISO 8601 UTC. |
| `level` | `info`, `warn` or `error`. |
| `module` | Where the line comes from: a subsystem (`lander`, `cells`, `leader`, `stall`, `boot`) or the file's own name (`ready-sweep`, `session-manager`). `console` is Next and its libraries, and `cell-agent` the cell agent. |
| `message` | What happened, in a sentence. |
| `replica` | The pod that wrote it (`POD_NAME`), else the host. |
| `request` | The id of the request being served, where the line was written while serving one. The cell agent serves no board requests, so its lines never carry one. |
| `error` | An error the line reports, as `{ name, message, stack }`. |

A call may add fields of its own beside these at the top level, and the logger's own fields win a clash.

**The request id.** The server returns each request's id in its `x-request-id` response header, so a person can quote it. An incoming `x-request-id` of 8 to 128 characters of `[A-Za-z0-9._-]` is adopted, so the id Envoy sets at a hub's door also appears in the door's access log. The server mints a UUID for any other request. Next's static assets and `OPTIONS` requests carry no id.

**Redacted as written,** with the redaction rules (AFK-994) as the server last gathered them: every Claude account's secret, afk's own secrets and the delivery secrets it reads, and the patterns for the rest. Before the first gathering, only the patterns apply. A log line never waits on the store for the rules. The cell agent applies none, since its lines carry cell state and what Kubernetes and OpenBao answer, never a session's record.

**Not in this log:** the runner's and the Mac agent's lines, which they write on a Mac or in a session's pod; Envoy's access log, which has its own format; and the record of what sessions did, which [the SIEM export](the-siem-export.md) sends.

### Collecting it

Any agent that reads a container's stdout and parses JSON will do. Point it at the hub's `afk-hub` pods (container `afk`) and each cell's `afk-cell-agent` (container `agent`).

- **An OpenTelemetry Collector,** with the `filelog` receiver on the node's container logs and a `json_parser` operator. This is how it reaches the same backends as the metrics above:

```yaml
receivers:
  filelog:
    include: [/var/log/pods/*_afk-hub-*_*/afk/*.log, /var/log/pods/*_afk-cell-agent-*_*/agent/*.log]
    operators:
      - type: container
      - type: json_parser
        parse_from: body
        timestamp: { parse_from: attributes.time, layout_type: gotime, layout: "2006-01-02T15:04:05.999Z07:00" }
        severity: { parse_from: attributes.level }
exporters:
  otlphttp:
    endpoint: https://collector.example.com:4318
service:
  pipelines:
    logs:
      receivers: [filelog]
      exporters: [otlphttp]
```

- **CloudWatch Container Insights** on EKS (the `amazon-cloudwatch-observability` add-on's Fluent Bit) parses JSON log lines as they come. Query them in Logs Insights with `fields level, module, message, request | filter level = "error"`.
- **Azure Monitor Container Insights** on AKS collects stdout and stderr into `ContainerLogV2`, whose `LogMessage` holds the parsed object: `ContainerLogV2 | where LogMessage.level == "error"`.
- **Loki,** through Promtail's or Alloy's `json` stage, taking `level` and `module` as labels and leaving `request` in the line, since an id a label would make too many streams.

A starter alert: lines at `level = "error"` from one `module` running above that module's usual rate for 10 minutes. Join a person's report to the server's lines by the `x-request-id` they quote.

## Claude Code's own telemetry stays off

Claude Code can emit OpenTelemetry itself. afk leaves it off. It would repeat what afk already records (tokens, cost, tool calls), and its events would leave the session's pod around the egress gateway, the redaction and the per-client routing. afk reports tokens and cost from its own spend ledger instead, as `afk.tokens` and `afk.spend` above.
