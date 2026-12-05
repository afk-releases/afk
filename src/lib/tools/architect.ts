import { z } from "zod";
import { pendingAmendmentFor } from "../store/bound/amendments";
import { refuseSetForProposal } from "../amendment-sets";
import { getArchitectState } from "../store/bound/architect";
import { getProduct, getTodo } from "../store/bound/products";
import { addProposalMessage, addProposalVersion, createProposal, getProposal, listProposals, setProposalArchitecture, withdrawProposal } from "../store/bound/proposals";
import { architectureDoc, rolesTakingQuestions, viewsDrift } from "../architect";
import { LANE_WINDOW_MS, MERGE_SHARE, pairKey } from "../architect-lane";
import { SPLIT_STEPS, type ShapeFigures } from "../domain/activity";
import { SLIDE_LINE_MAX, SLIDE_TITLE_MAX } from "../domain/demo-deck";
import { guardedText, slidePoints } from "./catalogue";
import { C4_VIEWS, incompleteEdges, readArchitecture } from "../architecture";
import { lineLabelBreaches } from "../line-labels";
import { signedDocAmendmentTools } from "./signed-amendments";
import { noteReleaseTool } from "./note-release";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The architect's tools (AFK-2427): `check_views`, the weekly check's own
 * comparison on demand, and `file_trust` and `draft_amendment` wired to the
 * Architecture alone. Those two refuse until a baseline is accepted, since
 * an amendment needs an accepted document to amend. `propose_shape` puts the
 * architect's own proposal, a split or a merge, to the user (AFK-2434),
 * refused unless the platform's last reading supports it. `note_release`
 * says what an unmanaged provider's release means for this product, and
 * moves its pin (AFK-2660).
 */
