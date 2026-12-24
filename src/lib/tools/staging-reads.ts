import { z } from "zod";
import { filedCall, getProduct, getTodo, todosByKeys } from "../store/bound/products";
import { acceptanceAtClose, filedTextOf } from "../store/bound/todo-history";
import { policyDocsFor } from "../store/bound/docs";
import { guardOfText } from "../lander";
import { bodyAsFiled } from "../todo-kind";
import { log } from "../log";
import { redactValue } from "../redaction";
import { currentRules } from "../redaction-rules";
import { copyEgressForReplay, copyForReplay, copyStandardForReplay, type ReplayCopyReads, type StandardCopyReads } from "./replay-copy";
import { getEgressEntry } from "../store/bound/egress";
import { normalHost } from "../gateway/allow-list";
import { getSession } from "../store/bound/sessions";
import { isPlatformProduct } from "../history/reach";
import { endProofLease, leaseProofDriver } from "../gateway/proof-driver";
import { mintReplayCopySeal } from "../gateway/environment-token";
import { STANDARD_COPY_TITLE, UNSEALED_TODO_CHARS } from "../gateway/environment-driver";
import { stagingDriversOf } from "../gateway/staging-driver";
import { POD_CA } from "../cells/pod-boot";
import { endStagingClusterLease, leaseStagingCluster, STAGING_READER, stagingClusterCarried, stagingClustersOf } from "../gateway/staging-cluster";
import { putSessionFile, withdrawSessionFile } from "../session-files";
import { defTool, type HarnessTool } from "../harness-tool";

/** The session a Do on afk's own product holds, or why a lease is refused. */
async function afkDo(opts: { productId: string; sessionId: string }, refusal: string) {
  const session = await getSession(opts.sessionId);
  if (!session) throw new Error("this session is not known to afk");
  const todo = session.altitude === "todo" ? await getTodo(session.attachId) : null;
  const product = await getProduct(opts.productId);
  if (session.job !== "do" || !todo || todo.productId !== opts.productId || !product || !isPlatformProduct(product)) throw new Error(refusal);
  return product;
}

/** Why `staging_reads` refuses a session. */
const READS_REFUSAL = "only a Do, the UX manager or a UX pass on afk's own product leases a read of staging's board";

/**
 * The product a session that may read staging's board is on (AFK-10329): a
 * Do on afk's own product, or afk's UX manager or a UX pass on afk's own
 * product, which walk staging's board in place of afk-integration.
 */
async function afkReader(opts: { productId: string; sessionId: string }) {
  const session = await getSession(opts.sessionId);
  if (!session) throw new Error("this session is not known to afk");
  if (session.job !== "ux_manager" && session.job !== "ux") return afkDo(opts, READS_REFUSAL);
  const atProduct = session.altitude === "product" && session.attachId === opts.productId;
  if (!atProduct) throw new Error(READS_REFUSAL);
  const product = await getProduct(opts.productId);
  if (!product || !isPlatformProduct(product)) throw new Error(READS_REFUSAL);
  return product;
}

/**
 * `staging_reads` (AFK-6794): a Do on afk's own product leases a proof's
 * read-only driver for afk's staging board, so it reads what a proof made
 * there with no person and no credential of its own (`gateway/proof-driver.ts`).
 * afk's UX manager and a UX pass on afk lease it too, to walk the board
 * (AFK-10329), and nothing else here.
 */
