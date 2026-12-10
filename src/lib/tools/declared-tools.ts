import { z } from "zod";
import { refuseUnmanaged } from "../unmanaged";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { getProduct } from "../store/bound/products";
import { getDeclaredTool, getToolCall, listDeclaredTools, listToolCalls, putDeclaredTool, putDeclaredToolUnwrittenSince, removeDeclaredTool } from "../store/bound/tools";
import type { DeclaredToolSpec, ToolCall } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import { callerOf } from "../tool-callers";
import { callTool, declaredToolSchema, describeTool, toolProblem, type StepTarget } from "../declared-tools";
import type { ApproveToolCard, ToolDeclarationProposal } from "../session-channels";
import { platformOpsWorld, readOpsPolicy } from "../ops-wakes";
import { defTool, type HarnessTool } from "../harness-tool";
import { withHeld } from "../stored-card";
import { AFK_TOOL_GUIDE } from "../afk-tools/guide";
import { licensingAmendment, platformLicenceWorld, type LicenceWorld } from "../tool-licence";
import { spendAmendmentTool } from "../store/bound/amendments";
import { getTodo } from "../store/bound/products";

/**
 * Write a declaration on an amendment's Accept (AFK-13479), where one
 * licenses exactly this call (`licensingAmendment`): its Accept spent once,
 * then the write recorded with the amendment, the person whose Accept it
 * rests on and the calling session, made only where nothing wrote the name
 * since the Accept, read again in the write's own transaction. Null where
 * none licenses it, another call spent it first, or a write came between,
 * so the call gets its own Question; the Accept stays spent.
 */
async function writeOnLicence(w: LicensedCall, world: LicenceWorld): Promise<string | null> {
  const { job } = await callerOf(w.sessionId);
  const a = await licensingAmendment({ productId: w.product.id, name: w.name, spec: w.spec, sessionId: w.sessionId, job }, world);
  if (!a || !(await spendAmendmentTool(a.id, w.sessionId))) return null;
  const written = await putDeclaredToolUnwrittenSince(w.product.id, w.name, w.spec, { since: a.answeredAt!, sessionId: w.sessionId, amendmentId: a.id, person: a.answeredBy });
  if (!written) return null;
  const trust = (await getTodo(a.trustTodoId))?.ref ?? a.trustTodoId;
  return JSON.stringify({
    approved: true,
    tool: w.name,
    declared: describeTool(w.name, w.spec, w.targets),
    note: `Written on ${a.answeredBy!.name}'s Accept of ${trust}, whose amendment carried this declaration word for word; that Accept is now spent.`,
  });
}

/** A set_tool call a licence is read for, with the targets its answer describes the declaration by. */
interface LicensedCall {
  product: Product;
  name: string;
  spec: DeclaredToolSpec;
  sessionId: string;
  targets: Map<string, StepTarget>;
}

/** A call as a tool hands it back. */
export function reportCall(c: ToolCall) {
  return {
    call: c.id,
    tool: c.tool,
    step: c.step,
    args: c.args,
    command: c.command,
    state: c.state,
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.exitCode !== null ? { exit_code: c.exitCode } : {}),
    ...(c.output ? { output: c.output } : {}),
    asked_by: c.sessionId,
    job: c.job,
    started_at: c.startedAt,
    ...(c.endedAt ? { ended_at: c.endedAt } : {}),
  };
}

async function stepTargets(product: Product): Promise<Map<string, StepTarget>> {
  return new Map((await listDeliveryTargets(product.id)).map((t) => [t.name, t]));
}

/**
 * `set_tool`, `remove_tool`, `call_tool` and `list_tools` (AFK-991): a
 * product's declared tools, the one way a delivered environment changes
 * besides a delivery, and the record of every call.
 */
