import { z } from "zod";
import { getSession } from "../store/bound/sessions";
import { checkReadingsOnMain } from "../store/bound/landings";
import type { CheckReadingsRun } from "../domain/check-readings";
import { readsByDate } from "../history/reach";
import { WINDOW_TIME, windowInstant } from "./window-instant";
import { callerFor, requireRead } from "../reach";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `read_readings` (AFK-10240): the figures a product's own checks wrote to
 * the files their `readings:` name, as afk kept them against each run on
 * main (`check-readings.ts`). Served to explorations and roles alone, on
 * every product (`readsByDate`), and refused to anyone else who reaches it.
 */

export const READ_READINGS_REFUSAL = "read_readings serves explorations and roles, not a Do, a Verify, a Chat or a pass";

export const READ_READINGS_DESCRIPTION = `Read the figures a product's own checks wrote: each check in its \`.afk/checks.yaml\` that declares \`readings:\` writes a small JSON file of named numbers, and afk keeps them against every run, passed or failed. This gives each such check's newest run on main, a scheduled run or a run of a landing that landed, with its repo, check, trigger (land or schedule), commit, when it ended, and its readings: each a name and value, with the unit, target and better direction (higher or lower) the check gave. A run whose file was missing, malformed or past its cap shows \`unread\` with why, which is not the same as no figure. With \`since\`, each check also gives \`atSince\`, its newest run on main that ended at or before that time, so you see how each figure moved over the window; null where none had ended by then. A check that never kept readings on main is not listed. Served to explorations and roles only.`;

/** One check's readings now, and at `since` where it was asked. */
export interface CheckReadingsLine {
  repo: string;
  check: string;
  newest: Omit<CheckReadingsRun, "repo" | "check">;
  atSince?: Omit<CheckReadingsRun, "repo" | "check"> | null;
}

const runOf = ({ repo: _r, check: _c, ...run }: CheckReadingsRun) => run;

/** Each check's newest readings on main, and at `since`, by repo and check. */
export async function readingsLines(productId: string, since: string | null, filter: { repo?: string; check?: string } = {}): Promise<CheckReadingsLine[]> {
  const keep = (r: CheckReadingsRun) => (!filter.repo || r.repo === filter.repo) && (!filter.check || r.check === filter.check);
  const [now, then] = await Promise.all([checkReadingsOnMain(productId), since ? checkReadingsOnMain(productId, since) : Promise.resolve([])]);
  const before = new Map(then.filter(keep).map((r) => [`${r.repo}\n${r.check}`, r]));
  return now.filter(keep).map((r) => {
    const was = before.get(`${r.repo}\n${r.check}`);
    return { repo: r.repo, check: r.check, newest: runOf(r), ...(since ? { atSince: was ? runOf(was) : null } : {}) };
  });
}

/** `since` as an instant, read as every history-by-date tool reads it (AFK-10471, AFK-10536), or why not. */
function instant(value: string): number {
  try {
    return windowInstant(value, "since");
  } catch (e) {
    throw new Error(`read_readings: ${(e as Error).message}`);
  }
}

export function readingsTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "read_readings",
      READ_READINGS_DESCRIPTION,
      {
        product_id: z.string().min(1).optional().describe("Another product's id, within this session's reach; this session's own product when left out"),
        since: z.string().min(1).optional().describe(`An ISO date or time (${WINDOW_TIME}): each check's newest run on main that ended at or before it comes back too`),
        repo: z.string().min(1).optional().describe("Only this repo's checks"),
        check: z.string().min(1).optional().describe("Only the check of this name"),
      },
      async ({ product_id, since, repo, check }) => {
        const self = await getSession(opts.sessionId);
        if (!readsByDate(self?.job)) throw new Error(READ_READINGS_REFUSAL);
        const at = since === undefined ? null : instant(since);
        const productId = product_id ?? opts.productId;
        if (productId !== opts.productId) await requireRead(await callerFor(opts.sessionId, opts.productId), { productId }, { what: `Read the readings of product ${productId}` });
        const checks = await readingsLines(productId, at === null ? null : new Date(at).toISOString(), { repo, check });
        return JSON.stringify({ productId, ...(at !== null ? { since: new Date(at).toISOString() } : {}), checks });
      },
    ),
  ];
}
