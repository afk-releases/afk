import { z } from "zod";
import { refuseUnmanaged } from "../unmanaged";
import { getDeliveryChain, listDeliveryChains, putDeliveryChain, removeDeliveryChain } from "../store/bound/chains";
import { evaluatedDeliveries, getDelivery, getDeliveryTarget, lastDelivered, listDeliveries, listDeliveryTargets, putDeliveryTarget, removeDeliveryTarget, runningDeliveries, writeTargetsIf } from "../store/bound/deliveries";
import { listEnvironments } from "../store/bound/environments";
import { placeProbesSince } from "../store/bound/place-readings";
import { getProduct, listProductsForClient } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import type { Delivery, EvidenceItem } from "../domain/declared-tools";
import type { DeliveryChainSpec } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget, DeliveryTargetSpec } from "../domain/releases";
import { chainProblem, chainRepo, chainSpecSchema, describeChain, lineWords } from "../delivery/chain";
import { changeSetDigest } from "../delivery/change-set";
import { run, tool } from "../delivery/exec";
import { bareRepoPath, prepareBare } from "../git-remote";
import { confirmDelivery, confirmingNow, evaluateDelivery, withdrawDelivery, type ApproveDelivery, type Requester } from "../delivery/deliver";
import type { ApproveDeliveryCard, ChainProposal, ChainsProposal, PlacesProposal, TargetProposal, TargetsProposal } from "../session-channels";
import { alsoReachProblem, describeTarget, placeKeepsApproval, placeLine, placeSchema, fromProblem, targetProblem, targetSpecSchema } from "../delivery/targets";
import { hostsOf, hostsProblem } from "../delivery/hosted";
import { withHeld } from "../stored-card";
import { releaseClusterOf } from "../release-cluster";
import { defTool, type HarnessTool } from "../harness-tool";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";
import { declaredEnvironment } from "../environments/declared";
import { commitOf } from "../environments/view";
export type { RepoGuard } from "../session-channels";
export type { ChainProposal, ChainsProposal, PlacesProposal, PushBranchProposal, ReleaseBranchProposal, RemoteProposal, RepoGuardsProposal, TargetProposal, TargetsProposal } from "../session-channels";
export type { DeliveryCard } from "../session-channels";
export type { ApproveDeliveryCard } from "../session-channels";

/** How far back `list_deliveries` reads the probes (AFK-4639): the last hour, whole hours as they are kept. */
const PROBES_SHOWN_MS = 60 * 60_000;

/**
 * The product's environments as the store last recorded each deploy
 * (AFK-10239): integration and each Do's copy, with the commit's subject
 * and `Afk-Todo` from the checkout's cached git read, null where git can't
 * read it. No health read, so the answer never waits on a cell.
 */
async function environmentsOf(product: Product) {
  const repo = (await declaredEnvironment(product))?.repo.localPath ?? null;
  return Promise.all(
    (await listEnvironments(product.id)).map(async (e) => {
      const commit = e.sha && repo ? await commitOf(repo, e.sha) : null;
      return { name: e.name, state: e.state, sha: e.sha, subject: commit?.subject ?? null, todo: commit?.todo ?? null, deployedAt: e.deployedAt };
    }),
  );
}

/**
 * What still delivers through a target (AFK-7228, the Security lead's ruling
 * in AFK-7189), as lines: a chain naming it as a step, another of the
 * product's targets naming it in `release.from` or `alsoReach`, another
 * product's target hosting it, or a delivery to it evaluated or running.
 * Removing a target is the user's to accept only where one holds, since only
 * then does the removal loosen or break a path; with none it only narrows.
 */
export async function stillDeliversThrough(product: Product, name: string): Promise<string[]> {
  const out: string[] = [];
  for (const c of await listDeliveryChains(product.id)) if (c.spec.steps.some((s) => s.target === name)) out.push(`the chain ${c.name} names it as a step`);
  for (const t of await listDeliveryTargets(product.id)) {
    if (t.name === name || t.spec.kind !== "helm") continue;
    if (t.spec.release?.from === name) out.push(`${t.name}'s release.from names it`);
    if (t.spec.alsoReach?.includes(name)) out.push(`${t.name}'s alsoReach names it`);
  }
  for (const other of await listProductsForClient(product.clientId)) {
    if (other.id === product.id) continue;
    for (const t of await listDeliveryTargets(other.id)) {
      if (hostsOf(t.spec).some((h) => h.target === name && (h.product === product.name || h.product === product.slug))) out.push(`${other.name}'s ${t.name} hosts it`);
    }
  }
  const inFlight = [...(await evaluatedDeliveries(product.id)), ...(await runningDeliveries()).filter((d) => d.productId === product.id)].filter((d) => d.target === name);
  for (const d of inFlight) out.push(`a delivery to it is ${d.state} (${d.id})`);
  return out;
}

/** Why a write that needed no card wrote nothing: what it decided on moved before it was written. */
const MOVED_UNASKED =
  "a target here changed, or came to be delivered through, while this call read it, so nothing was written — list_deliveries to see them as they are, and call again: a change that now needs the user's Accept goes on a card";

/** An evidence line's head: whether it is met, its words (a whole check's in its tool words, AFK-11878, any other its label), and who overrode it. */
const evidenceHead = (e: EvidenceItem) => `${e.met ? "✓" : "✗"} ${lineWords(e)}${e.override ? ` (overridden by ${e.override.by}: ${e.override.reason})` : ""}`;