export function declaredToolTools(opts: {
  productId: string;
  sessionId: string;
  approve?: ApproveToolCard;
  /** What a licence reads (AFK-13479): afk's own store unless a test hands in another. */
  licence?: LicenceWorld;
}): HarnessTool[] {
  const requireProduct = async () => {
    const product = await getProduct(opts.productId);
    if (!product) throw new Error(`no product ${opts.productId}`);
    return product;
  };

  /**
   * Put a declaration's write to the user, and make it on a yes: what the
   * tool returns either way. Refused where the tool moved while the card
   * waited. A stored card's Accept is spent in the write's transaction
   * (AFK-2452).
   */
  const parkWrite = async (proposal: Omit<ToolDeclarationProposal, "kind" | "product">, write: () => Promise<string>): Promise<string> => {
    if (!opts.approve) {
      throw new Error("a tool is declared, changed or removed only when the user accepts it on a card, and this surface has no card to raise — nothing was written");
    }
    const product = await requireProduct();
    const before = JSON.stringify((await getDeclaredTool(product.id, proposal.name))?.spec ?? null);
    const verdict = await opts.approve({ kind: "declaration", product: product.name, ...proposal });
    // Stored for a user not in the turn (AFK-891): the call returns that, and nothing is written.
    if (verdict.stored) return verdict.stored;
    if (!verdict.approved) {
      return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: "The user declined. Nothing was written." });
    }
    return await withHeld(verdict, async (spend) => {
      if (JSON.stringify((await getDeclaredTool(product.id, proposal.name))?.spec ?? null) !== before) {
        await verdict.held?.void();
        throw new Error(`${proposal.name} changed while the card was open, so what was accepted is not what would be written; nothing was written — list_tools to see it as it is, and propose again`);
      }
      return await spend(write);
    });
  };

  return [
    defTool(
      "call_tool",
      "Call one of this product's declared tools on one of its steps: afk runs the tool's command inside the workload already deployed there, as the tool's own credential, and hands back the exit code and the output: whole up to 200 lines, else its first and last 100 and how many lines it cut between them. This is how a delivered environment (stg, prd) is acted on without a delivery: you hold no credential for one. The declaration sets everything — which steps, which jobs may call it, what arguments it takes — and a call outside it is refused and recorded. A call that supplies an \"ask\" argument (a boolean, as true) needs the user's Accept on a card each time; in a turn the user did not start, that card goes to their Inbox and the call returns at once with nothing run, and after their Accept you make the identical call again. Every attempt is recorded. A call still running after ten minutes comes back `running` with its id: call again with just `call` to read it. list_tools lists what is declared.",
      {
        tool: z.string().min(1).max(63).optional().describe("The tool's name"),
        step: z.string().min(1).max(63).optional().describe("The step to run it on: one of the steps it declares (stg, prd…)"),
        args: z.record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean()])).optional().describe("The tool arguments by name; leave an argument out to leave it out"),
        call: z.string().min(1).max(64).optional().describe("Instead: a call's id, to read it again"),
      },
      async ({ tool, step, args, call }) => {
        const product = await requireProduct();
        if (call !== undefined) {
          const c = await getToolCall(call);
          if (!c || c.productId !== product.id) throw new Error(`${product.name} has no tool call ${call}`);
          return JSON.stringify(reportCall(c));
        }
        if (!tool || !step) throw new Error("name the tool and the step (or a call, to read one again)");
        const outcome = await callTool(product, { tool, step, args: args ?? {} }, await callerOf(opts.sessionId), opts.approve);
        if (outcome.state === "stored") return outcome.note;
        return JSON.stringify({
          ...reportCall(outcome.call),
          // A minted token: the caller's alone, never in the record.
          ...(outcome.state !== "refused" && outcome.reply ? { result: outcome.reply } : {}),
          ...(outcome.state === "running" ? { next: "It is still running. Call call_tool with just this call's id to read it again." } : {}),
        });
      },
    ),
    defTool(
      "list_tools",
      "This product's declared tools, each as declared (where it runs on each step, the arguments with the \"ask\" ones marked, which jobs may call it there, the credential it runs as), and the recent calls, newest first: who asked, with what, and how each came out, refusals included. Name a tool for its calls only. The calls come `limit` at a time; where older ones follow, `more` names the \`before\` that reads the next page.",
      {
        tool: z.string().min(1).max(63).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        before: z.string().min(1).max(64).optional().describe("A call's id, as an earlier answer's `more` gives it: the calls older than it"),
      },
      async ({ tool, limit, before }) => {
        const product = await requireProduct();
        const targets = await stepTargets(product);
        const tools = (await listDeclaredTools(product.id)).filter((t) => !tool || t.name === tool);
        // One past the page says whether an older page follows (AFK-8984).
        const page = limit ?? 10;
        const read = await listToolCalls(product.id, { tool, limit: page + 1, beforeId: before });
        const calls = read.slice(0, page);
        return JSON.stringify({
          tools: tools.map((t) => ({ name: t.name, declared: describeTool(t.name, t.spec, targets), spec: t.spec })),
          calls: calls.map(reportCall),
          ...(read.length > page ? { more: { before: calls.at(-1)!.id } } : {}),
        });
      },
    ),
    defTool(
      "set_tool",
      "Declare or change one of this product's tools: a command afk runs for it inside a step's deployed workload (a `kubernetes` delivery target's), with no shell, as a credential scoped to what it does. Any session may propose one; it is written only when the user accepts it on a card, word for word, because a tool is trust: it sets what can be done to a delivered environment, and by whom. In a turn the user did not start, the card goes to their Inbox and the call returns at once; after their Accept, make the identical call again. Where a person accepted an amendment carrying exactly this name and spec (file_trust's or draft_amendment's tool) within the last 14 days, and you are the ops manager or the session that filed it, the call writes it at once on that Accept, once, with no Question (AFK-13479). The command is an argv: `{name}` puts an argument in, a token for an argument the call leaves out is left out, and a lone `{name}` token for a boolean becomes the flag when true. Mark an argument `ask` where using it is the real act (close-venue's `commit`, not its dry run): a call that supplies it needs the user's yes every time. Each step's `jobs` is who may call it there; on a step only the ops manager may deliver to (prd, by the accepted Ops policy's `deliver:` line) that is the ops manager alone, and an operation on prd, what was a production action, is such a tool. A step's `credential` is a delivery secret holding a kubeconfig whose role allows exactly this (pods/exec on that workload); null runs on afk's own access, allowed only where the step's own target already runs on it (a fixture's, afk's own hub). A tool runs the code already deployed at its step, so landing new code changes what it runs only once a delivery takes it there.\n\nOr declare one of afk's own tools, `{ afk: <tool>, description, config, steps }`: afk's code, run on afk's server as each step's credential, through the same card, jobs and record. The arguments are those of the afk tool. The tools and their config:\n" + AFK_TOOL_GUIDE,
      {
        name: z.string().min(1).max(63).describe("The tool's name: shop-e2e, close-venue, backup…"),
        spec: declaredToolSchema.describe("The declaration"),
      },
      async ({ name, spec }) => {
        const product = await requireProduct();
        refuseUnmanaged(product, "runs a tool in a workload of it");
        const targets = await stepTargets(product);
        const s = spec as DeclaredToolSpec;
        const problem = toolProblem(product, name, s, targets, await readOpsPolicy(product.id, platformOpsWorld), await listDeclaredTools(product.id));
        if (problem) throw new Error(problem);
        // An amendment's Accept that licenses exactly this declaration writes it once, with no Question (AFK-13479).
        const licensed = await writeOnLicence({ product, name, spec: s, sessionId: opts.sessionId, targets }, opts.licence ?? platformLicenceWorld());
        if (licensed) return licensed;
        const current = await getDeclaredTool(product.id, name);
        return await parkWrite(
          {
            action: current ? "change" : "declare",
            name,
            current: current ? describeTool(name, current.spec, targets) : null,
            was: current?.spec ?? null,
            proposed: describeTool(name, s, targets),
            spec: s,
          },
          async () => {
            await putDeclaredTool(product.id, name, s, { sessionId: opts.sessionId });
            return JSON.stringify({ approved: true, tool: name, declared: describeTool(name, s, targets) });
          },
        );
      },
    ),
    defTool(
      "remove_tool",
      "Remove one of this product's declared tools. It needs the user's Accept on a card, like a declaration; the record of past calls stays.",
      { name: z.string().min(1).max(63) },
      async ({ name }) => {
        const product = await requireProduct();
        const current = await getDeclaredTool(product.id, name);
        if (!current) throw new Error(`${product.name} declares no tool ${name}`);
        const targets = await stepTargets(product);
        return await parkWrite({ action: "remove", name, current: describeTool(name, current.spec, targets), proposed: null, spec: null, was: current.spec }, async () => {
          await removeDeclaredTool(product.id, name, { sessionId: opts.sessionId });
          return JSON.stringify({ approved: true, removed: name });
        });
      },
    ),
  ];
}

