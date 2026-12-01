import { getDeliveryTarget } from "./store/bound/deliveries";
import { getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { listDeclaredTools, listToolCalls } from "./store/bound/tools";
import type { ToolCall } from "./domain/declared-tools";
import type { DeclaredToolView, ProductToolsPayload, ToolCallView } from "./domain/delivery-chains";
import { argsOf, isAfkTool, whereAt } from "./declared-tools";
import { describeAfk } from "./afk-tools";
import { hrefForSession } from "./session-where";

/** A call's arguments in a line: `venue the-shed, commit`. */
export function argsLine(args: ToolCall["args"]): string {
  return Object.entries(args)
    .filter(([, v]) => v !== false)
    .map(([k, v]) => (v === true ? k : `${k} ${v}`))
    .join(", ");
}

const JOB_NAMES: Record<string, string> = { do: "Do", ops_manager: "Ops manager", product_manager: "Product manager", tech_lead: "Tech lead", ux_manager: "UX manager" };

/** A session job as a screen names it. */
export function jobName(job: string): string {
  return JOB_NAMES[job] ?? job.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/**
 * Whether a stored call was since answered: the same session made the
 * identical call again later, which is what it does once the user has
 * answered the card, whichever way. "Later" is read from the list's own
 * newest-first order, never from `startedAt`, which a re-call in the same
 * millisecond ties (AFK-2321).
 */
function answeredIn(c: ToolCall, newestFirst: ToolCall[]): boolean {
  if (c.state !== "stored") return false;
  const same = JSON.stringify(c.args);
  const at = newestFirst.indexOf(c);
  return newestFirst.slice(0, at).some((o) => o.sessionId === c.sessionId && o.tool === c.tool && o.step === c.step && JSON.stringify(o.args) === same);
}

/** Calls as the screens list them, newest first, each stored one marked where it has since been answered. */
export async function toToolCallViews(calls: ToolCall[], limit: number): Promise<ToolCallView[]> {
  return Promise.all(calls.slice(0, limit).map((c) => toToolCallView(c, answeredIn(c, calls))));
}

/** A call as the screens list it (AFK-991): who asked, linked to their session. "Last called" counts only a call that ran. */
export async function toToolCallView(c: ToolCall, answered = false): Promise<ToolCallView> {
  const s = c.sessionId ? await getSession(c.sessionId) : null;
  const job = c.job ? jobName(c.job) : "Unknown";
  // A Do is named by its todo's ref; a role by its job alone.
  const ref = s?.altitude === "todo" ? ((await getTodo(s.attachId))?.ref ?? null) : null;
  return {
    id: c.id,
    tool: c.tool,
    step: c.step,
    state: c.state,
    detail: c.state === "refused" || c.state === "declined" ? (c.reason ?? "") : argsLine(c.args),
    exitCode: c.exitCode,
    answered,
    startedAt: c.startedAt,
    who: ref ? `${ref} · ${job}` : job,
    href: s ? await hrefForSession(s) : null,
  };
}

/** A product's declared tools and their recent calls, as its Settings' Tools card reads them. */
export async function productTools(productId: string, limit = 10): Promise<ProductToolsPayload> {
  const tools = await listDeclaredTools(productId);
  const calls = await listToolCalls(productId, { limit: 200 });
  const views: DeclaredToolView[] = await Promise.all(
    tools.map(async (t) => {
      const last = calls.find((c) => c.tool === t.name && (c.state === "ok" || c.state === "failed" || c.state === "interrupted" || c.state === "running"));
      return {
        name: t.name,
        description: t.spec.description,
        afk: isAfkTool(t.spec) ? { tool: t.spec.afk, lines: describeAfk(t.spec).slice(1) } : null,
        command: isAfkTool(t.spec) ? `afk:${t.spec.afk}` : t.spec.command.join(" "),
        workload: isAfkTool(t.spec) ? "afk's server" : `${t.spec.workload}${t.spec.container ? `, container ${t.spec.container}` : ""}`,
        args: Object.entries(argsOf(t.spec)).map(([name, a]) => ({ name, type: a.type, values: a.values, required: a.required, ask: a.ask, description: a.description })),
        steps: await Promise.all(
          t.spec.steps.map(async (s) => {
            const place = whereAt(t.spec, s.step, await getDeliveryTarget(productId, s.step));
            return {
              step: s.step,
              jobs: s.jobs.map(jobName),
              credential: s.credential,
              unscoped: s.credential === null,
              where: typeof place === "string" ? null : place.where,
            };
          }),
        ),
        lastCall: last ? await toToolCallView(last) : null,
      };
    }),
  );
  return { tools: views, calls: await toToolCallViews(calls, limit) };
}