export function architectTools(productId: string, sessionId: string): HarnessTool[] {
  /** The trust todo of a pending Architecture change on this product, as a proposal carries it. */
  async function architectureTrust(ref: string) {
    const trust = await getTodo(ref);
    if (!trust || trust.productId !== productId || trust.hold !== "trust") throw new Error(`${ref} is not a trust todo on this product: pass the ref file_trust returned`);
    if (trust.state !== "open") throw new Error(`${trust.ref} is closed: draft the change again with file_trust`);
    const pending = await pendingAmendmentFor(trust.id);
    if (!pending || pending.document !== "architect") throw new Error(`${trust.ref} has no Architecture change pending: draft one with file_trust first`);
    await refuseSetForProposal(trust, pending);
    return trust;
  }

  /** The figures a new proposal carries, from the platform's last reading, or why the reading doesn't support it. */
  async function figuresFor(kind: "split" | "merge", part: string | undefined, repos: string[] | undefined, step: (typeof SPLIT_STEPS)[number] | undefined): Promise<ShapeFigures> {
    const state = await getArchitectState(productId);
    if (kind === "split") {
      if (!part || !step) throw new Error("a split needs part, by the key the lane check lists, and step, the rung on the ladder");
      const lane = state?.lane;
      if (!lane || Date.now() - Date.parse(lane.at) > LANE_WINDOW_MS) throw new Error("no lane has been read in the last 7 days: propose a split after the lane check runs, or after someone presses Check now");
      if (!lane.lane.pressed) throw new Error(`the ${lane.lane.repo} lane isn't under pressure (${lane.lane.over} of ${lane.lane.busyHours} busy hours over): no split is proposed for speed without it`);
      const found = lane.split.find((p) => p.key === part);
      if (!found) {
        const named = lane.parts.find((p) => p.key === part);
        throw new Error(named ? `${part} is crossed by ${named.crossed} of ${named.touching} recent changes: a split needs fewer than one in ten, out of at least 10` : `${part} is not a part of the ${lane.lane.repo} repo the lane check read: name one of ${lane.split.map((p) => p.key).join(", ") || "none"}`);
      }
      return { kind: "split", step, at: lane.at, lane: lane.lane, part: found, changes: lane.changes };
    }
    if (!repos || repos.length !== 2 || repos[0] === repos[1]) throw new Error("a merge needs two of this product's repos");
    const pair = state?.pairs.find((p) => pairKey(p) === pairKey({ a: repos[0], b: repos[1] }));
    if (!pair || pair.both / pair.either <= MERGE_SHARE) throw new Error(`${repos.join(" and ")} don't change together in more than one recent change in three, as the last check read them`);
    return { kind: "merge", at: state!.checkedAt ?? new Date().toISOString(), pair, changes: pair.either };
  }

  return [
    defTool(
      "check_views",
      "Compare the Architecture with what read_shape reads at main, both ways, as the weekly check does, counting a key your Architecture reference cites as cited: `undrawn` lists the reading's keys that nothing in the document or the reference cites, and `gone` the keys it cites that the reading no longer has, `relationshipsUndrawn` the products that a recorded relationship joins this one to but the context view doesn't draw, and `relationshipsUnrecorded` the other products of this client the context view draws as a System with no relationship recorded either way and none waiting in an Architecture change. A key cited as planned (`planned: <key> by <ref>`) that main lacks is listed under `waiting`, with the todo that plans it, while that todo or one needing it is open, and is gone once they close without the key. `unmarked` means the tables in the document have no Edge column, so no edge is marked, and the weekly check counts that as drift; `incompleteEdges` lists each edge whose Edge cell lacks a kind (time, hardware, money or flakiness), a seam or where the tests run, and `edges` counts those marked. `lineLabels` lists each line whose label breaks the rule on line labels, by view, its two aliases and its label, with what it breaks: a write that adds such a line, or changes a label to one, is refused, and one already accepted passes until a write changes it, so the weekly check never counts them. Pass `content` to check a draft before you write it; otherwise it checks this product's Architecture as it stands, accepted or not. It also lists which views the document draws and how many elements each has, so a view Mermaid can't find shows. It writes nothing.",
      { content: z.string().max(200_000).optional().describe("A draft of the whole Architecture to check, where it isn't written yet") },
      async ({ content }) => {
        const product = await getProduct(productId);
        if (!product) throw new Error(`no product ${productId}`);
        const doc = content ?? (await architectureDoc(productId))?.content;
        if (doc === undefined) throw new Error("this product has no Architecture yet: pass a draft as `content`");
        const views = readArchitecture(doc);
        const drift = await viewsDrift(product, doc);
        const labels = lineLabelBreaches(doc);
        return JSON.stringify({
          views: Object.fromEntries(C4_VIEWS.map((v) => [v, views.diagrams[v] ? { elements: views.diagrams[v]!.elements.length, relationships: views.diagrams[v]!.rels.length } : null])),
          cited: views.cited.length,
          undrawn: drift.undrawn,
          gone: drift.gone,
          ...(drift.relationships.length ? { relationshipsUndrawn: drift.relationships } : {}),
          ...(drift.unrecorded.length ? { relationshipsUnrecorded: drift.unrecorded } : {}),
          edges: Object.keys(views.edges).length,
          ...(drift.unmarked ? { unmarked: true } : {}),
          ...(Object.keys(incompleteEdges(views)).length ? { incompleteEdges: incompleteEdges(views) } : {}),
          ...(Object.keys(drift.waiting).length ? { waiting: drift.waiting } : {}),
          ...(drift.missing.length ? { unread: drift.missing } : {}),
          ...(labels.length ? { lineLabels: labels.map((b) => ({ view: b.view, from: b.from, to: b.to, label: b.label, breaks: b.breaks })) } : {}),
        });
      },
    ),
    defTool(
      "propose_shape",
      "Put your own proposal to the user: a split of a part out of its repo, or a merge of two repos, each as an Inbox item from this product's architect with your Architecture change, drawn before and after, and the figures the platform read. Propose only what the lane check or the weekly check told you of: a split needs the lane under pressure and a part that fewer than one recent change in ten crosses, a merge two repos that more than one change in three touches together, and anything else is refused. Draft the change first with file_trust, then call this with kind, the part (a split, by the key the lane check lists) or the two repos (a merge), step (a split's rung: repo, chain or runtime, the cheapest the part lacks), architecture (the trust todo's ref), a headline title, a line saying what it would change, and points saying what it buys and what it costs. With proposal, the id of one of yours, the call continues it: changed after you redraft the Architecture change with draft_amendment, a few points saying what changed (architecture, where the trust todo is another); reply, your words in the proposal conversation; withdraw, a line saying why you are withdrawing it. The user presses Accept, Reject or Redirect, and each press reaches you as a message about the proposal.",
      {
        proposal: z.string().min(1).optional().describe("The id of one of your open proposals, to continue it; omit to create one"),
        kind: z.enum(["split", "merge"]).optional(),
        part: z.string().trim().min(1).optional().describe("For a split, the key of the part"),
        repos: z.array(z.string().trim().min(1)).length(2).optional().describe("A merge's two repos"),
        step: z.enum(SPLIT_STEPS).optional().describe("A split's rung on the ladder, cheapest first"),
        architecture: z.string().trim().min(1).optional().describe("The ref of the trust todo with the Architecture change"),
        title: guardedText("title", SLIDE_TITLE_MAX).optional(),
        line: guardedText("line", SLIDE_LINE_MAX).optional(),
        points: slidePoints("What it buys and what it costs, for someone arriving cold").optional(),
        changed: z.array(z.string().trim().min(1).max(400)).max(8).optional().describe("A redraft's: what changed since the version before"),
        reply: z.string().trim().min(1).max(2000).optional().describe("Your words in the item's conversation"),
        withdraw: z.string().trim().min(1).max(400).optional().describe("Why you are withdrawing an open proposal of yours"),
      },
      async ({ proposal, kind, part, repos, step, architecture, title, line, points, changed, reply, withdraw }) => {
        const product = await getProduct(productId);
        if (!product || !(await rolesTakingQuestions(product)).includes("architect")) throw new Error("your Architecture isn't accepted yet, so you propose nothing");
        if (!proposal) {
          if (!kind || !architecture || !title || !line) throw new Error("a new proposal needs kind, architecture, title and line; to continue one, pass its id as proposal");
          if (changed || reply || withdraw) throw new Error("changed, reply and withdraw act on an existing proposal: pass its id as proposal");
          const figures = await figuresFor(kind, part, repos, step);
          const trust = await architectureTrust(architecture);
          const open = (await listProposals(productId)).filter((p) => p.state === "open" && p.fromJob === "architect");
          const subject = (f: ShapeFigures) => (f.kind === "split" ? `split:${f.part.key}` : `merge:${pairKey(f.pair)}`);
          const same = open.find((p) => p.figures && subject(p.figures) === subject(figures));
          if (same) throw new Error(`proposal ${same.id} already proposes this, still open: continue that one with proposal ${same.id}`);
          const made = await createProposal({ productId, title, line, points: points ?? [], designId: null, version: 1, sessionId, architectureTrustTodoId: trust.id, fromJob: "architect", figures });
          return JSON.stringify({ proposal: made.id, version: made.version, inbox: `proposal:${made.id}`, architecture: trust.ref, figures });
        }
        if (kind || part || repos || step) throw new Error("kind, part, repos and step make a new proposal: a proposal's figures don't change");
        const p = await getProposal(proposal);
        if (!p || p.productId !== productId || p.fromJob !== "architect") throw new Error(`no proposal ${proposal} of yours on this product`);
        const out: Record<string, unknown> = { proposal: p.id };
        if (withdraw) {
          if (p.state !== "open") throw new Error(`proposal ${p.id} is ${p.state}, so there is nothing to withdraw`);
          await withdrawProposal(p.id, withdraw);
          out.state = "withdrawn";
        }
        if (architecture) {
          const trust = await architectureTrust(architecture);
          if (p.state !== "open" || !(await setProposalArchitecture(p.id, trust.id))) throw new Error(`proposal ${p.id} is ${p.state}: an Architecture change attaches only to an open proposal`);
          out.architecture = trust.ref;
        }
        if (changed) {
          if (p.state !== "open") throw new Error(`proposal ${p.id} is ${p.state}: a settled proposal is not redrafted, propose a new one`);
          await addProposalVersion(p.id, p.version + 1, changed, { title, line, points });
          out.version = p.version + 1;
        } else if (title || line || points) {
          throw new Error("a proposal's words change only with a redraft: say what changed with changed");
        }
        if (reply) {
          await addProposalMessage(p.id, "agent", reply, { sessionId });
          out.replied = true;
        }
        if (Object.keys(out).length === 1) throw new Error("name what to do with it: changed after a redraft, architecture, reply or withdraw");
        return JSON.stringify(out);
      },
    ),
    noteReleaseTool(productId),
    ...signedDocAmendmentTools(
      productId,
      sessionId,
      "architect",
      "an element added, changed or removed in a view, with the evidence, from the weekly check's drift or a change of shape a session asked you about; or a relationship between this product and another product of the same client recorded, changed or removed, with the context view drawing it",
    ),
  ];
}
