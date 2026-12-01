import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { outsideRequest } from "../request-note";
import { outsideCount } from "../store/connection";
import { HTTP_HOLD_MS } from "./session-jobs";

/**
 * An act a session's script asks of a Mac over HTTP (AFK-8135): an install, a simulator or till op,
 * a screenshot, a print, a reach, a recording's start. Each can take a Mac minutes, past the hub's
 * machines door, which cuts a request at 60 s and answers `504 upstream request timeout` while afk
 * carries on, so the script can't tell whether the act happened. So the route holds the act up to
 * `HTTP_HOLD_MS` and answers its result where it ends by then. Otherwise the act runs on, kept here
 * by an id, and the route answers a caller that asked for it (`Prefer: respond-async`, RFC 7240)
 * 202 with the act, and any other a refusal naming it: a caller reading every 2xx as the act's
 * result must not take one for an install still under way. `GET /api/macs/jobs/<act>?wait=1`
 * waits on it as on a job.
 *
 * Acts live in the leader's memory, as the Mac's own channel does: a restart, or the standby taking
 * the door, forgets them, and an act afk no longer knows is unknown, never failed.
 */

export const ACT_PREFIX = "act-";

/** How long an ended act is kept for its caller to read. */
export const ACT_KEPT_MS = 15 * 60_000;

type Settled = { ok: true; value: unknown } | { ok: false; error: string };

interface Act {
  id: string;
  sessionId: string;
  what: string;
  done: Promise<void>;
  settled?: Settled;
  /** The act's result as a waiter reads it. */
  report: (value: unknown) => unknown;
}

const g = globalThis as unknown as { __afkMacActs?: Map<string, Act> };
const acts = (g.__afkMacActs ??= new Map());

export const isActId = (id: string): boolean => id.startsWith(ACT_PREFIX);

/** Whether the caller asked to be answered 202 rather than held (RFC 7240). */
export const asksAsync = (req: Request): boolean =>
  (req.headers.get("prefer") ?? "").split(",").some((p) => p.trim().toLowerCase() === "respond-async");

const waitAgain = (id: string) => `GET /api/macs/jobs/${id}?wait=1 waits on it (\`node mac.mjs job ${id}\` does)`;

/**
 * Start `run` as an act of the session's. It runs outside the request's note and count (2.44),
 * since it may outlive the request.
 */
export function startAct<T>(sessionId: string, what: string, run: () => Promise<T>, report: (value: T) => unknown = (v) => v): Act {
  const id = `${ACT_PREFIX}${randomUUID()}`;
  const act: Act = { id, sessionId, what, done: Promise.resolve(), report: report as (value: unknown) => unknown };
  act.done = outsideRequest(() =>
    outsideCount(() =>
      Promise.resolve()
        .then(run)
        .then(
          (value) => void (act.settled = { ok: true, value }),
          (e: unknown) => void (act.settled = { ok: false, error: e instanceof Error ? e.message : String(e) }),
        )
        .finally(() => setTimeout(() => acts.delete(id), ACT_KEPT_MS).unref?.()),
    ),
  );
  acts.set(id, act);
  return act;
}

/** Whether the act has ended within `ms`. */
async function heldFor(act: Act, ms: number): Promise<boolean> {
  if (act.settled) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([act.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
  return act.settled !== undefined;
}

/**
 * Hold a session's act for its route, up to `HTTP_HOLD_MS`: its result through `answer`, its
 * failure as a 409 in its own words, or, while it still runs, the act to wait on.
 */
export async function heldOverHttp<T>(
  req: Request,
  sessionId: string,
  what: string,
  run: () => Promise<T>,
  opts: { answer?: (value: T) => Response; report?: (value: T) => unknown } = {},
): Promise<Response> {
  const act = startAct(sessionId, what, run, opts.report);
  if (await heldFor(act, HTTP_HOLD_MS)) {
    const s = act.settled!;
    acts.delete(act.id);
    if (!s.ok) return NextResponse.json({ error: s.error }, { status: 409 });
    return opts.answer ? opts.answer(s.value as T) : NextResponse.json(s.value);
  }
  const running = { act: act.id, state: "running", what };
  if (asksAsync(req)) {
    return NextResponse.json(
      { ...running, note: `Still running: ${waitAgain(act.id)}.` },
      { status: 202, headers: { "preference-applied": "respond-async", location: `/api/macs/jobs/${act.id}` } },
    );
  }
  const error = `${what} is still running after ${HTTP_HOLD_MS / 1000} s, which is as long as the machines door lets afk hold a request; it has not failed: ${waitAgain(act.id)}`;
  return NextResponse.json({ ...running, error }, { status: 409 });
}

/**
 * One of the session's acts, as `GET /api/macs/jobs/<act>` reads it: held up to `HTTP_HOLD_MS`
 * with `wait`, and `done` with its result, `failed` with its error, or still `running`. Null where
 * afk knows no such act of the session's.
 */
export async function actReport(sessionId: string, id: string, wait: boolean): Promise<Record<string, unknown> | null> {
  const act = acts.get(id);
  if (!act || act.sessionId !== sessionId) return null;
  if (wait) await heldFor(act, HTTP_HOLD_MS);
  const s = act.settled;
  if (!s) return { act: id, what: act.what, state: "running", note: `Still running: ${waitAgain(id)} again.` };
  return s.ok ? { act: id, what: act.what, state: "done", result: act.report(s.value) } : { act: id, what: act.what, state: "failed", error: s.error };
}

/** Why afk can't say how an act went: it no longer knows it. */
export const unknownAct = (id: string) =>
  `afk knows no act ${id} of this session's: it ended over ${ACT_KEPT_MS / 60_000} minutes ago, or afk restarted or handed its door to its standby since, so whether it happened is unknown; look at the lease itself`;
