import { z } from "zod";

/**
 * What the sandbox's egress appliance says of its allow-list (AFK-9162). The
 * appliance reads the list each minute from a policy assignment and keeps the
 * one in place when a read fails, so a narrowing delivered to the list could
 * never take effect while nothing on afk's side heard. It now serves the
 * list's state to Host afk-egress-list (afk-deploy's
 * `terraform/bootstrap/egress_list.py`), and the throwaway executor reads it
 * from a throwaway cluster after each apply, printing one `AFK-EGRESS-LIST`
 * line: the state, the executor's clock beside it, or why there is none.
 * Since AFK-9263 it also reads it from a VM in the slot before an apply that
 * makes a cluster there, printing the same line as `AFK-EGRESS-PRE`, and
 * refuses the apply on a stale one; the alert reads both (AFK-9426), an
 * apply's reply the after-apply line alone.
 */

/** How old the list in place may be, at the reading, before it reads stale: ten of the appliance's one-minute reads. */
export const EGRESS_LIST_STALE_MS = 10 * 60_000;

const failure = z
  .object({
    reason: z.string().regex(/^[a-z_]{1,20}$/),
    status: z.number().int().nullable(),
    code: z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,63}$/).nullable(),
  })
  .nullable();

const egressListLine = z.object({
  appliance: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}$/),
  seen_at: z.number().int(),
  state: z
    .object({
      read_at: z.number().int().nullable(),
      tried_at: z.number().int(),
      failure,
      names: z.number().int().nullable(),
      suffixes: z.number().int().nullable(),
    })
    .optional(),
  unread: z.string().max(200).optional(),
});

export type EgressListLine = z.infer<typeof egressListLine>;

/** The executor's line, parsed; null where it isn't one. */
export function parseEgressListLine(raw: string): EgressListLine | null {
  try {
    const parsed = egressListLine.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The first `AFK-EGRESS-LIST` line in a log or a call's output, parsed. */
export function egressListLineIn(output: string | null): EgressListLine | null {
  for (const l of (output ?? "").split("\n")) {
    if (l.startsWith("AFK-EGRESS-LIST: ")) return parseEgressListLine(l.slice("AFK-EGRESS-LIST: ".length));
  }
  return null;
}

export type EgressReading = { prefix: "AFK-EGRESS-PRE" | "AFK-EGRESS-LIST"; line: EgressListLine & { state: NonNullable<EgressListLine["state"]> } };

/**
 * Every `AFK-EGRESS-PRE` and `AFK-EGRESS-LIST` line in a call's output that
 * carries the appliance's state, parsed, in the order printed (AFK-9426). A
 * line with none (no answer, or not the list's state) is no reading.
 */
export function egressReadingsIn(output: string | null): EgressReading[] {
  const out: EgressReading[] = [];
  for (const l of (output ?? "").split("\n")) {
    const prefix = l.startsWith("AFK-EGRESS-PRE: ") ? "AFK-EGRESS-PRE" : l.startsWith("AFK-EGRESS-LIST: ") ? "AFK-EGRESS-LIST" : null;
    if (!prefix) continue;
    const line = parseEgressListLine(l.slice(prefix.length + 2));
    if (line?.state) out.push({ prefix, line: { ...line, state: line.state } });
  }
  return out;
}

export interface EgressListJudged {
  /** null where the appliance gave no state to judge. */
  stale: boolean | null;
  /** How long before the reading the list was put in place, where it ever was. */
  ageMs: number | null;
  words: string;
}

function span(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

function failed(f: NonNullable<NonNullable<EgressListLine["state"]>["failure"]>): string {
  const more = [f.status, f.code].filter((x) => x !== null).join(" ");
  return `${f.reason.replace("_", " ")}${more ? ` (${more})` : ""}`;
}

/** The reading, judged against {@link EGRESS_LIST_STALE_MS}, in the words an apply's reply and the alert show. */
export function judgeEgressList(line: EgressListLine): EgressListJudged {
  const where = `the sandbox's egress appliance (${line.appliance})`;
  const s = line.state;
  if (!s) return { stale: null, ageMs: null, words: `no reading of the sandbox's egress list: ${line.unread ?? "no state"} at ${line.appliance}` };
  const lastTry = s.failure ? `; its last try, ${span(Math.max(0, line.seen_at - s.tried_at) * 1000)} before the reading, failed: ${failed(s.failure)}` : "";
  if (s.read_at === null) {
    return { stale: true, ageMs: null, words: `STALE: ${where} has never put a list it read in place, so it serves the empty list${lastTry}` };
  }
  const ageMs = Math.max(0, line.seen_at - s.read_at) * 1000;
  if (ageMs > EGRESS_LIST_STALE_MS) {
    return { stale: true, ageMs, words: `STALE: ${where} last put its allow-list in place ${span(ageMs)} before this reading, so a change delivered to the list since then hasn't taken effect${lastTry}` };
  }
  const counts = s.names !== null && s.suffixes !== null ? `, ${s.names} names and ${s.suffixes} suffixes` : "";
  return { stale: false, ageMs, words: `${where} put its allow-list in place ${span(ageMs)} before this reading${counts}${lastTry}` };
}
