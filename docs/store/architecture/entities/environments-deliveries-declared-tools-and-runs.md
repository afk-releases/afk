<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Environments, deliveries, declared tools and runs" (7778fb11-a962-4288-a028-a73daad15f4f); change it there. -->

# Environments, deliveries, declared tools and runs

### Environments

A product whose repo carries `.afk/environment.yaml` has **environments**
(AFK-637, [ADR 0063](../../adr/0063-a-products-environments-are-declared-in-afk-environment-yaml-and-deployed-into-afks-cluster.md)): its copies,
deployed in the cell that serves the product's client. **No product keeps an
integration** (AFK-5519 for afk, AFK-10070 for every product, decision 11 of
the release ladder's plan). From the `hub` delivery that carried AFK-10070's
change (afk 2b5020d) at 12:12 UTC on 26 Nov 2026, no landing deploys one: the lander asks for no deploy after
its push (AFK-10549 took out the restart seam, `landing-restart.ts` and
`restartOffQueue`, which Dev Squad's hub ran until the `hub` delivery that carried that change at 12:12 UTC on 26 Nov 2026), so a Do's landing wait ends at the push, and the hub's environments clock deploys none and every five
minutes takes down and forgets one still standing (`integrationRetired` and
`removeEnvironmentNow`: its namespace, row and room in the cell's
environments pool go), unless the `holder` on its row names who lets it go. The
integrations standing at that delivery's install are held for AFK-10395 by
migration `20261126000559_integration-held`, which runs then, since copies' fenced builds and
the vulnerability monitor still leant on them; nothing deploys a held one
but a client's move, at the commit it ran. `follows_main`, which AFK-5519
added, is still read and means nothing to an afk carrying that change; afk's
own file keeps `follows_main: false` (8c18a6f), since a hub older than it
reads the key absent as true and deploys afk-integration after a landing. What a copy deploys is the file's
images, chart and values, the `integration:` block's included, which keeps
its name.
There is no demo environment since AFK-1869: `demo: true` in the file is
refused with that reason, and since AFK-3739 the `environments` CHECK allows
only `integration` or a `do-` name. Their row (`environments`, one per
product and environment) is what afk last asked for and how it went; what
runs is read live. The run tools (`start_run`, `stop_run`, `restart_run`,
`run_output`) went with AFK-10070, since they reached integration alone, and
AFK-10549 took out what was left serving it: the run route
(`/api/products/[id]/run`, `environments/runs.ts`) with the acts it called
(a rollout restart, a stop, a start, a reset, AFK-7754, and an
environment's logs), Deployments' and Releases' environment controls, the
environment line Overview and a product's page read, a health wait met from
an environment's record (`environments/at-url.ts`, AFK-10049), the
`integration` version a delivery could name, and afk's integration running
its built releases (`releaseToRun`, `_integration` moved by
`keepRunningRelease`, AFK-5202). afk's copies run the hub
chart it declares ([afk's integration environment, its board and its
database password](../checkout/afks-integration-environment-its-board-and-its-database-password.md)).
A product that declares no environment has nothing to run: runs on the host
went with AFK-2282, and so did `set_run` and `remove_run`, which until then
refused every call (`RUNS_RETIRED`).

### Delivered environments change only through deliveries

A product's **delivery targets** (`delivery_targets`, AFK-636,
[ADR 0064](../../adr/0064-a-delivered-environment-changes-only-through-a-delivery-judged-in-code-by-the-ops-policys-deliver-lines.md)) are its stg, prd and
infrastructure workspaces: one row per product and name, a spec of kind
`kubernetes` (a deploy pointer branch, ArgoCD or afk rolling it out, a
registry, a config store, a migrations command), `terraform` (a Terraform
Cloud workspace), `terraform-job`, `helm`, `app-store`, `publish` or `vercel`
(a Vercel project's environment, production or a custom one, which a delivery
uploads the version's files to and Vercel builds, AFK-6274, ADR 0064's
amendment of 10 Nov), and, from the `hub` delivery that carried AFK-12419's change at 08:05 UTC on 2 Dec 2026, `registry` (an outside OCI registry a released version of afk is copied to, signed and by digest, ADR 0064's amendment of 2 Dec), and, from the `hub` delivery that carries AFK-13700's change, `node` (a one-node installation's node, its k3s upgraded or the node rebooted by a Plan the minted node upgrader writes for k3s's upgrade controller, only inside the target's own `window`, with the hub's backups good and its `cell` paused and at rest first; [The k3s node upgrader](../cells/the-k3s-node-upgrader-its-controller-its-plans-and-its-image.md)), with credentials as references. Only the user's yes on a
card writes one.

**What a `vercel` target reaches with the integration's token**, as AFK-6277's
live run on 13 Nov 2026 read it on a Pro team of Dev Squad's own: targets
`vercel-fixture-stg` (custom environment `staging`) and `vercel-fixture-prd`,
chain `vercel-fixture`, deliveries 26cc2672, c6eb8e6d, dd68514a, 2a4d0a9c,
30ee8ded and 4fe1bfd9 (the last a rollback). The integration holds Team Read
and Project Environment Variables Read/Write besides its deployment scopes.
- **Answered, as written:** the project and team ids from
  `GET /v9/projects/{name}?slug=`, `GET /v9/projects/{id}/custom-environments`,
  the file upload, the deployment's create and its READY state, production's
  serving build as the project's `targets.production`, and a deployment found
  again by `meta-afkDelivery`. Each delivery took 18 to 29 seconds.
- **Variables:** `GET /v9/projects/{id}/env` answers under the integration's
  `project-env-vars` scope, with no error, on every delivery after the first
  to each environment. It listed no changed variable, and the fixture project
  has none of its own, so the run shows the call is allowed, not whether
  variables the integration didn't make are visible to it.
- **Promote and rollback:** on every production delivery, verify's probe
  (`probeSwitches`, since removed by AFK-6278) got 404
  `not_found: Deployment not found.` from both
  `POST /v10/projects/{id}/promote/{dpl}` and
  `POST /v1/projects/{id}/rollback/{dpl}` at a deployment that can't exist.
  Vercel looks the deployment up before any scope check shows, so that probe
  read neither right. A rollback stayed a fresh build of the earlier commit, and stayed one until the `hub` delivery that carried AFK-11015's change at 08:12 UTC on 30 Nov 2026 (below).
  AFK-7039's `readSwitches` (in verify, on a production target outside the
  ladder; from the `hub` delivery that carried AFK-8349's change (afk 55278f9) at 06:58 UTC on 27 Nov 2026, verify
  calls neither switch again, and from the `hub` delivery that carried
  AFK-11015's change at 08:12 UTC on 30 Nov 2026 execute delivers production by promote) read the rollback right on
  `vercel-fixture-prd` delivery eb5cedf8 on 23 Nov 2026: the rollback to the
  build production served before answered 2xx, so the token may roll back.
  Vercel applies a rollback after answering it, and the read's promote of
  the new build, sent at once, answered 409 (`already the current production
  deployment`), so whether the token may promote is still unread. That
  rollback left production on the earlier build with its domains not
  following new builds, and evaluate refuses a production delivery while
  they don't. AFK-8349's first landing (afk 07f7f6e, on the hub from the
  `hub` delivery 5e5c7b48 at 01:12 UTC on 27 Nov 2026) made the read wait
  after its rollback until production served the earlier build, and let a
  production outside the ladder pinned to afk's own last build there
  through, with verify promoting the new build. On `vercel-fixture-prd`
  delivery 2b09859d (afk 2096053, from 85b8f2c) on 27 Nov 2026, that
  promote of `dpl_EmmQzxzpcYxnufY3BvCEZiKUrxQ7`, with production pinned to
  `dpl_Vw77HDQo2Pob3NBx6AQ5BL61sXLJ`, answered 2xx, and production then
  served the new build with its domains following new builds. **So the
  token may promote and may roll back.** From the `hub` delivery that
  carried AFK-11015's change at 08:12 UTC on 30 Nov 2026, a production delivery creates its build
  staged (`autoAssignCustomDomains: false` on the create), waits for READY
  and promotes it, a promote Vercel answers 409 counting as done, and a
  rollback to afk's earlier READY production build of the commit calls
  `POST /v1/projects/{id}/rollback/{dpl}` on it with no rebuild, where no
  variable of production changed since that build was made (from the `hub`
  delivery that carried AFK-12324's change at 20:00 UTC on 30 Nov 2026, only a build whose afk delivery
  to the target ended `delivered`, so never a staged build whose promote
  failed); evaluate then
  lets a pin through where production serves the commit afk's last delivery
  there left, and still refuses any other.
- **A custom environment's serving build was misread.** Vercel's deployments
  list ignores `customEnvironmentId`, so the kind read the project's newest
  READY build of any environment as what staging serves: dd68514a's evaluation
  named production's `dpl_2kxYMuKYP1DqduUPX8HCfLDcbnUk` as staging's.
  A deployment names its environment in `customEnvironment.id`. Since
  AFK-7037 the kind reads the environment's own `currentDeploymentAliases`,
  resolved to their deployment, and only where it has none the newest READY
  build whose `customEnvironment.id` names it; its log line says which.
  AFK-7052's live run on 15 Nov 2026 showed the fix: with production's
  `dpl_Vw77HDQo2Pob3NBx6AQ5BL61sXLJ` (85b8f2c, delivery 4fe1bfd9) the
  project's newest READY build, delivery d1f159c9 of 290bd84 to
  `vercel-fixture-stg` evaluated staging as serving its own
  `dpl_8mbmxpQ2aVGjxkNgkcizsKMJGfuc` (7338137), and verified
  `staging serves dpl_6Ut3jGnXZbND8Q5h9CxEgizyBvQc`. Both lines read
  `from no alias, so its newest READY build`: the fixture's staging, which
  has no domain of its own, has no `currentDeploymentAliases`, so only the
  fallback read has run live; the alias read is still unproved.
- **The build doesn't see its commit.** A build made from uploaded files gets
  an empty `VERCEL_GIT_COMMIT_SHA`, though the create passes the commit in
  `gitMetadata`. `VERCEL_DEPLOYMENT_ID` is set, which the fixture's
  `/api/health` returns beside it. Since AFK-7038 the create passes the
  commit as `AFK_COMMIT_SHA` in both `env` and `build.env`, so a product
  delivered by the `vercel` kind reads its commit from `AFK_COMMIT_SHA`, at
  build and at runtime; the fixture's `/api/health` answers it, falling back
  to `VERCEL_GIT_COMMIT_SHA`. Vercel takes both fields: AFK-7052's delivery
  d1f159c9 was created and built with them, and `/api/health` on the build it made
  answered `"commit":"290bd8453e3b8803621a44979b9ccad17e3f9599"`.
- **Addresses:** each deployment has its own URL, which the delivery logs.
  Production also answers at the team-scoped generated domain
  `<project>-<team>.vercel.app`. A custom environment has no stable URL
  without a domain of one's own, so a product that replays journeys at
  staging needs one. Every `*.vercel.app` host is reached only as an exact
  allow-list entry, never the suffix, which anyone can deploy under.
- **Deployment Protection** is off on the fixture project, so its health
  answers without a Vercel sign-in. Vercel's default would refuse it. A **delivery** (`deliveries`) is one row per evaluation:
target, version, the change set as items and as text, pins, who asked (session
and job), what it is, how it was judged and how it ended (`evaluated`,
`superseded`, `refused`, `declined`, `running`, `delivered`, `failed`, or
`interrupted`: afk restarted during it and didn't resume it, or nothing of it
ever ran on the target, as an App Store archive no Mac took within its bound,
which the adapter says by throwing `NeverRan`, AFK-8886; a retry of the same
change set reuses the Accept after either). From the `hub` delivery that
carried AFK-12493's change at 00:50 UTC on 1 Dec 2026, a delivery can also end `withdrawn`: its asker,
the session that evaluated it or another session of its role (`sameAsker`),
took it back unconfirmed with `deliver`'s `withdraw`, its judgement naming
the withdrawing session and why (`withdrawDelivery` in `delivery/deliver.ts`). The
accepted Ops policy's `deliver: <target> by <jobs>[, ask]` lines say who may
deliver where; `ask` puts the change set on the user's card. Releases shows
each target's last delivery as a place on its chain's row. Releases
(AFK-1659, `src/lib/releases-read.ts`) reads the same rows by place: each
target's last delivered version, its newest evaluated or running delivery past
it with its chain step's gates as `judgeChain` reads them now, and an open
stored delivery card as the gate that waits on a person. Beside a product's
chains or targets, each place its Ops schedule names a health URL for
(`stg_health`, `prod_health`) that no target reports, by the target's name or
its own `health` URL, is a group of its own, headed by the product's name,
with the commit and health the URL reports (`healthGroup`, AFK-9258).

A product's **delivery chains** (`delivery_chains`, AFK-1002) put its targets
in order, one chain per artefact. Each row holds:
- its steps, each naming the gates a version needs there;
- the repo every step's version is a commit of;
- its `baseline`: that repo's main when the user accepted the chain.

Each delivery carries its step's **evidence** (`deliveries.evidence`): a line
per gate, met or not, with any override. A target whose cluster **hosts**
other products' targets (`hosts` on its declaration, AFK-1141) adds a line per
hosted target, read from that product's chain: unmet while its promotion is
open, or a window or watch its step names is shut. From the `hub` delivery
that carries AFK-13700's change, a `node` target adds two lines of its own,
`node:window` and `node:backups`, which no override lifts and no rollback
passes (`nodeLines` in `delivery/node.ts`). The other records:
- A **commit verdict** (`commit_verdicts`) is one reviewing role's pass or
  fail, with a note, on one commit, the newest per role standing. No role
  records one since AFK-1751. The rows stay as history, and a standing pass
  from before still counts a commit as `role` under `verified`.
- A **range review** (`range_reviews`, AFK-1749,
  [ADR 0096](../../adr/0096-a-chain-step-reads-each-commits-verify-through-its-landing-and-one-release-verify-of-the-range.md)) is one release Verify of the range a delivery
  carries, read as a whole: its ranges per repo, its session, its state
  (`queued`, `running`, `passed`, `failed`, `lapsed`), its findings, the fix
  todos a fail filed, the commits it was asked to read as unverified, and the
  session whose delivery asked. A step naming `range` reads it. A step naming
  `verified` reads the landings that carried each commit
  (`landings.verification_id`) and counts each as `do`, `export`, `role` or
  `range` (`judgeRange`, AFK-1751). Those counted `range` are the ones the
  release Verify reads, so `verified` is met only beside `range`.
- A **delivery override** (`delivery_overrides`) is a Production approver's
  recorded say-so past one gate, for one version on one target.
- A **journey replay** (`journey_replays`, AFK-1867) is one journey's test run
  from outside against the build a delivery carries, in that build's place,
  with the commit it ran against and whether it passed. A step naming
  `journeys-replayed` reads it. A step naming `journeys-accepted` reads the
  journeys' recordings and people's acceptances, as
  [Journeys: production's journey gates and the Inbox](journeys/journeys-productions-journey-gates-and-the-inbox.md) says. Both hold with
  *no complete journey yet* while the version declares none.
- `commit_review_wakes` kept when each role's review last woke on a product,
  until AFK-1751 retired the review.

### Declared tools act on a delivered environment besides a delivery

A product's **declared tools** (`declared_tools`, AFK-991, ADRs
[0049](../../adr/0049-a-production-action-is-a-run-only-the-ops-manager-starts-gated-in-code.md) and
[0064](../../adr/0064-a-delivered-environment-changes-only-through-a-delivery-judged-in-code-by-the-ops-policys-deliver-lines.md) as amended) are one row per
product and name. A spec is one of two kinds. A **command** spec holds:
- the deployed workload it execs into (`deployment/api`, optionally a container);
- an argv with `{arg}` placeholders, run with no shell;
- an argument schema, where an `ask` argument makes a call that supplies it wait on the user's yes each time;
- per step (a `kubernetes` delivery target), the context and namespace, the credential (a kubeconfig delivery secret; `null` only where the step's own target runs on afk's access), and the `jobs` that may call it there.

An **afk tool** spec (`{ afk, description, config, steps }`, AFK-1001) names one of afk's own tools. It is afk's code, run on afk's server as the step's credential, so the session never holds the credential. The tool fixes its arguments, and the config is what the card shows (`src/lib/afk-tools/`):
- `terraform-plan`: a plan-only run, at a commit on main.
- `terraform-apply`: re-applies only the step's delivered version. A delete, a replace or a node pool's roll waits on the ask argument `destroy`. Plan and apply never share a credential on one step.
- `restore-drill`: a Job in a pre-made scratch namespace, with named Secrets copied in from the step. The namespace is emptied before and after.
- `prune-registry`: AFK-792's prune, for `products/<slug>/**` only, never `delivered/**`.
- `prune-buildkit`: only where the step runs on afk's own access.
- `mint-asc-token`: Apple's `scope` claim on one app. Each entry is parsed (`onOneApp`, AFK-2194): it passes only where the path's first resource is `apps/<app>`, or as a GET on a collection the code lists as taking `filter[app]` (`builds`, with Apple's reference page), filtered to that app alone; any other `filter[app]` value, any other spelling of that key (`filter[app][]`, `filter[APP]`), and any character outside an allowlist (`%`, `#`, `;`, `.` segments), is refused. The record keeps the token's fingerprint, never the token.
- `mint-graph-token`: a certificate's client assertion. The record keeps the token's fingerprint, never the token.
- `mint-argocd-token` (AFK-1081): an ArgoCD project role's token, minted as the step's credential (an ArgoCD API token with `projects, update`) and written into the client's delivery secret that the config names, for a target ArgoCD syncs. It goes to no session: the record and the caller get the secret's reference, the token's id, issued-at, expiry and fingerprint. Its term is 1 to 365 days. `replace` writes over the secret and then revokes the replaced token by its issued-at, and is refused while a delivery reading that secret runs. A token whose store fails is revoked. `stub://argocd` (`delivery/argocd.ts`) is the fixture board's stand-in.
- `db-query`: one SELECT through a port-forward from afk's server, as a read-only role. On a step only the ops manager may deliver to, only number, boolean and date columns leave.
- `dns-check`: the DNS resources in a Terraform Cloud step's state, asked of every authoritative nameserver and the parent's delegation.
- `rollout-restart`.
- `take-base-backup` (AFK-12382): from the `hub` delivery that carried AFK-12382's change at 20:42 UTC on 4 Dec 2026, one base backup of the hub's afk-pg taken now, for the day a nightly fails (`afk-tools/base-backup.ts`). It lists the step namespace's Backups and refuses while any of Cluster afk-pg has a phase other than completed or failed, the empty phase included; otherwise it makes Backup `afk-pg-taken-<UTC YYYYMMDDHH>` as ScheduledBackup afk-pg-nightly takes it (the barman-cloud plugin, on the primary, labelled `cnpg.io/scheduled-backup: afk-pg-nightly`, so the backup reader counts it and the schedule waits for it), and a second take in the same hour meets AlreadyExists. It takes no config and no arguments. It runs as afk-pg's backup taker, which the cluster-base bundle makes where hub.env says `AFK_PG_BACKUP_TAKER=true` (`deploy/cluster-base/pg-backup-taker.yaml`): a Role in the hub's namespace with create, get and list on Backups alone, no token Secret but the hour's tokens afk-hub mints (`minted:afk-pg-backup-taker/afk-pg-backup-taker`), and an admission policy that admits only that one Backup. The Ops policy of each installation says when it may be called.
- `restart-pg-replica` and `remake-pg-slot` (AFK-14112): from the `hub` delivery that carried AFK-14112's change at 10:47 UTC on 22 Dec 2026, two acts a replica of the hub's afk-pg cut off from its primary needs (`afk-tools/pg-replica.ts`). Each takes `apply`, an ask argument: a call without it reads Cluster afk-pg, applies every refusal and says what it would do, changing nothing, and a call with it runs only on the user's yes. Neither takes config. Both refuse while Cluster afk-pg carries `cnpg.io/reconciliationLoop: disabled`, names no current primary, or names a target primary other than its current one.
  - `restart-pg-replica`, from the `hub` delivery that carried AFK-14112's change at 10:47 UTC on 22 Dec 2026: given `instance`, it deletes that pod (`--wait=false`), so CloudNativePG makes it again with a new address, refusing besides the current or target primary, an instance the Cluster doesn't list, and any call while another instance reads not ready (outside `status.instancesStatus.healthy`), then reads the Cluster every 5 s for up to 180 s, for the instance to leave the ready ones and come back, and says what it read either way; it runs as afk-pg's replica restarter, `minted:afk-pg-restarter/afk-pg-restarter`, whose Role deletes pods afk-pg-1 and afk-pg-2 and gets Cluster afk-pg, by name, alone.
  - `remake-pg-slot`, from the `hub` delivery that carried AFK-14112's change at 10:47 UTC on 22 Dec 2026: given `slot`, a `_cnpg_` name, it reads the primary's `_cnpg_` slots through the board's own connection (`store/replication-slots.ts`, as the stream group reads them, since on the hub's step afk-pg is the board's own store), refuses unless the slot is that of a replica the Cluster lists, inactive, and the only inactive `_cnpg_` slot, and then makes CloudNativePG drop and remake it by its own switch: it patches `spec.replicationSlots.highAvailability.enabled` to false, which drops every inactive HA slot, waits up to 180 s for the slot to go, patches it true, retried up to five times until a read of the Cluster shows it true, which is the change that makes the operator make the slot again, and waits up to 180 s to read it made.
  - From the `hub` delivery that carried AFK-14112's change at 10:47 UTC on 22 Dec 2026, a `remake-pg-slot` call whose off patch answers a failure, which a timeout can give after the server took it, reads the Cluster again and, unless it reads the switch on, turns it on as after a drop; where the switch can't be turned on again, its output says the Cluster is left with HA slots off and names a call with `apply` as the way back, since a call that finds the Cluster's HA slots off drops nothing, reads no slot and only turns the switch on, retried and read back as above (a dry run says it would).
  - From the `hub` delivery that carried AFK-14112's change at 10:47 UTC on 22 Dec 2026, `remake-pg-slot` runs as afk-pg's slot keeper, `minted:afk-pg-slot-keeper/afk-pg-slot-keeper`, whose Role gets and patches Cluster afk-pg alone and whose admission policy admits an update that changes nothing but that field. No Postgres login can do this: `pg_drop_replication_slot` needs REPLICATION, which under CloudNativePG's `wal_level=logical` also decodes every change.

  From the `hub-bundle` delivery that carried AFK-14112's change at 18:37 UTC on 21 Dec 2026, the cluster-base bundle makes both identities where hub.env says `AFK_PG_REPLICA_TOOLS=true` (`deploy/cluster-base/pg-replica-tools.yaml`), refusing that switch without `AFK_DELIVERERS_MINTED=true`, with no token Secret but the hour's tokens afk-hub mints. The Ops policy of each installation says when either may be called.
- `terraform-throwaway` (AFK-3162): plans, applies or destroys a throwaway of one of the step's repo's roots in an installation's sandbox subscription, as its sandbox runner, from a commit on main or the calling Do's own `s/<ref>/` branch. A throwaway is one resource group, `<prefix><ref>-<name>`, which the executor makes and tags with its todo and the time it must be gone by (`lifeHours` after its first apply). The config names the runner's namespace and service account, the subscription, the state container, the spend line, the sandbox's proxy and mirror by IP, the roots by name, and what every root gets in `var.throwaway`. afk itself uses the same route and config for a full copy of afk (AFK-3161, `environments/full-copies.ts`). It applies the `throwaway/copy` root at main as group `<prefix><ref>-copy` or `-verify`, or `-copy2` for a Do's second copy since the `hub` delivery at 18:24 UTC on 25 Nov 2026, or `-kind` and `-kindv` for a kind copy from the `hub` delivery that carried AFK-6948 at 22:33 UTC on 25 Nov 2026, recording each apply and destroy as a call of this tool by job `afk`. Since the `hub` delivery at 13:58 UTC on 25 Nov 2026 that carries AFK-9922, each install phase (base, rest) and the guard it runs after are calls too, and so is each step of an installation's move since the `hub` delivery at 18:24 UTC on 25 Nov 2026, by job `afk`, under tool `afk:copy_phase`, its step the copy's group rather than the sandbox's, so a phase holds no delivery to hub-infra and its end wakes no Promote there (`recordedPhase`, AFK-9922), which no declaration can take: `args.phase` names `install-base`, `install-rest`, `guard`, or a move's step as `move-keys`, `move-export`, `move-import` or `move-nightly`, or `move-rejoin` from the `hub` delivery that carried AFK-10931's change at 16:58 UTC on 27 Nov 2026, or a delivery of a second commit into the copy as `move-deliver` from the `hub` delivery that carried AFK-13415's change at 23:01 UTC on 8 Dec 2026, and the output is the phase Job's peak line (`job <ns>/<name>'s memory peaked at <x> of its <limit>`) and, where it failed, why and its last 40 lines. The apply also mints the copy's admin credential (`AFK_ADMIN`). After the copy's install, afk's own fixed guard (`copyGuardJob` in `delivery/throwaway-job.ts`) reads and applies `afk-no-metadata` again with that credential, in a Job shaped like the install's, so the sandbox runner's sign-in never reaches a copy once branch code holds it.
  - **Before its Job starts**, afk refuses a call from no Do, a commit on neither main nor the caller's branch, an apply while the sweep hasn't run in the last two hours, and what `delivery/throwaway-checks.ts` reads in the root and every module packed beside it: a provisioner, an `external` or `http` data source, a module from anywhere but the packed tree, a `.tf.json` file, a backend other than azurerm, and a provider missing from the root's lock file or locked at a source or version afk's list doesn't hold.
  - **Afk's list** is `deploy/terraform/throwaway/providers.json`, each provider at one version and Terraform itself at one (at two, 1.17.3 and 1.16.7, at a commit carrying AFK-13922's change) for linux_arm64, with each zip's sha256 from its publisher's signed `SHA256SUMS`, which `providers.sh` checks against a pinned key. Never from a root's lock file. At a commit carrying AFK-13695's change the list names linux_amd64 builds beside them, at the same versions and checked the same way, and since the `hub` delivery that carried it at 11:57 UTC on 11 Dec 2026 `throwaway.sh` takes the builds for the arch of the node it runs on (`own_providers`, by `uname -m`) and refuses an arch the list lacks for any source, never running another's under emulation.
  - **Its Job** (`delivery/throwaway-job.ts`, `deploy/terraform/job/throwaway.sh`) runs azure-cli's image by digest in the runner's namespace, as its service account, with no Kubernetes token. A run that carries a packed tree (plan, apply) runs on the Terraform pool, arm64, under its toleration; list, delete and destroy carry none and run on the system pool (`kubernetes.azure.com/mode: system`), asking 20m CPU, so the sweep's ten-minute clock never holds the Terraform pool's node up (AFK-5286). Since the `hub` delivery that carried AFK-13695's change at 11:57 UTC on 11 Dec 2026, those two places are AKS's defaults (`DEFAULT_PLACEMENT`), and the hub chart's `throwaway.placement`, `{ tree?, calls? }` each `{ nodeSelector, tolerations? }`, reaches the server as `AFK_THROWAWAY_PLACEMENT` and names its own in their place (`throwawayPlacement`), as one node with no AKS pools does; a value that doesn't parse fails the run, saying so. Since the `hub` delivery that carried AFK-9922's last landing (afk 961f52c) at 00:39 UTC on 10 Dec 2026, a run that carries a tree asks 320Mi with a 640Mi limit (`TREE_RUN_RESOURCES`, from the tree runs' held peaks of at most 237m and hub-infra's plan at 263m), no longer a Terraform executor Job's size, which asks 768Mi with a 1536Mi limit (`JOB_RESOURCES`, from the AWS rehearsal roots' held peaks of at most 638m). Since the `hub` delivery that carried AFK-9922's Job sizes at 18:11 UTC on 2 Dec 2026, a run that carries no tree asks 32Mi with a 64Mi limit (`ARM_CALL_RESOURCES`, from the destroys' peaks of 6m to 10m), and the record of a sweep keeps the peak line of its list Job as well as a delete's. A full copy's install, guard and move Jobs (`copyJob`; the move's, AFK-10068, `copyMoveJob`) take the apply's placement too, asking 200m CPU and 256Mi with a 512Mi limit (`COPY_JOB_RESOURCES`, from the phases' peaks of at most 161m, since the `hub` delivery that carried AFK-9922's Job sizes at 18:11 UTC on 2 Dec 2026), up to an hour a phase, so the Terraform pool also holds a node while a copy installs; `tool_calls` records the copy's apply and destroy under this tool, its install and guard phases under `afk:copy_phase` since the `hub` delivery at 13:58 UTC on 25 Nov 2026 that carries AFK-9922, and each step of an installation's move there too since the `hub` delivery at 18:24 UTC on 25 Nov 2026. Neither pool runs a session. The runner's projected token, an hour's, is the `auth` sidecar's alone (`token-server.py`), which serves Azure's managed identity endpoint on the pod's loopback. The sidecar runs as uid 1001 (`AUTH_UID`) and the pod under the runtime's seccomp profile, so the Job passes Pod Security's restricted profile (AFK-2703). The run's container, where Terraform runs branch code, runs as uid 1000 with no token file or variable, and every provider and the state backend signs in through that endpoint, so `file()` reads no credential. Its egress is the sandbox's proxy, and its Terraform and providers come from the mirror, each checked against the list again. It reads the month's spend and refuses an apply at or past the line, or where it can't be read. It refuses a plan that touches Microsoft.Consumption or makes a resource group. For each AKS cluster in the group, it mints a token through ARM's runCommand for a ServiceAccount whose roles read no Secrets, bind no roles and make no tokens or identities, and seals it to a key afk makes for the call.
  - **The Do's kubeconfig** is a mode-600 file, `<group>-<cluster>.kubeconfig`: in its scratch directory on afk's own machine, and in a cell its session's file in its pod (`putSessionFile`, AFK-3581). The record and the reply carry only its path, and a destroy removes it.
  - **In a cell, the Do reaches the cluster through its gateway** (`gateway/throwaway-routes.ts`, the copy driver's pattern). The apply writes a route into the `throwaway_routes` setting for the cluster's exact API host, inspected against the cluster's own CA. The cell's orders then give that host to the calling session's pods alone. The gateway alone holds the token and puts it in as the bearer. The kubeconfig names the gateway's CA (`/afk-secrets/gateway-ca.crt`) and carries a placeholder bearer, never the token. Another session's CONNECT to that host gets 403. Destroy, the sweep and the todo closing each take the route out. An apply still running when the sweep deletes its group opens its routes once its Job ends, after the sweep closed them, so after every sandbox of a product has listed cleanly the sweep also closes that product's routes to any group no listing holds, or that Azure lists as `Deleting`, and the bearers recorded for them. It closes only routes opened before the first listing began (the `opened` stamp in `throwaway_routes`), so an apply that made its group after that listing keeps its routes (`closeUnlistedThrowawayRoutes`, AFK-5134).
  - **The cluster's pods can't reach the metadata endpoint.** The same runCommand applies a CiliumClusterwideNetworkPolicy, `afk-no-metadata`, that denies egress to 169.254.169.254/32 for every pod outside `kube-system`. The Do's role can't read or change it.
  - **Each throwaway sits in a slot of the sandbox's network** (AFK-4510). That network is `afk-sandbox-net`, made by the installation's bootstrap. Its only way out is the egress appliance's allow-list, and what guards it is held where the runner can't change it.
    - The config's `slots` name each slot's node subnet and API server subnet. The executor gives a new throwaway the first slot no group's `afk-slot` tag holds, and checks once the group is made that no other group took the same slot. From the `hub` delivery that carried AFK-10985's change at 16:58 UTC on 27 Nov 2026, a plan that made its group deletes the group, its state with it, when the run ends, however it ended, so only an apply's group holds a slot for its life; a plan of a group an apply made leaves it be.
    - The root gets the slot in `var.throwaway` (`slot`, `node_subnet_id`, `api_subnet_id`). `hub-infra` passes it to `aks-hub` as `subnets`: userDefinedRouting through the appliance, and a VNet-integrated API server.
    - An apply is held by no todo. A cluster on loadBalancer outbound, or anything else with a way out of its own, is refused by the sandbox's policies.
    - **An apply reads the appliance's allow-list state** (AFK-9162). The appliance reads its list each minute and keeps the one in place when a read fails. It writes the list's state (`read_at`, when a list it read was last put in place; `tried_at`; and the last failure as a reason from a fixed set, with the HTTP status and ARM's error code, never message text), and nginx serves that file on port 80 to Host `afk-egress-list` alone (afk-deploy's `terraform/bootstrap/egress_list.py`). After an apply, the executor finds the appliance by the next hop the slot's route table names for 0.0.0.0/0. The runCommand that mints the first cluster's kubeconfig also asks the appliance for that state, and the executor prints one `AFK-EGRESS-LIST` line: the state with the pod's clock beside it, or why there is none. A throwaway with no cluster gets no reading. `egress-list-reading.ts` judges the line: stale where the list in place was more than ten minutes old at the reading, or never read. The apply's reply and record carry the line and its words.
    - **A cluster is made only on a fresh list** (AFK-9263). Before applying a plan that creates an AKS cluster in a slot, the executor reads the same state with no cluster yet to read it from. Under the Ops policy's *Places for proofs* (AFK-9286) it makes one VM by ARM in the throwaway's own group and slot subnet (`afk-egress-read`: Standard_D2s_v6, Canonical ubuntu-24_04-lts, no identity, no public IP, an ed25519 admin key made for the run whose private half is deleted unread), runs afk's own `EGRESS=` read there by ARM's managed run command (`virtualMachines/runCommands`), and deletes the VM, its NIC and its disk before anything else runs, through an EXIT trap where the read stops short. It refuses the apply, exit 3, where the appliance gives no state, its last read failed, it has never put a list in place, or the list is older than ten minutes, and where the VM can't be made or asked. It prints `AFK-EGRESS-READ` (what waits on the read), `AFK-PROBE` (each delete's outcome) and `AFK-EGRESS-PRE` (the state), a prefix of its own, so the reply's words read only the after-apply `AFK-EGRESS-LIST`, while the alert reads both (AFK-9426). The record keeps all three.
    - The guards, and what was proved against them, are on AFK-4510's record.
  - **Destroy** deletes the group through ARM, any `MC_` node group AKS left, and the group's state. It is never refused.
  - **The sweep** (`throwawaySweepClock`, every ten minutes) lists every group in the sandbox as the runner. It deletes, as destroy does, each that is past its expiry, untagged, on a closed or unknown todo, a node group no cluster manages, or not a throwaway's group at all. It keeps the config's `keep`, Azure's own groups, and a todo it couldn't read until the next sweep. Each sweep is a call of the tool in its record, by job `clock`, which is what an apply reads (`afk-tools/throwaway-swept.ts` holds the gate's terms). The first sweep a process records on a product makes a `throwaway_sweep` alert source there, *Sandbox sweep failing* (`throwaway-sweep-alert.ts`, AFK-4830): one group per tool and step, `throwaway_sweep:<tool>:<step>`, bad from the second failed sweep in a row or once no sweep has ended ok for an hour, half the apply's window, and good once one ends ok. Its details name the first and newest failed calls, the last ok sweep, when applies are refused from, the output's last lines and a runbook, so the ops manager's alert poll wakes on it well before applies stop. The same source reads a second group per tool and step, `throwaway_egress:<tool>:<step>` (AFK-9162), from the reading with the newest `seen_at` among the step's calls, of either the `AFK-EGRESS-PRE` or the `AFK-EGRESS-LIST` line, a tie going to the newer call (AFK-9426): an apply that started first can print its after-apply line hours after a later refusal, and a line with no state is no reading. It reads bad where that reading found the list stale, with the call, which line it was, the appliance, `readAt`, the failure and a runbook that says a stale list also refuses every cluster apply in a slot, and good once a read before or after an apply finds the list fresh. From the `hub` delivery that carried AFK-11138's change at 08:12 UTC on 30 Nov 2026, the same source reads a third group per tool and step, `throwaway_spend:<tool>:<step>` (`throwawaySpendReading`), from the newest `AFK-SPEND: <spent> <currency> this month, against <line> <currency>` line an apply on the step printed this UTC month among the calls read: its pace is the spend spread over the whole month from the month's start to that call. It reads bad, naming the spend, the pace, the line and the day the pace reaches it, where the pace reaches the line, judged only once the month's first day has passed (`SPEND_PACE_FROM_MS`), or where the spend is already at it; good below, and good in a new month until an apply reads its spend. The calls it reads are the tool's newest 500, which sweeps fill in about three and a half days, so where none of them carries a spend line and none is older than the month, it reads nothing and the group keeps the state it last read.

Each needs a kind of step: `kubernetes`, `terraform`/`terraform-job`, `terraform` alone, or any step name for the tokens and the registry prune. `rollout-restart`, and from the `hub` delivery that carried AFK-12382's change at 20:42 UTC on 4 Dec 2026 `take-base-backup` too, and from the `hub` delivery that carried AFK-14112's change at 10:47 UTC on 22 Dec 2026 `restart-pg-replica` and `remake-pg-slot` (each marked `helm` in `afk-tools/types.ts`), may also sit on a `helm` step, such as `stg-hub` for a soak's restarts (AFK-5517) or `hub` for a base taken after a failed nightly, but only where its declaration names the workload's namespace and a credential of its own: never null, and never the one the step is delivered with, which installs everything there. Its context defaults to the target's. Every other kubernetes-run tool is still refused on a helm step.

Only the user's yes on a card (`set_tool`, `remove_tool`) writes one; until
the `hub` delivery that carried AFK-13479's second landing at 00:23 UTC on
11 Dec 2026, its tool declaration (afk 6bcceecb2, its first landing, carried
none of it), every `set_tool` got its Question. From that delivery, one other
yes writes one,
once: a person's Accept of an amendment that carried the declaration in
`tool` (`file_trust`, `draft_amendment`; the Amendment item shows it in full
under *The tool it declares*), spent by a `set_tool` from the ops manager or
the session that filed the amendment, matching its name and spec word for
word, with no Question of its own. From the `hub` delivery that carried
AFK-13479's second landing at 00:23 UTC on 11 Dec 2026, `tool-licence.ts` decides
that on the Security standard's *Card answers* terms (AFK-13484) from stored
records: the Accept a person's, never a fixture identity's, under 14 days
old, the section it changed unchanged since, no write of that name since,
and spent once (`tool_spent_at`). From the `hub` delivery that carried
AFK-13479's second landing at 00:23 UTC on 11 Dec 2026, every set, change and
removal is a `tool_writes` row naming the calling session, and for such a
write the amendment and the person whose Accept it rests on.
On a step only the ops manager may deliver to (by the accepted Ops policy's
`deliver:` line), only `ops_manager` may call it, and that is checked at
declaration and again at every call. One job no session has stands beside
it: `afk`, afk itself, which calls a tool to restart a staging place for the
restarts a `soak:` line names (AFK-5515, `delivery/soak-runs.ts`). A step may
list `afk` only where its target is a staging place (`place.rung: staging`),
so no declaration on prd can, and its calls are rows with job `afk` and no
session. Every allow and refuse of who may call, set_tool's and call_tool's
alike, sits in `tool-callers.ts`, a guardrail file (AFK-9861): a step's jobs,
the ops-manager-only rule, `afk` on a staging place alone, the caller's job
as the store records it (`callerOf`), and the wait on the user's yes for
each ask argument. `declared-tools.ts` builds, runs and records a call it
allows. A **tool call** (`tool_calls`) is one row
per attempt, whatever came of it: `running`, `ok`, `failed`, `refused`,
`stored` (its ask card waits in the Inbox) or `declined`. Each row holds the
session, job, arguments, the argv as it ran, the exit code and the output,
whole up to 200 lines and past that its first and last 100 with a line
between them saying how many it cut (`keptOutput`, AFK-8984). `list_tools`
and `list_deliveries` answer a page of calls or deliveries, and `more.before`
where older ones follow, which reads the next page. Whatever the page,
`list_deliveries` gives each target its `lastReceived`, the newest
delivered delivery to it (`lastDelivered`), and lists the product's
environments as their rows stand, each commit's subject and `Afk-Todo`
read by `commitOf`, with no health read (AFK-10239). A named target cuts
the answer to that target and the chains with a step on it, and each
listed delivery carries its change set and evidence summarised and the
end of its output (`listed` in `tools/delivery.ts`); `delivery` names one
by id for its record whole (AFK-10532). A destructive migration's backup and rehearsal evidence is a
passing call on that step of the tools the target's `migrations` names. A
product's Settings has a Tools card listing its tools and recent calls, and
the ops manager's tab lists Tool calls.

**A command in a session's own copy** (`run_in_copy`, AFK-4977,
`environments/command.ts`) is no declared tool, but its calls are rows of
the same table, under tool `afk:run_in_copy`, which no declaration can take
since a declared tool's name has no colon. Its step is the environment's
name, and its arguments the workload and container. A Do or a Verify calls
it with an environment, a workload and an argv, and afk runs it through the
cell's `env-exec` as the environment's deployer. It refuses, and records the
refusal, unless the environment is deployed and is a copy the session holds
(`pinned_copy`), a copy following one of the `s/<ref>/` branches of
its todo (`own_environment`), or a `do-<ref>` of its todo left from before AFK-5508.
A row's exit code is the command's own. A call where kubectl gave none
fails with no exit code, its reason saying why, and a reason also says
where the output was cut to its tail. A call past ten minutes answers
`running`, and `run_in_copy` or `call_tool` given its id reads it again.
Its rows reach the SIEM's `declared_tool` stream, show on the Tools card,
and are taken over as interrupted at a restart, as declared tools' calls are.

**Values into a Secret of a session's own copy** (`put_in_copy`, AFK-7610,
`environments/copy-secret.ts`) are recorded the same way, under tool
`afk:put_in_copy`, its step the copy's name, its arguments the Secret and
its keys, and its argv `secret/<name>` and the keys: never a value. Main's
`.afk/environment.yaml` names under `copy_secrets` each Secret a copy may be
given, with its `keys` and the workloads to `restart` (`deployment/`,
`statefulset/` or `daemonset/`). A Do or a Verify names a copy, the Secret
and, for each key, a file on its own machine: a credential file its job
holds, or one it wrote during its drive. The runner carries each file's
bytes beside the call (`put_in_copy` in `namedPaths`), and the hub holds
them in memory for that call alone, never on disk (`holdValues` in
`uploads.ts`). It refuses and records the refusal unless the environment is
a deployed copy that the session holds, or one following the branches of
its todo (the same `notYours` as `run_in_copy`, in `environments/copy-holder.ts`,
so never integration nor an old `do-<ref>`), and
the Secret and every key are declared in main's declaration, read from the
lander's checkout of main, never a branch's. `copy-holder.ts`,
`copy-secret.ts` and `do-name.ts` are guardrail files (AFK-9707), so a
change to either bound waits for the Security lead's verdict. The cell's `env-secret` writes the
keys as the copy's deployer, then restarts the declared workloads and waits
up to five minutes each for them to be ready; a workload that isn't fails
the call, written. The Secret goes with the copy. A redeploy whose chart
renders that Secret puts it back as the chart has it, so a Do calls again.

**The log of a session's own copy** (`read_copy_log`, AFK-13434,
`src/lib/copy-log.ts` and `tools/copy-log.ts`) is recorded the same way
from the `hub` delivery that carried AFK-13434's change at 07:31 UTC on 9 Dec 2026, under tool
`afk:read_copy_log`, its step the copy's name, its arguments the `pod`,
`minutes`, `lines` and `grep` asked, and its output only how many lines came
back, how many more matched and how many were withheld: never a line. It
refuses and records the refusal under the same `notYours`, then asks the
copy's cell for `env-logs` ([Environments](../cells/environments.md))
and, on read_hub_log's terms (AFK-4102), redacts each line and masks People
before its `grep` is matched, keeping the newest 500 lines and 256 KB at
most. A cell that couldn't be asked within its minute fails the row, with
its words redacted. Both files are guardrail files beside `hub-log.ts` and
`cell-read.ts`.

### What is left of runs

`production_action_runs` keeps the history of the production actions
(AFK-498) that ran before declared tools; an operation on a delivered
environment is a declared tool (above, and
[ADR 0049](../../adr/0049-a-production-action-is-a-run-only-the-ops-manager-starts-gated-in-code.md) as amended). The
`product_runs` table, the runs a Mac's afk declared, stays in the schema, and
nothing reads it.