function stagingReadTool(opts: { productId: string; sessionId: string }): HarnessTool {
  return defTool(
    "staging_reads",
    "Lease a read-only way onto afk's staging board for this session (AFK-6794), to read what a proof made there, or walk the board as a UX pass does: its fixture todos, sessions and transcripts, Inbox, documents, Model accounts and pools cards and a product's connections. Only a Do, the UX manager or a UX pass on afk's own product may call it. The hub signs a read-only driver token for the staging place's host, named by afk's own delivery chains, and your cell's gateway puts it in on your requests to that host alone, so you hold no credential: `curl https://<host>/api/...` through your proxy as you reach anything else. Staging's board takes it as a machine at Member that reads alone: GET and HEAD only, never Settings, people, credentials, egress, a machine's routes or an answer, so a write is refused (a 403 naming why). It lapses at `expiresAt`, five minutes short of two hours after you lease it, so your cell's gateway has stopped putting it in by then, or when your session ends or rests, whichever comes first: call again to renew it. It answers once every replica of your cell's gateway carries the lease, which can take a minute or two, so your first request after it gets through; where it gives up after five minutes, `waitingOn` names what the gateway still waits on. Returns the place, its host, its URL and when it lapses. `place` names a staging target where afk's chains have more than one. `end: true` ends your lease, answered once every replica of your cell's gateway has stopped putting its tokens in, so a request after it goes out without them; where it gives up after five minutes, `waitingOn` says what the gateway still waits on.",
    {
      place: z.string().min(1).max(80).optional().describe("The staging target to read, where afk's chains name more than one (stg-hub)"),
      end: z.boolean().optional().describe("End your lease now"),
    },
    async ({ place, end }) => {
      const product = await afkReader(opts);
      if (end) return JSON.stringify(await endProofLease(product, opts.sessionId));
      return JSON.stringify(await leaseProofDriver(product, opts.sessionId, place));
    },
  );
}

/**
 * What afk's UX manager and a UX pass on afk are served of staging's board
 * (AFK-10329): its reads alone, never its steps or a replay's copy.
 */
export function stagingWalkTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [stagingReadTool(opts)];
}

/**
 * A Do on afk's own product: `staging_reads`, and `staging_steps` (AFK-7224),
 * which leases a proof's steps there the same way, and with them the GitHub
 * fixture organization's writes (AFK-9602), and `copy_for_replay`. Steps and
 * copies refuse every other job and every Do on another product.
 */