/** A delivery as a tool hands it back. */
function report(d: Delivery) {
  // Evaluated, with its confirming call already under way (AFK-5809): queued, reading the target for drift, or on its card.
  const confirming = d.state === "evaluated" ? confirmingNow(d.id) : null;
  return {
    delivery: d.id,
    target: d.target,
    version: d.version,
    state: d.state,
    ...(confirming ? { confirming: { since: confirming.since, step: confirming.step } } : {}),
    change_set: d.changeText,
    change_set_sha256: changeSetDigest(d.changeText),
    ...(d.judgement ? { judgement: d.judgement } : {}),
    ...(d.what ? { what: d.what } : {}),
    ...(d.output ? { output: d.output } : {}),
    ...(d.evidence.length ? { evidence: d.evidence.map((e) => `${evidenceHead(e)}${e.detail?.length ? `\n    ${e.detail.slice(0, 40).join("\n    ")}` : ""}`) } : {}),
    created_at: d.createdAt,
    ...(d.finishedAt ? { finished_at: d.finishedAt } : {}),
  };
}

/** A stored or held outcome's note, a stored item's with what it holds of afk's release (`withReleaseHeld`). */
async function noteOf(product: Product, outcome: { state: "stored" | "held"; delivery: Delivery; note: string }): Promise<string> {
  return outcome.state === "stored" ? await withReleaseHeld(product, outcome.delivery.target, outcome.note) : outcome.note;
}

/**
 * A stored Delivery item's note, telling its asker where the item holds afk's
 * own prepare (AFK-14846): on the release target or a mate in its cluster,
 * bar a terraform-job, whose item holds no helm target (AFK-15276),
 * while it stands afk prepares no new release.
 */
export async function withReleaseHeld(product: Product, target: string, stored: string): Promise<string> {
  const release = await releaseClusterOf(product, target);
  if (!release) return stored;
  const holds = `While this item stands, afk prepares no new release of ${release}, so staging takes no new build until it is answered.`;
  try {
    return JSON.stringify({ ...(JSON.parse(stored) as Record<string, unknown>), holds });
  } catch {
    return `${stored} ${holds}`;
  }
}

/** How many of a change set's lines a listed delivery carries, and how much of its output, from the end (AFK-10532). */
const LISTED_CHANGE_LINES = 12;
const LISTED_OUTPUT_CHARS = 1_000;

/**
 * A delivery as `list_deliveries` lists it (AFK-10532): its change set as
 * each item's line without the detail indented under it, the first
 * `LISTED_CHANGE_LINES` of them, its evidence as each line's head with a
 * count of what is under it, and the end of its output. A whole change set
 * ran to 10 KB and its evidence to 6 KB, so three deliveries passed what a
 * session's tool result holds; `delivery` reads one whole.
 */
function listed(d: Delivery) {
  const { change_set: _set, evidence: _evidence, output: _output, ...rest } = report(d);
  const heads = d.changeText.split("\n").filter((l) => l && !/^\s/.test(l));
  return {
    ...rest,
    change_summary: heads.length > LISTED_CHANGE_LINES ? [...heads.slice(0, LISTED_CHANGE_LINES), `…and ${heads.length - LISTED_CHANGE_LINES} more`] : heads,
    ...(d.evidence.length ? { evidence_summary: d.evidence.map((e) => `${evidenceHead(e)}${e.detail?.length ? ` (${e.detail.length} ${e.detail.length === 1 ? "line" : "lines"} under it)` : ""}`) } : {}),
    ...(d.output ? { output: d.output.length > LISTED_OUTPUT_CHARS ? `…${d.output.slice(-LISTED_OUTPUT_CHARS)}` : d.output } : {}),
  };
}

/** What `deliver` takes. */
type DeliverArgs = { target?: string; version?: string; delivery?: string; change_set?: string; what?: string };

/**
 * `deliver`'s withdrawal (AFK-12493): the delivery and why, nothing else.
 * Install now's press is a confirming call too; release-train is read only
 * here, as ops-manager.ts reads it.
 */
async function withdrawCall(product: Product, args: DeliverArgs & { withdraw: string }, who: Requester): Promise<string> {
  const others = [args.target, args.version, args.change_set, args.what];
  if (args.delivery === undefined || others.some((x) => x !== undefined)) throw new Error("a withdrawal takes delivery and withdraw alone");
  const { pressUnderWay } = await import("../release-train");
  const d = await withdrawDelivery(product, args.delivery, who, { why: args.withdraw, underWay: pressUnderWay });
  return JSON.stringify({ ...report(d), next: "Nothing was delivered, and nothing will be from this evaluation. Deliver again to evaluate afresh once what made it wrong is put right." });
}

/**
 * `deliver`, `set_target`, `remove_target` and `list_deliveries` (AFK-636,
 * ADR 0064): the one way a delivered environment changes, and the targets it
 * may reach.
 */
