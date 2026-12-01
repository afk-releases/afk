# afk

*Not to be confused with agent-afk, an unrelated coding-agent harness with a
similar name.*

**People decide. Agents do.**

afk is a production line for software. It takes an organisation's goals and
runs the whole lifecycle, from shaping the work to operating what ships.
People come in at four points only: setting goals and shaping the work,
answering what only they can decide, sitting the demo and signing off the
build, and signing the rules for production.

<!-- Both images are exported from afk's design store, 'afk, introduced', version 6. -->

![How a product runs in afk. Two lanes. In the top lane, you, through your Inbox, come in at four points: set goals and shape the work together; answer what only you can decide; sit the demo and sign off the build; sign the rules for production. In the lane below, afk does the work in six steps: Shape (research, designs and a plan), Backlog (one ranked list of todos), Build (parallel sessions build and land), Demo (journeys rehearsed and recorded), Deliver (promoted with evidence at each step, staging then production) and Operate (watched, rolled back, fixed). Findings while operating become todos on the backlog. Underneath are the six standing roles on every product: product manager, delivery lead, UX manager, tech lead, security lead and ops manager. Each product holds repos, todos, documents and environments.](docs/images/how-a-product-runs.png)

Each organisation runs its own installation, in its own cloud account, and
shares nothing. Every session works in a pod of its own, holds no readable
secret, reaches the outside only through a gateway, and works on fixture
data. Production changes only through a delivery its owner signed off.