export function stagingReadsTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    stagingReadTool(opts),
    defTool(
      "staging_steps",
      "Lease a way to take a proof's steps on afk's staging board for this session (AFK-7224): open a fixture product's pages, take screenshots, switch a fixture role off and on, and the other presses a proof needs, in place of the user. Only a Do on afk's own product may call it. The hub signs a steps driver token for the staging place's host, named by afk's own delivery chains, and your cell's gateway puts it in on your requests to that host alone, for any method, so you hold no credential: drive `https://<host>/` in your browser, or `curl` it, through your proxy as you reach anything else. Staging's board takes it as a machine, never a person, and as Admin of its fixture clients and products alone, never of All clients, and only where its store holds the fixture seed's stamp. Your lease carries your session's ref, so where staging's board has Proof session, its fixture identity, your steps answer as Proof session on what records a decision about fixture work: a Question, stored or live, an ask's Done, Decline or Send back, an Amendment's or First draft's Accept, Decline or Change it, a journey's or still's Accept, Redirect or Retire, a let-through, Let it go on a finding, a message to a fixture session (drawn and told as a peer session's), Hold a kick-off and its sitting's start, answers, place, message, Finish and End, a proposal's or What to place next's answer and messages (each told to the product manager as Proof session's), Proof session's own Inbox and its read marks (`GET /api/inbox` lists what waits for it), and a fixture product's Pull requests item, stored or live, for a repo on the GitHub owner of staging's own afk App (AFK-11839). Such an item on the fixture board is your own act through these steps, never an Ask or a Question for the user: press it yourself. As Proof session your steps also make a replay's fixture settings (AFK-13307), yourself before a replay's Start and never as an ask: a fixture product's pool (`PUT /api/pools?scope=product:<id>` with `{ members: [{ accountId, stopAt }] }`) and its models (`PATCH /api/settings/models` with `{ product, job, model }` or `{ product, job, effort }`; `GET /api/settings/models?product=<id>` reads them), a fixture todo's Runs on pin and its Kiro model (`PATCH /api/todos/<id>/account` with `{ accountId }`, then `{ model }`; its `GET` lists the `options` you may pin to, and `?models=1` the pinned seat's models) and its Tools row (`PATCH /api/todos/<id>/tools` with `{ toolsByCommand }`), and a Check of an account a fixture client may run on (`POST /api/accounts/<id>/check` with `{ background: true }`, then `GET` it). A pool or models at a client or All clients, and adding, keying, sharing or removing an account, stay refused. Your steps also bind an unmanaged fixture product to a connection its fixture client already holds (AFK-13709), yourself and never as an ask: `GET /api/products/<id>/connections` lists its uses and the client's connections as `choices`, `POST` it with `{ connectionId, kind, place }` for a code, tracker or wiki use at a place inside that connection's reach, `PATCH /api/products/<id>/connections/<useId>` with `{ place }` changes one your steps added, and `DELETE` stops one. On a managed fixture product they set its publish use alone (AFK-14488): `POST` with `{ purpose: \"publish\", connectionId }` names a Confluence connection its client holds on the fixture Atlassian site this board names, and `DELETE` stops one your steps added. Your steps read back what they pressed as Proof session (AFK-13874): `GET /api/proof-session/records` answers `presses`, your ref's proof_session_presses rows, and `settingWrites`, the setting_writes Proof session made with your ref as `pressedBy`, each newest first, and the connections `GET` sends `addedBy`, `a proof's steps · <your ref>`, on each use your steps added, so a live check of a press reads those rows rather than the staging hub log's `proof-session` line. A person's use stays theirs, as do a landing, import or delivery use, and making, moving, re-keying or removing a connection. Proof session answers work a person owns without taking it, and never owns work. Everything else stays refused (a 403 naming why), and stays the user's: any other Delivery or a tool's permission, a delivery's override, a held setting, an ask's paste or hand-back, a trust todo's Done or reopening, a by-eye check, a terminal or a screen's control, an override of an origin's answer, an owner, a kick-off's feedback line, people and invitations, sign-in, egress, every other Connections write, git hosts, credentials and keys, the kill switch, retention, exports, a machine's routes, and a step that proves only a person's own act. A run on staging's Kiro seat, taken as steps of the proof on your own todo, needs no question to the ops manager where it keeps the terms the Ops policy sets under *Delivery* › *Staging* › *Its Kiro account*, read with the Ops reference's line on the seat (AFK-11149). Read both whole before your first Start: they set the run's credit cap and the seat's monthly allowance, how many of its sessions run at once, when you end them, which fixture products its todos go on, and which of two runs on the seat gives way. Before each Start, read the seat through this lease in `GET /api/pools?scope=<a fixture product whose pool holds it>` (its credits used, as `week.percent` of the month, and `passed`, where afk passes over it as held, used up or signed out) and in `GET /api/accounts` (`uses.sessions`, its sessions not yet ended, whatever product they run on): none but your run's own may be live. The run counts from the seat's reading before your first Start to the first reading 15 minutes after your last session ends, since the seat is read every 15 minutes and a turn's credits post at its end. You end your run's fixture Dos and their Verifies there yourself (`POST /api/sessions/<id>/end`), and no other session. A held or signed-out seat, a run past the policy's cap, a run that needs staging's hub held and a run cut a second time are still questions to the ops manager first. The lease also writes the GitHub fixture organization (AFK-9602), where this hub has afk's fixture writer App installed on it: your gateway puts the App's token in on api.github.com for any method on `/repos/<organization>/<repo>` and everything under it, so a proof commits, tags, releases, opens and closes issues and pull requests there itself, through the API's contents, git data, releases, issues and pulls endpoints, never `git push`, which github.com refuses you. Every other api.github.com path stays read-only with nothing put in, release asset uploads to uploads.github.com are not reached, and while the lease stands this session's Reading CI token is not put in. Making a fixture repository and changing its visibility stay a person's own act: the App can't. A fixture client's connection is a person's to make, and your steps then bind a fixture product to it. `github` says what the lease reaches there, or why it reaches nothing. It replaces any read lease this session holds, and lapses at `expiresAt`, five minutes short of two hours after you lease it, so your cell's gateway has stopped putting it in by then, or when your session ends or rests, whichever comes first: call again to renew it. It answers once every replica of your cell's gateway carries the lease, which can take a minute or two, so your first request after it gets through; where it gives up after five minutes, `waitingOn` names what the gateway still waits on. Returns the place, its host, its URL, when it lapses and what it reaches on GitHub. `place` names a staging target where afk's chains have more than one. `end: true` ends your lease, answered once every replica of your cell's gateway has stopped putting its tokens in, so a request after it goes out without them; where it gives up after five minutes, `waitingOn` says what the gateway still waits on.",
      {
        place: z.string().min(1).max(80).optional().describe("The staging target to take steps on, where afk's chains name more than one (stg-hub)"),
        end: z.boolean().optional().describe("End your lease now"),
      },
      async ({ place, end }) => {
        const product = await afkDo(opts, "only a Do on afk's own product leases a proof's steps on staging's board");
        if (end) return JSON.stringify(await endProofLease(product, opts.sessionId));
        return JSON.stringify(await leaseProofDriver(product, opts.sessionId, place, Date.now(), true));
      },
    ),
    defTool(
      "copy_for_replay",
      "Copy one of afk's own todos for a Kiro replay on staging's fixture board (AFK-9597, AFK-11905): its title and body as filed, its acceptance criteria as they stood when it closed, and one fixed preamble of replay rules that opens the body, naming the todo and `base`, the commit the replay branches from; nothing else of it, never its comments, attachments, answers or transcripts. Or, with `standard: true` and no todo, copy afk's Verification standard as it stands, for a replay fixture product's Verifies to judge against. Only a Do on afk's own product may call it. It reads the todo as its filer filed it (its filing entry, else the `add_todo` call, else its body cut before the dated lines added since), and refuses a todo on any other product, a security finding (filed by a security pass or the Security lead, a trust todo, a todo standing for a tracker's issue, or one filed `apart`), and, in the title, body and criteria or the standard alike, anything afk's redaction rules would take out of the text, anything the guard of afk's public repo finds (another client's name, product, repo, ref prefix or GitHub owner, or an identifier of afk's private repos, each named by kind and line, never the term), and any secret gitleaks finds with main's `.gitleaks.toml`, run at afk's check place, which takes a minute or so. A refusal returns no text. Returns `copied`, and on a todo's copy the `title`, `body` and `criteria`, their `sha256` and the hub's `seal` over them for the staging place's host, which lives two hours: file exactly those on a fixture product of staging's board through your `staging_steps` lease, as `POST /api/products/<id>/todos` with `{ title, body, acceptance: criteria, seal }`, and nothing else of the todo. On the standard's copy it returns `content`, its `sha256` and its `seal`: put it on a fixture product as `POST /api/products/<id>/docs/verification-standard` with `{ content, seal }`, which writes or replaces that product's Verification standard. Each seal names what it seals, so a todo's is never taken as the standard's, nor the standard's as a todo's. Staging's board refuses your steps a todo of more than " + UNSEALED_TODO_CHARS + " characters of title, body and criteria, or with any criteria, unless its seal is the hub's over exactly that text (AFK-10787), and any Verification standard but one under its seal, so a copy edited on the way, or one of another todo, is refused. Or, with `egress` and nothing else, copy an egress entry afk's own product lists here, by its host and port (443 unless named), for a fixture client's product on staging's board (AFK-13476, on the Security standard's *Staging, promotion and rollback*): refused where afk's product lists no such entry, or puts a credential in on it, or trusts a CA of its own for it. It returns `host`, `port`, `spec` (its mode, and its rules and upgrades where inspected), their `sha256` and the hub's `seal`: add exactly that through your `staging_steps` lease as `POST /api/products/<id>/egress` with `{ action: \"add\", host, port, entry: spec, why, seal }`, which a fixture product's board writes at once, naming your session; `{ action: \"remove\", host, port }` takes off only an entry a proof's steps added. Each copy is recorded in the hub's log with your session and the digest. `place` names a staging target where afk's chains have more than one.",
      {
        todo: z.string().min(1).max(40).optional().describe("The afk todo to copy, by ref (AFK-123)"),
        base: z.string().regex(/^[0-9a-f]{7,40}$/).optional().describe("With `todo`: the commit the replay branches from, a sha of 7 to 40 hex characters, which the preamble names"),
        standard: z.boolean().optional().describe("Copy afk's Verification standard instead of a todo"),
        egress: z
          .object({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535).optional() })
          .optional()
          .describe("Copy the egress entry afk's own product lists for this host and port (443 unless named), instead of a todo"),
        place: z.string().min(1).max(80).optional().describe("The staging target the copy is sealed for, where afk's chains name more than one (stg-hub)"),
      },
      async ({ todo, base, standard, egress, place }) => {
        const product = await afkDo(opts, "only a Do on afk's own product copies a todo for a replay on staging");
        const asked = copyAsked({ todo, base, standard, egress });
        const { reads, staging } = await copyPlace(product, place);
        if (typeof asked === "object" && "host" in asked) return JSON.stringify(await sealedEgress(product.id, asked, staging, opts.sessionId));
        if (asked === "standard") {
          const copy = await copyStandardForReplay(reads);
          log.info("replay-copy", copy.copied ? `session ${opts.sessionId} copied afk's Verification standard for a replay on ${staging.target} (sha256 ${copy.sha256})` : `session ${opts.sessionId} was refused a copy of afk's Verification standard: ${copy.refusal}`);
          return JSON.stringify(copy.copied ? { ...copy, place: staging.target, seal: mintReplayCopySeal(staging.host, "standard", copy.sha256) } : copy);
        }
        const copy = await copyForReplay(product.id, asked.todo, asked.base, reads);
        log.info("replay-copy", copy.copied ? `session ${opts.sessionId} copied ${copy.ref} from ${asked.base} for a replay on ${staging.target} (sha256 ${copy.sha256})` : `session ${opts.sessionId} was refused a copy of ${copy.ref}: ${copy.refusal}`);
        return JSON.stringify(copy.copied ? { ...copy, place: staging.target, seal: mintReplayCopySeal(staging.host, "todo", copy.sha256) } : copy);
      },
    ),
  ];
}