export function deliveryTools(opts: { productId: string; sessionId: string; approve?: ApproveDeliveryCard }): HarnessTool[] {
  const requireProduct = async () => {
    const product = await getProduct(opts.productId);
    if (!product) throw new Error(`no product ${opts.productId}`);
    // Before any card goes up: nothing is ever delivered for a product afk doesn't manage.
    refuseUnmanaged(product, "delivers it anywhere");
    return product;
  };
  const requester = async () => {
    const s = await getSession(opts.sessionId);
    return { sessionId: opts.sessionId, job: s?.job ?? null };
  };
  const approveDelivery: ApproveDelivery | undefined = opts.approve ? (card, wait) => opts.approve!(card, wait) : undefined;

  /**
   * Put a target's or a chain's write to the user, and make it on a yes:
   * what the tool returns either way. Refused where it moved while the card
   * waited. A stored card's Accept is spent in the write's transaction
   * (AFK-2452).
   */
  const parkTargetWrite = async <P = undefined>(
    proposal: Omit<TargetProposal, "kind" | "product"> | (Omit<ChainProposal, "kind" | "product"> & { chain: true }),
    write: (prepared: P) => Promise<string>,
    /** What the write needs read first, outside its transaction, which holds the store's lock. */
    prepare?: () => Promise<P>,
  ): Promise<string> => {
    const isChain = "chain" in proposal;
    if (!opts.approve) {
      throw new Error(`a delivery ${isChain ? "chain" : "target"} is declared, changed or removed only when the user accepts it on a card, and this surface has no card to raise — nothing was written`);
    }
    const product = await requireProduct();
    const read = async () =>
      JSON.stringify((isChain ? await getDeliveryChain(product.id, proposal.name) : await getDeliveryTarget(product.id, proposal.name))?.spec ?? null);
    const before = await read();
    const verdict = isChain
      ? await opts.approve({ kind: "chain", product: product.name, action: proposal.action, name: proposal.name, current: proposal.current, proposed: proposal.proposed, spec: (proposal as { spec: DeliveryChainSpec | null }).spec })
      : await opts.approve({ kind: "target", product: product.name, ...(proposal as Omit<TargetProposal, "kind" | "product">) });
    // Stored for a user not in the turn (AFK-891): the call returns that, and nothing is written.
    if (verdict.stored) return verdict.stored;
    if (!verdict.approved) {
      return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: "The user declined. Nothing was written." });
    }
    return await withHeld(verdict, async (spend) => {
      if ((await read()) !== before) {
        await verdict.held?.void();
        throw new Error(`${proposal.name} changed while the card was open, so what was accepted is not what would be written; nothing was written — list_deliveries to see it as it is, and propose again`);
      }
      const prepared = (prepare ? await prepare() : undefined) as P;
      return await spend(() => write(prepared));
    });
  };

  /** `deliver`'s first call, a read or its confirming call: every call but a withdrawal. */
  async function deliverCall({ target, version, delivery, change_set, what }: DeliverArgs): Promise<string> {
    const product = await requireProduct();
    if (delivery !== undefined) {
      if (change_set === undefined && what === undefined) {
        const d = await getDelivery(delivery);
        if (!d || d.productId !== product.id) throw new Error(`${product.name} has no delivery ${delivery}`);
        return JSON.stringify(report(d));
      }
      if (change_set === undefined || what === undefined) throw new Error("the confirming call needs delivery, change_set and what");
      const outcome = await confirmDelivery(product, delivery, { changeSet: change_set, what }, await requester(), approveDelivery, { holdOnWaits: true });
      // Stored for a user not in the turn (AFK-891): the delivery waits, still evaluated, for the identical call after an Accept.
      // Held by a card on a mate in its cluster, as `holds` lists it (AFK-2419): still evaluated, for the identical call once that card is answered.
      // Held on lines a wait lifts (AFK-6580): still evaluated, for the identical call once they're met, its card's Accept unspent.
      if (outcome.state === "stored" || outcome.state === "held") return await noteOf(product, outcome);
      return JSON.stringify({
        ...report(outcome.delivery),
        state: outcome.state,
        ...(outcome.state === "drifted"
          ? {
              fresh: report(outcome.fresh),
              next: "Nothing ran: the target moved after it was evaluated. `fresh` is it evaluated again; confirm that change set and delivery id if it is still what you mean.",
            }
          : {}),
      });
    }
    if (!target || !version) throw new Error("the first call needs target and version");
    const d = await evaluateDelivery(product, target, version, await requester());
    return JSON.stringify({
      ...report(d),
      state: "confirm",
      next: "Nothing has changed. Call deliver again with this delivery, this change_set exactly (or its change_set_sha256), and what: one line on what the delivery is.",
    });
  }

  return [
    defTool(
      "deliver",
      "Change a delivered environment — one of this product's delivery targets (stg, prd, an infrastructure workspace) — to a version. This is the only way one changes. Two calls. First `target` and `version` (a commit or ref of the target's repo): afk evaluates the complete change set — images by digest, config keys by name and hash, migrations with destructive ones marked, the deploy pointer, the workload or Terraform plan — records it, and returns the delivery id and the change set. Nothing has changed yet. Then call again with that delivery, the change set exactly as handed back (or `change_set_sha256` as handed back, where the change set is too long to write), and what, one line on what the delivery is: that confirming call is judged — the product's accepted Ops policy must list the target with your job (`deliver: <target> by <jobs>`), the change set must be the one evaluated, and a destructive migration needs its backup and rehearsal on record — and it must pass the safety check as written. A delivery to a target the policy reserves (`, ask`) needs the user's Accept on a card showing the change set, and so does a destructive change set (a delete, a replace, an update to a hub's cluster) to one it reserves only for those (`, ask-destructive`). A rollback to a version the target ran before goes on that card too, whatever its line says, where its change set destroys something or moves what carries the fence (a NetworkPolicy, a route, a role or binding, a Secret's reach, admission, a privilege): read backwards, undoing a tightening is a widening (AFK-5511). afk itself rolls back a target the policy names on a `rollback:` line, on a breach in its watch, recorded as job `afk`; and where a target's `deliver:` line names `afk`, afk itself evaluates and confirms each delivery due there, recorded under a job of its own, apart from the job its rollback is recorded under, leaving one a person must judge evaluated for a session on that line to confirm. No card goes up where the user would have nothing new to judge: a change set with nothing in it is recorded as delivered with nothing executed, and a retry of exactly the version and change set the user accepted on an earlier delivery's card under the same line, under 7 days ago, which then failed or was interrupted with nothing delivered to the target since, goes as accepted. In a turn the user did not start, that card is stored in their Inbox instead: the call returns at once with nothing run, and after their Accept you make the identical confirming call again. Where a standing role stored it, afk's promotion tick makes that call itself on the Accept, and the role is told the Accept only where afk leaves the call to it or the delivery ends otherwise than delivered. Targets that change one cluster deliver one at a time, a confirmed one waiting in line behind the other, and while a card stands on one of them an evaluation of another is refused and a confirming call on another comes back held, with nothing run and the delivery still evaluated: make the identical call again once that card is answered (only a person's press goes over it). One wait holds less: a `terraform-job` target's delivery waiting on a person's answer, on its card or on a question naming it, holds no `helm` or `kubernetes` target there, so evaluate and confirm those as if it weren't waiting, and leave its card where it is; accepted and not yet run, or waiting on a role's verdict, it holds them as any other does. Then afk executes exactly that and verifies it. What comes back: `delivered`; `failed` with the output (a rollback is another delivery, of the version before); `interrupted` with the output where nothing of it ran on the target, such as an App Store archive no Mac took within its bound: deliver again, and the Accept is reused as above; `refused` with why; `declined` where the user said No; `withdrawn` where a session of the asking role took it back first; `running` where it outlasted the wait (call with just the delivery to read it again); `held` where a card on another target in its cluster holds it, or where every unmet line of its evidence is one a wait lifts (a range review reading, a soak counting), naming them: nothing ran, the delivery stays evaluated and an Accept on its card stays unspent, so make the identical call again once they're met; or `drifted` — the target moved since it was evaluated, nothing ran, and `fresh` is the new evaluation to confirm instead. An evaluation you read as wrong, such as a change set that would write what was never meant, is never confirmed: call with the delivery and `withdraw`, why it is wrong, and it ends `withdrawn` with nothing run, any Terraform run it queued discarded, and the confirm wake no longer naming it. The session that evaluated it or any other session of its role may withdraw it, while no confirming call is under way on it. Never change a delivered environment any other way.",
      {
        target: z.string().min(1).max(64).optional().describe("The first call: the target's name"),
        version: z.string().min(1).max(200).optional().describe("The first call: a commit or ref of the target's repo"),
        delivery: z.string().min(1).max(64).optional().describe("The confirming call (or a read): the delivery the first call handed back"),
        change_set: z.string().max(400_000).optional().describe("The confirming call: the change set, exactly as handed back, or its change_set_sha256"),
        what: z.string().min(1).max(500).optional().describe("The confirming call: one line on what the delivery is"),
        withdraw: z.string().min(1).max(500).optional().describe("With delivery alone: take that evaluation back unconfirmed, saying why it is wrong"),
      },
      async (args) => (args.withdraw === undefined ? deliverCall(args) : withdrawCall(await requireProduct(), { ...args, withdraw: args.withdraw }, await requester())),
    ),
    defTool(
      "list_deliveries",
      "This product's delivery targets, each as declared and with `lastReceived`: the version, delivery id and finish time of the newest delivery it received, however old, or null where it has received none; the delivery chains (the targets in order for one artefact, and the gates each step needs), and the recent deliveries, newest first: who asked, the change set summarised (each change's line without the detail under it, the first 12, and its \`change_set_sha256\`, which a confirming call may carry in place of the text), the evidence for the chain step summarised (each line's mark and label, with how many lines are under it), how it was judged and how it ended, with the last 1,000 characters of its output, and on one still evaluated whose confirming call is under way, `confirming`: when that call started and the step it is on; and what the Ops policy's probes of each target answered over the last hour, by probe and status, with how many failed; and `environments`, each of the product's environments (integration and each Do's copy) as afk last deployed it: its state, commit, the commit's subject and the todo its Afk-Todo trailer names, null where git can't read the commit, and when it was deployed. Name a target for that target alone, its deliveries and probes, and only the chains with a step on it: every other target and chain is left out. Name a delivery, by its id, for that one delivery alone with its change set, evidence and output whole. The deliveries come `limit` at a time; where older ones follow, `more` names the \`before\` that reads the next page.",
      {
        target: z.string().min(1).max(64).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        before: z.string().min(1).max(64).optional().describe("A delivery's id, as an earlier answer's `more` gives it: the deliveries older than it"),
        delivery: z.string().min(1).max(64).optional().describe("A delivery's id: that delivery alone, its change set, evidence and output whole"),
      },
      async ({ target, limit, before, delivery }) => {
        const product = await requireProduct();
        if (delivery) {
          const d = await getDelivery(delivery);
          if (!d || d.productId !== product.id) throw new Error(`${product.name} has no delivery ${delivery} — list_deliveries lists its deliveries by id`);
          return JSON.stringify({ delivery: { ...report(d), asked_by: d.sessionId, job: d.job } });
        }
        const declared = await listDeliveryTargets(product.id);
        // A named target cuts the rest, and the chains that don't step through it (AFK-10532).
        const targets = target ? declared.filter((t) => t.name === target) : declared;
        const chains = (await listDeliveryChains(product.id)).filter((c) => !target || c.spec.steps.some((s) => s.target === target));
        // Each target's newest delivered delivery, however far past the page it is (AFK-10239).
        const [lasts, environments] = await Promise.all([Promise.all(targets.map((t) => lastDelivered(product.id, t.name))), environmentsOf(product)]);
        // One past the page says whether an older page follows (AFK-8984).
        const page = limit ?? 10;
        const read = await listDeliveries(product.id, { target, limit: page + 1, beforeId: before });
        const deliveries = read.slice(0, page);
        const probes = (await placeProbesSince(product.id, new Date(Date.now() - PROBES_SHOWN_MS).toISOString())).filter((p) => !target || p.target === target);
        return JSON.stringify({
          targets: targets.map((t, i) => {
            const last = lasts[i];
            return { name: t.name, declared: describeTarget(t.name, t.spec, declared), spec: t.spec, lastReceived: last ? { version: last.version, delivery: last.id, finishedAt: last.finishedAt } : null };
          }),
          chains: chains.map((c) => ({ name: c.name, declared: describeChain(c.name, c.spec), repo: c.repo, baseline: c.baseline, spec: c.spec })),
          deliveries: deliveries.map((d) => ({ ...listed(d), asked_by: d.sessionId, job: d.job })),
          ...(read.length > page ? { more: { before: deliveries.at(-1)!.id } } : {}),
          probes,
          environments,
        });
      },
    ),
    defTool(
      "set_target",
      "Declare or change one of this product's delivery targets: where a delivery may reach, and with which credentials. Any session may propose one; it is written only when the user accepts it on a card, word for word, because a target is trust: it sets what a delivery can reach. In a turn the user did not start, the card goes to their Inbox and the call returns at once; after their Accept, make the identical call again. set_targets puts several on one card. Credentials are references to delivery secrets (openbao:delivery/<scope>/clients/<client>/<name>), never secrets. A target the product's Ops policy doesn't also list (`deliver: <name> by <jobs>`) can't be delivered to; adding it there is an amendment, through the ops manager. Kinds: `kubernetes` (a deploy pointer branch that only deliveries move, followed by ArgoCD or rolled out by afk; images copied by digest to its registry; config by hash into a Secret or Key Vault; a migrations command printing [{id, destructive, statements}]), `terraform` (a Terraform Cloud workspace planned and applied by run, auto-apply off), `terraform-job` (a Terraform root that a Job in a cluster plans, saves and applies exactly: a hub's `deploy/terraform`), `helm` (the releases an install script in the repo puts on a cluster, diffed in AFK_DELIVERY_MODE=diff mode: a hub's chart, the cluster-base bundle; with `job`, applied as a Job in the cluster that acts as deliverer, so a delivery that rolls the afk running it keeps going, and afk verifies it once back), `app-store` (TestFlight: the version archived on afk's Mac service at the next build number, signed with a distribution identity made by signing_identity and deleted from the Mac after, uploaded with App Store Connect's key, or only validated with `upload: false`), `publish` (a public repo that a repo's main reaches only by a delivery, pushed as afk's App, fast-forward only), `vercel` (a Vercel project's environment, production or a custom one: the version's tree, or its `directory`, uploaded from afk's remote and built by Vercel with that environment's variables, reached through the client's connection to the team, in its Settings › Connections, so it names no credential), and `registry` (an outside OCI registry a released version of afk is copied to: at a commit of the installation repo, the release its `from` hub target's release file names, every image, the cell chart and each signature, by digest and unchanged, from that hub's Zot, with a token that reaches the copy alone).",
      {
        name: z.string().min(1).max(63).describe("The target's name: stg, prd, infra-aws…"),
        spec: targetSpecSchema.describe("The declaration, by kind"),
      },
      async ({ name, spec }) => {
        const product = await requireProduct();
        const targets = await listDeliveryTargets(product.id);
        const problem = targetProblem(product, name, spec) ?? fromProblem(name, spec, targets) ?? alsoReachProblem(name, spec, targets) ?? (await hostsProblem(product, spec));
        if (problem) throw new Error(problem);
        const current = await getDeliveryTarget(product.id, name);
        return await parkTargetWrite(
          {
            action: current ? "change" : "declare",
            name,
            current: current ? describeTarget(name, current.spec, targets) : null,
            proposed: describeTarget(name, spec, targets),
            spec,
          },
          async () => {
            await putDeliveryTarget(product.id, name, spec);
            return JSON.stringify({ approved: true, target: name, declared: describeTarget(name, spec, targets) });
          },
        );
      },
    ),
    defTool(
      "set_targets",
      "Declare, change or remove several of this product's delivery targets at once, on one card (AFK-7228): each declaration as set_target takes it, with the same checks, or `spec: null` to remove that target. Each is judged against the others as they would all stand, so a release.from may name a target declared in the same call. Use it for targets that go together, such as a bring-up's, so the user accepts them once rather than once per target. Written only when the user accepts the card, word for word, every target in one write; where any of them moved while the card was open, nothing is written. In a turn the user did not start, the card goes to their Inbox and the call returns at once, so make the identical call again after their Accept. A call that only removes targets nothing delivers through, as remove_target judges it, raises no card and is written at once.",
      {
        targets: z
          .array(
            z.object({
              name: z.string().min(1).max(63).describe("The target's name: stg, prd, infra-aws…"),
              spec: targetSpecSchema.nullable().describe("The declaration, by kind, as set_target takes it; null removes the target"),
            }),
          )
          .min(2)
          .max(20)
          .describe("The targets, each named once"),
      },
      async ({ targets: entries }) => {
        const names = entries.map((e) => e.name);
        const twice = names.find((n, i) => names.indexOf(n) !== i);
        if (twice) throw new Error(`${twice} is named twice: name each target once`);
        const product = await requireProduct();
        const before = await listDeliveryTargets(product.id);
        // The product's targets as they would stand once every entry is written, which each declaration is judged against.
        let standing: DeliveryTarget[] = before;
        for (const { name, spec } of entries) {
          const current = before.find((t) => t.name === name);
          if (!spec) {
            if (!current) throw new Error(`${product.name} has no delivery target ${name}`);
            standing = standing.filter((t) => t.name !== name);
          } else if (current) standing = standing.map((t) => (t.name === name ? { ...t, spec } : t));
          else standing = [...standing, { id: "", productId: product.id, name, spec, createdAt: "", updatedAt: "" }];
        }
        const proposed: TargetsProposal["targets"] = [];
        let asks = false;
        for (const { name, spec } of entries) {
          const current = before.find((t) => t.name === name) ?? null;
          if (!spec) {
            if ((await stillDeliversThrough(product, name)).length) asks = true;
            proposed.push({ action: "remove", name, current: describeTarget(name, current!.spec, before), proposed: null, spec: null });
            continue;
          }
          const problem = targetProblem(product, name, spec) ?? fromProblem(name, spec, standing) ?? alsoReachProblem(name, spec, standing) ?? (await hostsProblem(product, spec));
          if (problem) throw new Error(`${name}: ${problem}`);
          asks = true;
          proposed.push({ action: current ? "change" : "declare", name, current: current ? describeTarget(name, current.spec, before) : null, proposed: describeTarget(name, spec, standing), spec });
        }
        const write = async () => {
          const written = [];
          for (const { name, spec } of entries) {
            if (spec) {
              await putDeliveryTarget(product.id, name, spec);
              written.push({ target: name, declared: describeTarget(name, spec, standing) });
            } else {
              await removeDeliveryTarget(product.id, name);
              written.push({ target: name, removed: true });
            }
          }
          return written;
        };
        // Only removals of targets nothing delivers through (AFK-7228): they only narrow, so no card.
        if (!asks) {
          const unused = async () => (await Promise.all(names.map((n) => stillDeliversThrough(product, n)))).every((uses) => !uses.length);
          const removals = names.map((name) => ({ name, was: before.find((t) => t.name === name)!.spec, spec: null }));
          if (!(await writeTargetsIf(product.id, removals, unused))) throw new Error(MOVED_UNASKED);
          return JSON.stringify({ written: true, targets: names.map((target) => ({ target, removed: true })), unasked: "every target here is a removal nothing delivers through, so it needed no card" });
        }
        if (!opts.approve) throw new Error("delivery targets are declared, changed or removed only when the user accepts them on a card, and this surface has no card to raise — nothing was written");
        const read = async () => JSON.stringify(await Promise.all(names.map(async (n) => (await getDeliveryTarget(product.id, n))?.spec ?? null)));
        const was = await read();
        const verdict = await opts.approve({ kind: "targets", product: product.name, targets: proposed });
        if (verdict.stored) return verdict.stored;
        if (!verdict.approved) return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: "The user declined. Nothing was written." });
        return await withHeld(verdict, async (spend) => {
          if ((await read()) !== was) {
            await verdict.held?.void();
            throw new Error("a target on the card changed while the card was open, so what was accepted is not what would be written; nothing was written — list_deliveries to see them as they are, and propose again");
          }
          return await spend(async () => JSON.stringify({ approved: true, targets: await write() }));
        });
      },
    ),
    defTool(
      "set_places",
      "Set or clear where several of this product's delivery targets stand, on one card (AFK-5506): each target's place, its installation (as Deployments boxes it), its rung on the release ladder (staging, production, released, or null outside it) and its group (the places built from one commit, which move together). Nothing else in a declaration changes; set_target takes a place too, for one target with the rest of its declaration. A place widens nothing a delivery reaches, but chains are checked against it: where a group has a staging place, set_chain refuses a chain whose first production step has no staging step of the same kind before it. A place's rung decides which gates a delivery meets, so a call where any target leaves the production rung (for staging, released or none), leaves the ladder, or changes its installation or group (a place set where none stood, or cleared, counts) goes on a card, written only when the user accepts it, every place in one write; where any of the targets moved while the card was open, nothing is written. In a turn the user did not start, the card goes to their Inbox and the call returns at once, so make the identical call again after their Accept. Any other call (a new url, a move onto production) is written at once with no card (AFK-7228).",
      {
        places: z
          .array(z.object({ target: z.string().min(1).max(63).describe("A delivery target of the product"), place: placeSchema.unwrap().describe("Its place; null to clear it") }))
          .min(1)
          .max(30)
          .describe("The targets, each named once"),
      },
      async ({ places }) => {
        const names = places.map((p) => p.target);
        const twice = names.find((n, i) => names.indexOf(n) !== i);
        if (twice) throw new Error(`${twice} is named twice: name each target once`);
        const product = await requireProduct();
        const targets = await listDeliveryTargets(product.id);
        const proposed: PlacesProposal["places"] = [];
        let asks = false;
        for (const { target, place } of places) {
          const current = targets.find((t) => t.name === target);
          if (!current) throw new Error(`${product.name} has no delivery target ${target}; set_target declares one first`);
          proposed.push({ name: target, current: current.spec.place ? placeLine(current.spec.place) : null, proposed: place ? placeLine(place) : null, place: place ?? null });
          if (placeKeepsApproval(current.spec.place, place)) asks = true;
        }
        // Read first, outside a held Accept's write, whose transaction holds the store's lock.
        const specsNow = () => Promise.all(names.map(async (n) => (await getDeliveryTarget(product.id, n))!.spec));
        const write = async (specs: DeliveryTargetSpec[]) => {
          const declared = [];
          for (const [i, { target, place }] of places.entries()) {
            const { place: _was, ...rest } = specs[i];
            const spec = (place ? { ...rest, place } : rest) as DeliveryTargetSpec;
            await putDeliveryTarget(product.id, target, spec);
            declared.push({ target, place: place ? placeLine(place) : null });
          }
          return declared;
        };
        // No move here could loosen a gate (AFK-7228), so it is written with no card, on the specs that decision read.
        if (!asks) {
          const specs = names.map((n) => targets.find((t) => t.name === n)!.spec);
          const writes = places.map(({ target, place }, i) => {
            const { place: _was, ...rest } = specs[i];
            return { name: target, was: specs[i], spec: (place ? { ...rest, place } : rest) as DeliveryTargetSpec };
          });
          if (!(await writeTargetsIf(product.id, writes))) throw new Error(MOVED_UNASKED);
          return JSON.stringify({ written: true, places: places.map(({ target, place }) => ({ target, place: place ? placeLine(place) : null })), unasked: "no place here leaves the production rung, leaves the ladder, or changes its installation or group, so it needed no card" });
        }
        if (!opts.approve) throw new Error("a delivery target's place that leaves the production rung, leaves the ladder, or changes its installation or group is set only when the user accepts it on a card, and this surface has no card to raise — nothing was written");
        const read = async () => JSON.stringify(await Promise.all(names.map(async (n) => (await getDeliveryTarget(product.id, n))?.spec ?? null)));
        const before = await read();
        const verdict = await opts.approve({ kind: "places", product: product.name, places: proposed });
        if (verdict.stored) return verdict.stored;
        if (!verdict.approved) return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: "The user declined. Nothing was written." });
        return await withHeld(verdict, async (spend) => {
          if ((await read()) !== before) {
            await verdict.held?.void();
            throw new Error("a target on the card changed while the card was open, so what was accepted is not what would be written; nothing was written — list_deliveries to see them as they are, and propose again");
          }
          const specs = await specsNow();
          return await spend(async () => JSON.stringify({ approved: true, places: await write(specs) }));
        });
      },
    ),
    defTool(
      "remove_target",
      "Remove one of this product's delivery targets; the record of past deliveries stays. Where something still delivers through it — a chain naming it as a step, another target naming it in release.from or alsoReach, another product's target hosting it, or a delivery to it evaluated or running — it needs the user's Accept on a card, like a declaration, and in a turn the user did not start the card goes to their Inbox and the call returns at once, so make the identical call again after their Accept. Where nothing does, it is removed at once with no card (AFK-7228). set_targets removes several, or removes some and declares others, on one card.",
      { name: z.string().min(1).max(63) },
      async ({ name }) => {
        const product = await requireProduct();
        const current = await getDeliveryTarget(product.id, name);
        if (!current) throw new Error(`${product.name} has no delivery target ${name}`);
        // Nothing still delivers through it (AFK-7228): its removal only narrows, so it needs no card.
        if (!(await stillDeliversThrough(product, name)).length) {
          // Removed only while it still reads as it did and nothing has come to deliver through it since.
          const unused = async () => !(await stillDeliversThrough(product, name)).length;
          if (!(await writeTargetsIf(product.id, [{ name, was: current.spec, spec: null }], unused))) throw new Error(MOVED_UNASKED);
          return JSON.stringify({ removed: name, unasked: "nothing delivers through it — no chain step, release.from, alsoReach, hosts or delivery in flight — so its removal needed no card" });
        }
        return await parkTargetWrite({ action: "remove", name, current: describeTarget(name, current.spec, await listDeliveryTargets(product.id)), proposed: null, spec: null }, async () => {
          await removeDeliveryTarget(product.id, name);
          return JSON.stringify({ approved: true, removed: name });
        });
      },
    ),
    defTool(
      "set_chain",
      "Declare or change one of this product's delivery chains (AFK-1002): the delivery targets in order for one artefact (the backend: stg then prd; the iOS app: TestFlight then the App Store), each step listing the gates a version needs before it may go there. The workshop comes before the first step; every later step needs the version to have reached the step before, and nothing overrides that. Gates: `soak` (the Ops policy's soak: since it reached the step before), `window` (inside one of the policy's windows), `watch` (the policy's watch: since this step's last delivery), `tool` (a passing call of a declared tool, on this step or a named one, since it reached the step before: a migration replay, a fold-parity check, a backup), `verified` (every commit in the range verified at its Do, or read by the step's range review, so it goes with `range`), `range` (a release Verify passed the range as a whole), `floor` (the version's app-build floor against what the App Store sells), `journeys-accepted` (every complete journey's newest recording accepted by a person, with nothing changed since), `journeys-replayed` (every complete journey replayed against the version in its place, and passed); with no complete journey both pass. `alerts` (AFK-9442: no alert group it names reads bad, by key as read_alerts names it or a prefix ending `*`, and `cell-start:<cell id>` for the cell-start watch; a key with no reading yet holds) and `no-eval` (AFK-9442: no eval ran in the cell it names, by id, for the last 15 minutes, read from that cell's gateway and from the evals afk runs there): what the ops manager read before confirming, now read for every asker. `changes` (AFK-9593: patterns over the change set's items, each of `kind`, `name`, `key` and `line` a glob that must hold, such as `{kind: Service, line: LoadBalancer}` or `{key: pool.*}`: a change set with an item one names waits for the user as a Delivery on every deliver: line, whatever staging proved and whatever a role's verdict says; on any step, staging included). `watched` (AFK-5511, never on the first step: the step before took the version and was watched with it for the policy's watch:, within the Quality register's targets; ordered places are steps in a row, each later one naming it). `verdicts` retired with per-commit review (AFK-1751) and is refused. A rollback to a version a step ran before passes every gate but who may deliver, and a Production approver may override any gate but a skipped step, on the record. A target in no chain is judged as it always was. Written only when the user accepts it on a card, word for word; in a turn the user did not start, the card goes to their Inbox and the call returns at once, so make the identical call again after their Accept. Accepting it stamps the baseline of the chain, the head of main on the chain repo at that moment: the range of a first delivery starts there, and the checks run from there until a step runs something.",
      {
        name: z.string().min(1).max(63).describe("The chain's name: backend, ios, infra"),
        spec: chainSpecSchema.describe("The artefact and its steps, in order"),
      },
      async ({ name, spec }) => {
        const product = await requireProduct();
        const targets = await listDeliveryTargets(product.id);
        const problem = chainProblem(name, spec, targets, await listDeliveryChains(product.id));
        if (problem) throw new Error(problem);
        const current = await getDeliveryChain(product.id, name);
        const repo = chainRepo(spec, targets);
        return await parkTargetWrite(
          {
            chain: true,
            action: current ? "change" : "declare",
            name,
            current: current ? describeChain(name, current.spec) : null,
            proposed: describeChain(name, spec),
            spec,
          },
          async (baseline) => {
            const chain = await putDeliveryChain(product.id, name, spec, repo, baseline);
            return JSON.stringify({ approved: true, chain: name, declared: describeChain(name, chain.spec), baseline: chain.baseline });
          },
          () => mainHead(product, repo),
        );
      },
    ),
    defTool(
      "set_chains",
      "Declare, change or remove several of this product's delivery chains at once, on one card (AFK-3125): each declaration as set_chain takes it, with the same gates and checks, or `spec: null` to remove that chain (AFK-7334), after which its targets are judged as targets in no chain are. Removals are made first, so a chain declared in the same call may take a removed chain's targets. Use it for one change made across many chains, such as a gate's wording, or several removals, so the user accepts it once rather than once per chain; a call of removals alone still goes on the card. Written only when the user accepts the card, word for word, every chain in one write; where any of them moved while the card was open, nothing is written. In a turn the user did not start, the card goes to their Inbox and the call returns at once, so make the identical call again after their Accept. Accepting it stamps each chain's baseline as set_chain does.",
      {
        chains: z
          .array(z.object({ name: z.string().min(1).max(63).describe("The chain's name: backend, ios, infra"), spec: chainSpecSchema.nullable().describe("The artefact and its steps, in order; null removes the chain") }))
          .min(2)
          .max(20)
          .describe("The chains, each named once"),
      },
      async ({ chains }) => {
        if (!opts.approve) throw new Error("delivery chains are declared, changed or removed only when the user accepts them on a card, and this surface has no card to raise — nothing was written");
        const names = chains.map((c) => c.name);
        const twice = names.find((n, i) => names.indexOf(n) !== i);
        if (twice) throw new Error(`${twice} is named twice: name each chain once`);
        const product = await requireProduct();
        const targets = await listDeliveryTargets(product.id);
        const before = await listDeliveryChains(product.id);
        // Removals first, so a declaration here may take a removed chain's targets.
        for (const { name, spec } of chains) if (!spec && !before.some((c) => c.name === name)) throw new Error(`${product.name} has no delivery chain ${name}`);
        // Each judged against the others as they would stand, so two of them can't claim one target.
        let standing = before.filter((c) => !chains.some((e) => e.name === c.name && !e.spec));
        const proposed: ChainsProposal["chains"] = [];
        for (const { name, spec } of chains) {
          if (!spec) {
            proposed.push({ action: "remove", name, current: describeChain(name, before.find((c) => c.name === name)!.spec), proposed: null, spec: null });
            continue;
          }
          const problem = chainProblem(name, spec, targets, standing);
          if (problem) throw new Error(problem);
          const current = standing.find((c) => c.name === name) ?? null;
          proposed.push({ action: current ? "change" : "declare", name, current: current ? describeChain(name, current.spec) : null, proposed: describeChain(name, spec), spec });
          if (current) standing = standing.map((c) => (c.name === name ? { ...c, spec } : c));
          else standing = [...standing, { id: "", productId: product.id, name, spec, repo: chainRepo(spec, targets), baseline: "", createdAt: "", updatedAt: "" }];
        }
        const read = async () => JSON.stringify(await Promise.all(names.map(async (n) => (await getDeliveryChain(product.id, n))?.spec ?? null)));
        const was = await read();
        const verdict = await opts.approve({ kind: "chains", product: product.name, chains: proposed });
        if (verdict.stored) return verdict.stored;
        if (!verdict.approved) return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: "The user declined. Nothing was written." });
        return await withHeld(verdict, async (spend) => {
          if ((await read()) !== was) {
            await verdict.held?.void();
            throw new Error("a chain on the card changed while the card was open, so what was accepted is not what would be written; nothing was written — list_deliveries to see them as they are, and propose again");
          }
          const baselines = new Map<string, string>();
          for (const { spec } of chains) {
            if (!spec) continue;
            const repo = chainRepo(spec, targets);
            if (!baselines.has(repo)) baselines.set(repo, await mainHead(product, repo));
          }
          return await spend(async () => {
            const declared = [];
            const removed = [];
            for (const { name, spec } of chains) {
              if (spec) continue;
              await removeDeliveryChain(product.id, name);
              removed.push({ chain: name, removed: true });
            }
            for (const { name, spec } of chains) {
              if (!spec) continue;
              const repo = chainRepo(spec, targets);
              const chain = await putDeliveryChain(product.id, name, spec, repo, baselines.get(repo)!);
              declared.push({ chain: name, declared: describeChain(name, chain.spec), baseline: chain.baseline });
            }
            return JSON.stringify({ approved: true, chains: [...removed, ...declared] });
          });
        });
      },
    ),
    defTool(
      "remove_chain",
      "Remove one of this product's delivery chains. It needs the user's Accept on a card, like a declaration. Afterwards the targets in it are judged as targets in no chain are, and the evidence of past deliveries stays on record. set_chains removes several, or removes some and declares others, on one card.",
      { name: z.string().min(1).max(63) },
      async ({ name }) => {
        const product = await requireProduct();
        const current = await getDeliveryChain(product.id, name);
        if (!current) throw new Error(`${product.name} has no delivery chain ${name}`);
        return await parkTargetWrite({ chain: true, action: "remove", name, current: describeChain(name, current.spec), proposed: null, spec: null }, async () => {
          await removeDeliveryChain(product.id, name);
          return JSON.stringify({ approved: true, removed: name });
        });
      },
    ),
  ];
}

/** A repo's main head on afk's remote: a chain's baseline, as its acceptance stamps it. */
async function mainHead(product: Product, repoName: string): Promise<string> {
  const repo = product.repos.find((r) => r.name === repoName);
  if (!repo) throw new Error(`${product.name} has no repo ${repoName}`);
  const git = bareRepoPath(product.slug, repo.name);
  await prepareBare(git, repo.localPath);
  const main = await mainRefOf(git);
  if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
  const r = await run(tool("git"), ["rev-parse", main], { cwd: git });
  if (!r.ok || !r.stdout.trim()) throw new Error(`reading ${repo.name}'s main failed: ${r.out.slice(-300)}`);
  return r.stdout.trim();
}