![How afk does it: your own installation, in your own cloud account, nothing shared. You reach it from a browser or phone through your SSO, at the hub's front door. The hub runs on Kubernetes and runs no sessions: it holds the board (server and Inbox), the lander (checks, then main), the git remote, Postgres backed up to object storage, secrets in OpenBao sealed by the cloud's key service, and Macs for Apple builds. The hub pushes to GitHub, the git of record. A cell, also on Kubernetes and scaling from zero, dials out to the hub. It runs each session in a pod of its own (shape, role and build sessions), alongside checks, builds and the integration, demo and preview environments, and a research pod with the open web but no data. Every session's traffic leaves through a gateway holding an allow-list, a credential proxy and Claude Code, to Claude through the Anthropic API or Microsoft Foundry. The cell delivers to your environments through checks and evidence, staging, your sign-off on the build with an independent review, and production; sessions read their state, events and logs, never their data, and each delivery records its build, sign-off, rules and verdicts. Guardrails: no readable secret or personal login in a session; outbound traffic blocked unless declared; sessions work on fixture data, never yours; production changes only on your sign-off; every act licensed by your policy, and recorded; transcripts redacted, then reviewed; guardrail changes wait for you.](docs/images/how-afk-does-it.png)

*[afk's controls](docs/store/security/afks-controls.md) says what afk does about each risk, and which of it is built.*

afk is a working reference implementation of this approach to autonomous
software delivery.

It changes quickly, in a field that changes quickly, and it is not a
supported product. There is no roadmap, release schedule or support promise.
It is published so the approach can be read, run and judged on what it
actually does.

## The constraints it is built around

- **People decide and agents do.** An agent never poses as a person. A
  question that is a person's decision reaches that person, and every answer
  is recorded with who gave it.
- **Every act an agent takes is licensed by a policy its owner accepted,**
  and recorded so it can be audited.
- **Nothing reaches production without the owner's sign-off.** A delivered
  environment changes only through a delivery, judged in code against the
  accepted policy.
- **Every agent holds only the access its work needs,** and no secret is
  exposed beyond it.
- **Each client is kept apart from every other,** and can leave with
  everything it owns.
- **No lock-in to a single model provider, cloud or network.**
- **The line keeps running while it is changed.** afk builds itself.

## What it is

A client owns products. A product is a codebase and its unfinished intent: a
workspace of repos, a ranked list of todos, its own documents, and the runs it
owns. People work on a **board**: they say what they want, answer the questions
that are theirs, and approve what reaches production. Each piece of work runs
as a **session** of Claude Code, unmodified, driven through the Agent SDK.
Standing roles (a product manager, an ops manager, a security lead) answer what
is theirs to answer, so fewer questions reach a person. Work lands straight on
`main` through afk's own lander, which runs the repo's checks first; people's
gate is delivery to production.

[afk on a page](docs/store/architecture/afk-on-a-page-its-trust-boundaries-and-data-flows.md)
is the architecture on a page: a hub and its cells, their trust boundaries
and their data flows.

## Documents

| Document | What it covers |
| --- | --- |
| [afk on a page](docs/store/architecture/afk-on-a-page-its-trust-boundaries-and-data-flows.md) | The architecture on a page: trust boundaries and data flows |
| [afk's controls](docs/store/security/afks-controls.md) | Each security control, its evidence, and whether it is in afk, a setting, in part or not built |
| [docs/INSTALL.md](docs/INSTALL.md) | Installing a hub and a cell from the charts and Terraform modules |
| [docs/INSTALL-local.md](docs/INSTALL-local.md) | Trying afk on a laptop: a hub and a cell in one kind cluster, with nothing else needed but Docker |
| [docs/PROVIDERS.md](docs/PROVIDERS.md) | Model providers, and the rule for accounts a person holds |
| [docs/store/](docs/store/README.md) | The design record (ADRs) and the architecture documents, exported from afk's own store |
| [AGENTS.md](AGENTS.md) | The rules for changing this code, read by people and agents alike |
| [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) | Contributions, and reporting a vulnerability |

afk keeps its documents in its own store, where the sessions that change the
code read and correct them. `docs/store/` is a copy, regenerated by
`scripts/export-docs.mjs`; the store's copy is canonical. The documents cite
afk's own todos by ref (`AFK-n`); those live on afk's own board and are not
published.

## Develop afk

```bash
pnpm install
AFK_HOME=<scratch home> sh scripts/serve.sh <port>   # a production build, served on 127.0.0.1:<port>
pnpm dev                                             # or next dev, on http://127.0.0.1:2351 (hot reload)
```

The dev server serves the board and the API on PGlite (`scripts/serve.sh`
keeps its store in `$AFK_HOME/board`; read the script's head for the rest).
It starts sessions only on a scripted account, which calls no model and
holds no key, as a local runner: that is what e2e's journeys run on. A
session on a real account needs a cell, and its Start says so. To run afk
for real, install a hub with its cells ([docs/INSTALL.md](docs/INSTALL.md));
to try that whole shape on a laptop, use
[docs/INSTALL-local.md](docs/INSTALL-local.md). Sessions there run on a
model account added in Settings ([docs/PROVIDERS.md](docs/PROVIDERS.md)).

A second listener comes up beside it: afk's side port, also on 127.0.0.1
(AFK-273, ADR 0031). Its `/live` channel is the nudge that makes every view
refetch the moment anything changes (AFK-274, ADR 0032); on a hub it also
carries `/pty/<id>`, a terminal in a shell pod. It takes an ephemeral port
outside production, which the server logs as `[afk] terminals on
127.0.0.1:<port>`; the deployed instance takes 2352. `AFK_PTY_PORT`
overrides either.

**pnpm, not npm**: the lockfile is `pnpm-lock.yaml`, and the images and
checks install from it.

## The database

`HARNESS_DB` names the store, which is Postgres: a `postgres://` URL, or
`pglite:` for PGlite in memory, or `pglite:<dir>` for PGlite kept in a
directory. A `next dev` without it opens a store in memory, empty until
something creates a product in it and gone when it stops; `scripts/serve.sh`
keeps a scratch server's in `$AFK_HOME/board`. `next build` is given
`pglite:` so prerendering cannot touch a real store. A hub and afk's own
board run on afk-pg ([The Postgres store](docs/store/architecture/the-postgres-store.md)).

**The shape is an ordered list of migrations** (`src/lib/store/migrations.ts`,
AFK-12): one change per migration, applied once inside a transaction and
recorded, forward-only. Adding one means appending it with the next version;
never edit an applied one, because a migration that has run on a live board
can only be corrected by a further migration. So:

- **Restart `next dev` after adding a migration** — the dev server pins its
  store's connection on `globalThis` to survive HMR, and migrations run once,
  when it opens. A store method added or edited needs no restart: `db.ts`
  builds the store's surface afresh over that connection every time it is
  evaluated (AFK-1092).

## Tests

```bash
pnpm test         # vitest run, every project but kube
```

The `kube` project (`cell-agent/*.kube.test.ts`, AFK-7448) runs the cell
agent's Kubernetes writes against a real kube-apiserver, and fails without
one: `sh scripts/kube-api.sh <dir>` fetches it, about 113 MB, then
`AFK_KUBE_API=<dir> pnpm exec vitest run --project kube`. A bare
`vitest run` takes it in too.

`vitest.config.mts` sets `HARNESS_DB=pglite:` for every test file, globally
and deliberately: no test can write a row into the database the platform is
running on. The gates a landing must pass are the ones `.afk/checks.yaml`
declares.

## Layout

| Path | What is in it |
| --- | --- |
| `src/app/` | Next routes — pages, and `/api` including the streamable-HTTP MCP endpoint at `/api/mcp` |
| `src/components/` | The UI. Interactive parts are built from `@/components/ui/*` (shadcn on Base UI) |
| `src/lib/domain.ts` | Every entity as a typed interface, with the reasoning for each field beside it, one module per section in `src/lib/domain/`, re-exported |
| `src/lib/store/` | The store — one module per table, and the migration list that is its shape |
| `src/lib/db.ts` | The façade over it: the default path, and one process-wide store |
| `src/lib/session-manager.ts` | Session specs per altitude and mode, live sessions, SSE |
| `src/lib/preambles.ts` | Every word the platform speaks to an agent, one builder per altitude |
| `src/lib/tools/` | The agent-facing MCP surfaces and what each may reach |
| `src/lib/context.ts` | The assembled context a session starts with |
| `src/lib/product-run.ts` | The platform-owned child process behind each repo's run |
| `plugin/afk/skills/` | The platform's skills, versioned with the platform rather than with the repo being worked on |
| `runner/` | What a session's Claude Code runs under, in a cell's pod, or as the dev server's scripted runner |
| `cell-agent/`, `mac-agent/` | A cell's one link to its hub, and a Mac's agent in the Mac service |
| `deploy/` | The hub and cell charts, the cluster base, the Terraform modules, and a worked example installation |
| `images/` | The runner, toolchain and builder images |
| `scripts/` | The dev server, probes and one-shot scripts |
| `docs/` | The install and provider guides, and the store's exported documents |

## Conventions

**Read `AGENTS.md` before writing UI.** It holds the design system rules that
bite — the Catppuccin token vocabulary, the never-hand-roll-a-primitive rule,
the touch-target sizes, and the one deliberate exemption (the session
transcript, which emulates the Claude Code VS Code extension).

Prose addressed to agents — preambles and skills — is code here, not markdown
files, and has its own rules and its own tests (`preambles.ts`,
`agent-prose.test.ts`).

## Release

Only a hub installs afk. Each landing on afk's main is built in the cell that
serves afk's client; the version in the status bar carries a dot when a newer
build is ready, and its panel offers **Prepare**, then **Install now**, which
delivers exactly the hub release Prepare evaluated. Nothing installs
unattended. A dev server (`scripts/serve.sh`) runs no release. See
`src/lib/release-train.ts` and
[Releasing afk](docs/store/architecture/releasing-afk.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