/** An egress entry of afk's own product as a fixture's sealed copy for `staging` (AFK-13476), or why not, logged either way. */
async function sealedEgress(productId: string, asked: { host: string; port: number }, staging: { target: string; host: string }, sessionId: string) {
  const copy = copyEgressForReplay(asked.host, asked.port, await getEgressEntry(productId, asked.host, asked.port));
  log.info("replay-copy", copy.copied ? `session ${sessionId} copied afk's egress entry ${copy.host}:${copy.port} for a fixture on ${staging.target} (sha256 ${copy.sha256})` : `session ${sessionId} was refused a copy of the egress entry ${copy.host}:${copy.port}: ${copy.refusal}`);
  return copy.copied ? { ...copy, place: staging.target, seal: mintReplayCopySeal(staging.host, "egress", copy.sha256) } : copy;
}

/** What `copy_for_replay` was asked to copy: a todo from its base, afk's Verification standard alone, or an egress entry alone. */
function copyAsked(args: { todo?: string; base?: string; standard?: boolean; egress?: { host: string; port?: number } }): { todo: string; base: string } | "standard" | { host: string; port: number } {
  if (args.egress) return egressAsked({ ...args, egress: args.egress });
  if (args.standard) {
    if (args.todo !== undefined || args.base !== undefined) throw new Error("`standard: true` copies afk's Verification standard alone: name no `todo` or `base` beside it");
    return "standard";
  }
  if (args.todo === undefined || args.base === undefined) throw new Error("name a `todo` and its `base`, or `standard: true` alone");
  return { todo: args.todo, base: args.base };
}

