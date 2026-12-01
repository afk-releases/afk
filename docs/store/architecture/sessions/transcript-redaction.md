<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Transcript redaction" (46b225a4-eb2b-4288-b308-b71549736383); change it there. -->

# Transcript redaction

Secrets printed into a session's transcript are taken out twice. The runner redacts as each event is written, and every read of history redacts again with the rules as they are now. What is stored is never rewritten (AFK-994, part T15 of epic AFK-988's plan; asked for since TODO-11).

## What a secret reads as

`[redacted: <what it was> …<last four>]`, for example `[redacted: stripe test key …4f2a]` or `[redacted: credential KUBECONFIG …9f0c]`. There is no tail where the secret is shorter than 16 characters, or for a private key block. `src/lib/redaction-mark.ts` makes and counts these. It has no dependencies, so the browser can count them too.

`redaction.ts` and `redaction-rules.ts` are guardrail code, listed in `.afk/guardrails.yaml` (AFK-1471): where the product holds guardrail changes, a landing that changes either waits for the Security lead's verdict (ADR 0081). `redaction-mark.ts` is not.

## The rules (`src/lib/redaction.ts`)

- **Patterns,** after gitleaks' default set:
  - AWS access and secret keys;
  - GitHub, GitLab, Slack, npm (including an `.npmrc` `_authToken`), SendGrid, Anthropic, OpenAI and Google API keys;
  - Stripe keys and webhook secrets;
  - OpenBao/Vault tokens and Azure storage keys;
  - from the `hub` delivery that carried AFK-10225's change at 03:30 UTC on 27 Nov 2026, an Entra app's client secret as the Azure portal shows it once (three characters, a digit, `Q~`, then 31 to 34 more; rule `azure-client-secret`, after gitleaks), also straight after a percent-encoded byte. `redaction.test.ts` holds a key shape for each of afk's own click-op platforms (`CLICK_OP_PLATFORMS` and the stand-in), and fails where a platform joins that list without one; from the `hub` delivery that carried AFK-11816's change at 10:29 UTC on 30 Nov 2026 until the `hub` delivery that carried AFK-11820's change at 20:00 UTC that day, a click op on a declared platform carried no `keeps`, since afk knew no shape of its keys. From that delivery, a declaration may name its key shapes (a literal prefix, one named set of characters, a length range: the form in `domain/click-op-platforms.ts`, matched by `keyShapeRule` at the end of `redaction.ts`), which the runner's redacting proxy applies, beside these patterns, to the answers a driver on that platform reads, as the hub does to the page URL and title its presses keep and its judge reads (`redactedPage`), and to nothing else, and a click op on a declared platform keeps a key only where its declaration names one ([A click op's declared platforms](lifecycle/a-click-ops-declared-platforms.md), *Key shapes*);
  - from the `hub` delivery that carried AFK-11666's change at 08:12 UTC on 30 Nov 2026, Google's OAuth values: the authorization code its sign-in page hands back (`4/0` and 20 or more letters, digits, `_` or `-`, with no word character or `/` before it; rule `google-auth-code`), which a person pastes for a click op's Google run, and its access (`ya29.`) and refresh (`1//0`) tokens (rule `google-oauth-token`), each also straight after a percent-encoded byte;
  - Vercel's prefixed tokens (`vci_`, `vcp_`, `vca_`, `vcr_`, `vck_` and 24 or more letters and digits; AFK-6275), the backstop for an integration's token seen before afk keeps it as a client's delivery secret, after which it is matched exactly. Vercel's older unprefixed tokens have no shape a pattern can tell from a word, and are matched only exactly;
  - a Kiro seat's API key (`ksk_` and 20 or more letters, digits, `_` or `-`; AFK-6738), which kiro-cli sends as a bearer on every call;
  - private key blocks, the password in a `scheme://user:pass@host` URL, JWTs and bearer tokens (a bare `Bearer` and 24 or more base64url characters);
  - the value of an `Authorization` or `Proxy-Authorization: Bearer` header from 8 characters, as a git config's `extraHeader`, curl's `-H` or JSON prints it (AFK-6871), so a short bearer behind its header goes too. A placeholder (`$TOKEN`, `${…}`, `<token>`) stays;
  - an afk gateway token (`afkgw1.`/`afkgw2.`, `gateway/token.ts`) wherever it stands bare, so the hub's read catches one the runner's exact match missed;
  - from the `hub` delivery that carried AFK-10183 at 12:12 UTC on 26 Nov 2026, a fenced build's step credential (`afkst1.` and 43 base64url characters, rule `afk-step-credential`), which a RUN step that prints its env shows;
  - the value of an `Authorization` or `Proxy-Authorization: Basic` header, as curl -v, `-H`, JSON or escaped JSON prints it (AFK-5717). The rule decodes it (a rule's `read`): a password that is a gateway token reads as `[redacted: afk gateway token …<the token's last four>]`, as the proxy URL's form does, any other `user:password` as `[redacted: basic auth credential …<last four>]`, and a value that does not decode to `user:password` (a word after "Basic") stays. Both header rules take any whitespace, newlines included, around the colon and the opening quote, with a quote or backslash between any two runs of it, so a long run of spaces after `authorization:` costs no backtracking (AFK-7998).
  - A rule whose prefix is distinctive (GitHub, GitLab, both Stripe rules, Slack, Anthropic, OpenAI, npm, Vercel, Kiro, OpenBao, JWT, the gateway token and the step credential) also matches straight after a percent-encoded byte, as a telemetry header writes `authorization=Bearer%20<token>` or a query string `?key=%22<key>`: there is no word boundary between `%20`'s 0 and the key's first letter (AFK-9745, AFK-9843). The rules with a short or common prefix (AWS access keys, Google API keys, SendGrid keys and Identity Center tokens) still need a word boundary, because encoded prose could carry the prefix.
- **Exact matches** against secrets afk issued. Each is matched raw and as it reads inside a JSON string.
- **`version`** is a hash of the pattern set together with the hashes of the exact secrets, so a new pattern landed on main or a newly held secret both move it. It never carries a secret.

## At write: the runner (`runner/runner.mts`)

Exact matches cover everything the runner sends afk: events, hook, permission and tool calls. Patterns cover only the events (SDK messages) it queues. A pattern firing on a tool's argument would change what the tool is given; the transcript still shows that call's input redacted. Settled with AFK-870.

The exact set is what the runner holds (`transcriptRedactions` in `cli-secret-files.ts`):
- its afk session token;
- its OpenBao token;
- its Claude credential;
- the long token-like runs in each file its environment names under a `credentials` folder (its own, read from OpenBao at spawn, or a product's held as a file);
- a pod's boot files.

From the last two it leaves out a run that is part of a pod file's own name, and the session's own id (AFK-4152), which the pod's Playwright config (`/afk-secrets/playwright-mcp.json`) carries as its proxy's user name beside the gateway token. Another session's id in one of those files is still taken. The hub's rules read no pod file, so a session's id reads in full from history either way.

## At read: the server

- **Where:**
  - the transcript stream (`/api/sessions/[id]/stream`): its delta arm, every live event it relays, and the fold;
  - `query_history` (`history/redact.ts`), which also returns `redacted`, the number of placeholders in its rows;
  - `read_session` (`tools/read-session.ts`, AFK-425), which serves the stream's own fold from `fold-cache.ts`, so it reads exactly what the transcript view does. From the `hub` delivery that carried AFK-11515's change at 00:16 UTC on 30 Nov 2026, the fold holds a long tool result cut, and `read_session`'s `result` reads one whole from the event it came from (`sessionEventAt`), through `slimEvent` and `redactEvent` under the rules as they are now, so the whole read redacts what the fold's head would have, past the head too;
  - `read_hub_log` (`hub-log.ts`, AFK-4064), the hub server pods' own log for product afk's sessions alone: each line is redacted with the rules as they are now, then People is masked as `[person]` (emails, `name@github` tailnet logins and push endpoints by pattern; every stored person's name, email, sign-in issuer and subject, every push endpoint and `AFK_USER` by exact match), and a line either step throws on is dropped and counted. Its text filter runs on the line as returned. The server reads the log as its own service account under the hub chart's Role `afk-hub-logs` (`pods/log: [get]` alone), finding its pods by the `pod:<name>` presence rows each server keeps in `server_leases`. It also reads each pod's previous container (`previous=true`, AFK-6145), where the server restarted in its pod, and those lines carry `previous` after the pod and go through the same redaction, mask and filter. With `pod: "afk-pg"` it reads afk-pg's own log instead (AFK-8118, on the Security lead's terms in AFK-8817): the `postgres` container of each instance the afk-pg-disk reader names (`AFK_HUB_PG_DISK_URL`), under the same Role, each CloudNativePG record cut by `pgRecordLine` to its severity, SQLSTATE, message and statement text before redaction and masking, so DETAIL, HINT, context, user, database, application and client address never leave the server, and a line that is no Postgres record is dropped and counted; every call, refused ones too, is recorded in `history_queries`, and a read is listed in every other client's log of afk's reads;
  - `read_cell` (`cell-read.ts` and `tools/cell-read.ts`, AFK-7221), a cell agent's own log, events and pods in the cell's client namespaces, and pods, their logs and events in `kube-system` and `external-secrets`, for product afk's sessions alone: the hub asks the cell's agent (task `cell-read`), which reduces each pod to phase, conditions, reasons, node, priority class and each container's requests, limits, restarts, state and image digest (`podStateOf`; from the `hub` delivery that carried AFK-10921's change at 16:58 UTC on 27 Nov 2026 and the agent's self-upgrade after it, a pod in `kube-system` alone also gives its labels and `hostNetwork`, its labels masked in the cell and redacted on the hub, and a pod with a label either step fails on is withheld and counted), and masks every namespace and object name of a client other than the reader's as `[another client N]-<purpose>` and `[name]` (`cellReadMasker`) before the answer leaves the cell, in a pod's node, priority class, container names and reasons too (`maskPodState`, AFK-7517). On the hub, each log line, error and namespace, an event's namespace, name, reason and message, and a pod's name and namespace (and, from the `hub` delivery that carried AFK-10921's change at 16:58 UTC on 27 Nov 2026, its labels) are redacted and People masked as `read_hub_log`'s lines are, while a pod's other fields and an event's kind and type pass as the cell masked them; a text either step throws on is withheld and counted, the filter runs on the text as returned, and every call is recorded and listed as `read_hub_log`'s is;
  - the CLI's own log as a revive gets it from the hub (below);
  - a landing's check output, as a landing's read gives it to the landing's page and to Activity's region (`landingView` in `landing-read.ts`, `GET /api/landings/[id]`, AFK-4951, AFK-4953): a running check's tail from `check_run_tails`, a failed check's `check_runs.output` and the landing's error. Neither table is redacted where it is stored: the lander keeps only a length cap.
- **Which rules** (`redaction-rules.ts`): the patterns, plus exact matches against what the server already reads (settled with AFK-870):
  - every Claude account's secret, by fields that read as tokens, so a Region stays itself;
  - afk's own secrets, held in memory from OpenBao or in files under `SECRETS_DIR`, at any depth, a directory met again through a link read once. A file there, or a credential held as a file, past `SECRET_FILE_MAX_BYTES` (256 KiB, what a session's file is held to at write) isn't read, since each of its runs would be a term of the expression every read applies: the hub's log names it once by path and size (AFK-8985). A connection's credential held there as a file (`connections/<client>/<id>.json`, where afk's own secrets are files, as on staging or a tier) makes no rule where it is a GitHub connection's record, holding only `installationId`, `owner` and `repos` (`NOT_A_KEY`), which name where it reaches, so its repo name stays legible. Any other record, such as an Atlassian token's, is read whole, so a pasted key's own field of one of those names is still taken (AFK-8220). From the `hub` delivery that carried AFK-12364's change at 09:06 UTC on 1 Dec 2026, afk's GitHub App record (`github-app.json` under `SECRETS_DIR`, or the `json` field of `afk/app/github` in OpenBao) makes no rule of the fields GitHub shows anyone, `appId`, `slug`, `name`, `htmlUrl`, `clientId`, `owner` and `createdAt` (`APP_PUBLIC`), so the App's slug stays legible where a landing names it; every other field, its key and client secret and any added later, still makes one, and a record that isn't JSON is read whole. A connection's credential in OpenBao is not read back;
  - each client's delivery secrets in OpenBao, where the server's policy lists `delivery/<scope>/clients/*`. An OpenBao whose server policy predates that list (AFK-645; `board.py` writes it) refuses the list, and that refusal is logged once;
  - every other delivery secret a target names, in OpenBao or as a file;
  - credentials still held as files.

  The server does **not** read a product's OpenBao-held credentials back to redact with: the runner caught those at write, and the patterns catch most of the rest.
- **Freshness:** the rules are gathered at most once a minute (`currentRules`). `rulesNow` serves the live relay without waiting.
- **Folds:** `fold-cache.ts` keeps each fold with the rules version it was made under. A fold made under other rules is folded again from the top, so a rule added later reaches old history at its next read.

## The count

`Transcript.redactions` counts the placeholders in the events it folds, those the runner put in and those the read did. It skips stream deltas and a turn's `result`, which repeat what is counted elsewhere. A snapshot carries the count, and the transcript view shows "N secrets redacted" at its head when N > 0.

## What it does not catch

- What the session's own model reads. A tool result reaches the CLI, and so the model, before the runner redacts it, by design: only what is sent to the hub is redacted. A session that prints its own git config (`/afk-secrets/runner-<id>.gitconfig`) sees its token, while the record holds `[redacted: afk session token …]` (AFK-6871).
- A secret no rule knows, or one a SQL statement reshapes (reversed, split, encoded): `query_history` redacts what a row says. The rule that no session looks for a credential in history stands.
- A secret split across two stream deltas while a message is still being written. Its whole message is redacted when it arrives, and the deltas are pruned after it (`delta-prune.ts`).
- A row `query_history` cut at 16K characters through the middle of a secret.

## The CLI's own log on the hub

A pod sends the hub its CLI's JSONL at each end, for a revive in another cell to resume from (`cells/transcripts.ts`, AFK-639). It is redacted three times (AFK-1064), each with `redactJsonl` in `redaction.ts`:
- **by the runner,** as it is read for the upload (`transcriptForHub` in `cli-transcript.ts`): the runner's exact matches and the patterns, so a secret it knows never leaves the pod;
- **by the hub, as it is kept** (`/api/runner/[id]/transcript`, PUT): the server's rules, since the server never trusts what a pod sends;
- **by the hub, as it is got** (the same route's GET, the only path that serves it): the rules as they are now, so a log kept before this, or before a rule was added, is never served in clear. The file is not rewritten.

`redactJsonl` parses each line and redacts its strings, so every line stays JSON. A line nothing matched is kept byte for byte, and a line that is not JSON (one cut short) is redacted as text. What a resume reads the log by is left alone: `uuid`, `parentUuid` and the other ids, `tool_use_id`, a thinking block's `signature` and a `redacted_thinking` block. A thinking block whose text held a secret becomes a text block of the redacted thinking, since its signature would no longer match. The revived session sees placeholders where the secrets were.

A session on the dev server keeps its JSONL on its machine's own disk, under `~/.claude/projects/`, and that copy is not redacted, as a session on a Mac's afk did until AFK-2282.
