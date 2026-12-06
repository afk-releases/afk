import { sweepDelivered, sweepMark } from "./store/bound/sweep-reads";
import { HUB_TARGET } from "./sweep-read";
import { LANDINGS_SWEEP_DAY_MS, LANDINGS_SWEEP_LISTED } from "./landings-sweep";
import { log } from "./log";

/**
 * The `hub` deliveries past the ops manager's sweep mark, told in its
 * briefing (AFK-13266). afk's own promotions deliver `hub` with no session
 * of the role on them, so `read_sweep` from the role's mark (AFK-11124) is
 * the only thing that brings a delivery to a wake, and a bullet in the
 * role's own documents asking every wake to call it went unkept from 2 Dec
 * 2026. So each ops manager session is told, as it starts, which deliveries
 * are past its mark and to read them before its own work, or that none is.
 * Read once at spawn, as the rest of a briefing is (adr/0008): a wake told
 * to a live session later is told to read again itself.
 */

export interface OpsHubDeps {
  mark(productId: string): Promise<string | null>;
  delivered(productId: string, since: string, until: string): Promise<{ version: string; deliveredAt: string }[]>;
}

const LIVE: OpsHubDeps = {
  mark: (productId) => sweepMark("ops_manager", productId),
  delivered: (productId, since, until) => sweepDelivered(productId, HUB_TARGET, since, until),
};

/** What the paragraph says: the read, or why it couldn't be made. */
export type OpsHubFacts =
  | {
      readAt: string;
      /** The role's sweep mark, or null before its first read. */
      mark: string | null;
      /** Where the list starts: the mark, or with none kept a day back. */
      since: string;
      /** The newest deliveries since then, oldest first, at most `LANDINGS_SWEEP_LISTED`. */
      hub: { version: string; deliveredAt: string }[];
      more: number;
    }
  | { readAt: string; unread: string };

/** The read at spawn. It never throws, since a throw here would refuse the role's session. */
export async function opsHubFacts(productId: string, now: Date = new Date(), deps: OpsHubDeps = LIVE): Promise<OpsHubFacts> {
  const readAt = now.toISOString();
  try {
    const mark = await deps.mark(productId);
    const since = mark ?? new Date(now.getTime() - LANDINGS_SWEEP_DAY_MS).toISOString();
    const all = await deps.delivered(productId, since, readAt);
    // The newest, as the Landings sweep lists them: the older ones are the read's first page anyway.
    const hub = all.slice(-LANDINGS_SWEEP_LISTED);
    return { readAt, mark, since, hub, more: all.length - hub.length };
  } catch (e) {
    log.error("ops-hub-briefing", `could not read the hub deliveries past the ops manager's mark on ${productId}`, e);
    return { readAt, unread: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200) };
  }
}

const LATER_TELL = "A wake told to this session later calls read_sweep without since before its own work, since this list is not read again.";

/** The paragraph, or null where the role keeps no mark and `hub` took nothing in the day before: a product with no `hub` to read. */
export function opsHubClause(f: OpsHubFacts): string | null {
  if ("unread" in f) return `As this session started, at ${f.readAt}, afk couldn't read which \`hub\` deliveries are past your role's sweep mark (${f.unread}). So call read_sweep without since before this wake's own work, and work any \`hub\` delivery it lists as *Ops standing holds* says.`;
  if (f.hub.length === 0) {
    if (!f.mark) return null;
    return `As this session started, at ${f.readAt}, no \`hub\` delivery had finished since your role's sweep mark, ${f.mark}, so this wake needs no read_sweep call for one. ${LATER_TELL}`;
  }
  const count = f.hub.length + f.more;
  const took = count === 1 ? "a delivery" : `${count} deliveries`;
  const head = f.mark
    ? `As this session started, at ${f.readAt}, \`hub\` had taken ${took} since your role's sweep mark, ${f.mark}, which no session of your role has read:`
    : `As this session started, at ${f.readAt}, your role kept no sweep mark on this product, and \`hub\` had taken ${took} in the day before:`;
  const call = f.mark
    ? "Before this wake's own work, call read_sweep without since: it reads from your mark and moves the mark to where it reaches."
    : `Before this wake's own work, call read_sweep with since ${f.since}: the mark is recorded where it reaches, and the next read goes on from there.`;
  return [
    head,
    ...f.hub.map((d) => `- ${d.version.slice(0, 12)} at ${d.deliveredAt}`),
    ...(f.more > 0 ? [`- and ${f.more} more before them, which read_sweep lists`] : []),
    `${call} While its answer says \`cut\`, call it again without since, until the mark is past the last delivery above. Then work each delivery's readings at an install, as *Ops standing holds* says. ${LATER_TELL}`,
  ].join("\n");
}

/** The paragraph for an ops manager session starting now, or null where it has none. */
export async function opsHubParagraph(productId: string, now: Date = new Date(), deps: OpsHubDeps = LIVE): Promise<string | null> {
  return opsHubClause(await opsHubFacts(productId, now, deps));
}