/** The egress entry `copy_for_replay` was asked for alone (AFK-13476), by its host and port, 443 unless named. */
function egressAsked(args: { todo?: string; base?: string; standard?: boolean; egress: { host: string; port?: number } }): { host: string; port: number } {
  const beside = [args.todo !== undefined, args.base !== undefined, args.standard === true];
  if (beside.includes(true)) throw new Error("`egress` copies an egress entry alone: name no `todo`, `base` or `standard` beside it");
  return { host: normalHost(args.egress.host), port: args.egress.port ?? 443 };
}

/** The staging place a copy is sealed for, and what it reads through afk's public repo's guard. */
async function copyPlace(product: NonNullable<Awaited<ReturnType<typeof getProduct>>>, place: string | undefined) {
  const repo = product.repos.find((r) => r.public);
  if (!repo) throw new Error(`${product.name} has no public repo, whose guard a copy is read through`);
  const places = await stagingDriversOf(product);
  const staging = place ? places.find((d) => d.target === place) : places[0];
  if (!staging) throw new Error(place ? `${place} is none of ${product.name}'s staging places` : `${product.name} has no staging place whose URL a cell serving it reaches, so no copy could be sealed for one`);
  return { reads: replayReads(product, repo), staging };
}

/** What `copy_for_replay` reads, from the store and at afk's check place. */
function replayReads(product: NonNullable<Awaited<ReturnType<typeof getProduct>>>, repo: NonNullable<Awaited<ReturnType<typeof getProduct>>>["repos"][number]): ReplayCopyReads & StandardCopyReads {
  return {
    todo: async (ref) => (await todosByKeys([ref])).get(ref) ?? null,
    filedText: async (t) =>
      (await filedTextOf(t.id)) ??
      (t.creatorSessionId ? await filedCall(t.creatorSessionId, t.id, t.createdAt) : null) ?? { title: t.title, body: bodyAsFiled(t.body) },
    // As they stood at its newest close; as they stand where it hasn't closed since the history began (AFK-11905).
    criteria: async (t) => ((await acceptanceAtClose(t.id)) ?? { acceptance: t.acceptance }).acceptance ?? "",
    filerJob: async (t) => (t.creatorSessionId ? ((await getSession(t.creatorSessionId))?.job ?? null) : null),
    // As read_todo's history reads a filing (`historyOf` in side-door.ts).
    redactions: async (text) => redactValue(text, await currentRules()).count,
    scan: (files) => guardOfText(product, repo, files),
    // By its place: the tech lead's own on afk's product, never a tree copy, an id or a title a caller sends.
    standard: async () => (await policyDocsFor(product.id)).find((p) => p.roleJob === "tech_lead" && p.title.toLowerCase() === STANDARD_COPY_TITLE.toLowerCase())?.content ?? null,
  };
}

/**
 * `staging_cluster` (AFK-7223): afk's ops manager or a Do on afk's own
 * product leases a read of afk's staging cluster, as its read-only identity
 * (`gateway/staging-cluster.ts`). It refuses every other job and product.
 */
export function stagingClusterTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "staging_cluster",
      "Lease a read of afk's staging cluster for this session (AFK-7223), as its read-only identity, afk-stg-reader: get, list and watch on pods, pods/log, events, nodes, namespaces and the workload kinds that show state, never Secrets, ConfigMaps, exec, attach, port-forward or a proxy. Only afk's ops manager or a Do on afk's own product may call it. The hub mints a two-hour token, and your cell's gateway puts it in on the cluster's API host for your session alone, so you hold no credential: you get a kubeconfig of mode 600 with the API's address and no token. Name the file and the context on every command, `kubectl --kubeconfig <file> --context <context> get pods -A`; `kubectl auth can-i` works too. The gateway lets through only reads and can-i's self-reviews. It lapses two hours after you lease it, or when your session ends or rests, whichever comes first: call again to renew it. It answers once every replica of your cell's gateway carries the lease, which can take a minute or two, so your first kubectl after it gets through; where it gives up after five minutes, `waitingOn` names what the gateway still waits on, and kubectl may meet `Forbidden` until it lands. Never use a value you read there, such as a token in a pod's spec, as a credential. Returns the cluster's target and context, the kubeconfig's path and when it lapses. `target` names a staging target where afk's chains have more than one; `end: true` ends your lease now and takes the file back.",
      {
        target: z.string().min(1).max(80).optional().describe("The staging cluster-base target whose cluster to read, where afk's targets name more than one (stg-hub-bundle)"),
        end: z.boolean().optional().describe("End your lease now"),
      },
      async ({ target, end }) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const product = await getProduct(opts.productId);
        if (!product || !isPlatformProduct(product)) throw new Error("only afk's ops manager or a Do on afk's own product reads afk's staging cluster");
        const opsManager = session.job === "ops_manager" && session.altitude === "product" && session.attachId === opts.productId;
        const todo = session.altitude === "todo" ? await getTodo(session.attachId) : null;
        const doOnAfk = session.job === "do" && !!todo && todo.productId === opts.productId;
        if (!opsManager && !doOnAfk) throw new Error("only afk's ops manager or a Do on afk's own product reads afk's staging cluster");
        if (end) {
          const ended = await endStagingClusterLease(product, opts.sessionId);
          for (const c of await stagingClustersOf(product)) await withdrawSessionFile(opts.sessionId, stagingKubeconfigName(c.context)).catch(() => false);
          return JSON.stringify({ ended });
        }
        return JSON.stringify(await leaseWithKubeconfig(product, opts.sessionId, target));
      },
    ),
  ];
}

/**
 * Lease `sessionId` a read of `product`'s staging cluster and hand it the
 * kubeconfig, answered once the cell's gateway carries the lease (AFK-12326),
 * waited on only once the kubeconfig is written, so a refused one is
 * answered at once.
 */
async function leaseWithKubeconfig(product: NonNullable<Awaited<ReturnType<typeof getProduct>>>, sessionId: string, target: string | undefined) {
  const lease = await leaseStagingCluster(product, sessionId, target);
  const put = await putSessionFile(sessionId, stagingKubeconfigName(lease.context), stagingKubeconfig(lease.context, lease.server));
  if ("refused" in put) {
    // A refused empty write leaves the lease to lapse; the missing kubeconfig is what this call says.
    await endStagingClusterLease(product, sessionId).catch(() => false);
    throw new Error(`no kubeconfig for ${lease.context}: ${put.refused}`);
  }
  const waitingOn = await stagingClusterCarried(product, sessionId, Date.now());
  return { target: lease.target, context: lease.context, kubeconfig: put.path, expiresAt: lease.expiresAt, ...(waitingOn ? { waitingOn } : {}) };
}

/** The file a session's kubeconfig for a staging cluster is kept under. */
export function stagingKubeconfigName(context: string): string {
  return `${context}.kubeconfig`;
}

/** What kubectl sends for a user that holds nothing, which the gateway overwrites. */
const PLACEHOLDER = "put-in-by-the-gateway";

/** The session's kubeconfig: the API's address, the gateway's CA by file, and no token. */
export function stagingKubeconfig(context: string, server: string): string {
  return [
    "apiVersion: v1",
    "kind: Config",
    "clusters:",
    `  - name: ${context}`,
    "    cluster:",
    `      server: ${server}`,
    `      certificate-authority: ${POD_CA.gateway}`,
    "users:",
    `  - name: ${STAGING_READER.serviceAccount}`,
    "    user:",
    `      token: ${PLACEHOLDER}`,
    "contexts:",
    `  - name: ${context}`,
    "    context:",
    `      cluster: ${context}`,
    `      user: ${STAGING_READER.serviceAccount}`,
    `current-context: ${context}`,
    "",
  ].join("\n");
}
