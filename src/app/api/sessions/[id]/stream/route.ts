import { answerRefusal, ownerOfSessionId } from "@/lib/owners";
import { listClients } from "@/lib/store/bound/clients";
import { getTodo, listProductNames } from "@/lib/store/bound/products";
import { countSessionEventsSince, explorationStandings, getSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { foldJsonParts, foldKept, foldOf, tailOf, type FoldRead } from "@/lib/fold-cache";
import { redactEvent, redactEvents } from "@/lib/redact-read";
import { slimEvent, slimEvents } from "@/lib/slim-event";
import { currentRules, rulesNow } from "@/lib/redaction-rules";
import type { LiveSessionFace } from "@/lib/live-session-face";
import { liveSessions } from "@/lib/live-sessions";
import { onStoredEvent } from "@/lib/stored-events";
import { livePresence } from "@/lib/live-presence";
import { hereWithRoles } from "@/lib/session-rows";
import { arrive, hereNow as hereNowOf, onHere, type HereNow } from "@/lib/here-now";
import { actorFrom } from "@/lib/actor";
import { type SessionEvent } from "@/lib/domain/chrome-status";
import { type SessionReader } from "@/lib/domain/delivery-chains";
import { explorationResumability, isResumable, type HarnessSession, type SessionStatus } from "@/lib/domain/sessions";
import { sightFrom } from "@/lib/access";
import { scopeOfSession } from "@/lib/scope-of";
import { meets, roleIn, ROLE_NAME, type Sight } from "@/lib/sight";
import { fromAnotherSite } from "@/lib/sign-in";
import { isAutomated } from "@/lib/automated";
import type { SessionState, SessionTail } from "@/lib/transcript";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * SSE transcript stream: one `state` frame with the conversation as it stands
 * at ?from=<seq> (a long session's newest rows ahead of it, AFK-15279), then live events from whichever process carries the
 * session — following it across a revive or an adoption (AFK-758), rather
 * than staying bound to the one it found at connect.
 *
 * That first frame is where the transcript comes from now (AFK-139). It used
 * to arrive as the events themselves, replayed one `data:` frame at a time
 * from the top — and the worst session in the database is 22,360 of them,
 * 18MB, which the browser folded into 485 items one render at a time while
 * you watched it happen. Thirty times more event than content, and every byte
 * of it on the wire for a second viewer.
 *
 * So the fold moved here. `Transcript` is the browser's reducer, but it is
 * pure TypeScript with no DOM in it, so the server runs the same one and
 * sends the result — one frame, one parse, one render, 14× fewer bytes. Doing
 * it inside this handler rather than at a read of its own is what leaves no
 * seam: the fold and the live relay are decided together, under one `lastSeq`,
 * so there is no window between them for an event to fall into.
 *
 * A connection here is also how the server knows someone is *looking* at the
 * session: `SessionPanel` only holds the stream open while its document is
 * visible, so `live.addViewer()` counts eyes rather than tabs. That count
 * decides whether a blocked session is worth a push notification.
 *
 * Only a page someone is using counts (AFK-3107). A visible page with no
 * input for five minutes (`idle-client.ts`) reopens its stream from its last
 * seq with `?idle=1`, and a session's browser or any other software
 * (`isAutomated`) is nobody: both are relayed the transcript live, as every
 * reader is, but neither is a viewer, nor here now, nor noted as a reader.
 * The idle page's first input reopens it unmarked, and arriving then is the
 * look that reads a rest landed meanwhile.
 *
 * The stream goes out gzipped to a reader that takes gzip (AFK-14905), by
 * Next's own compression, which flushes what it has compressed after each
 * chunk this writes, so nothing live waits on more output. It is served
 * without `no-transform`, which that compression honours: a long session's
 * state frame was 15.6 MB uncompressed, and nothing in front of the board
 * compresses it. A route can't gzip for itself, since Next drops a
 * handler's own `Content-Encoding`.
 *
 * That makes this GET act — a viewer counted holds pushes back, and arriving
 * marks a rest read — and an `EventSource` only speaks GET, so it refuses
 * another site's page itself, as the gate does every POST (AFK-842).
 */

/**
 * How far behind a viewer has to be before the fold is worth more than the
 * events themselves.
 *
 * Both doors into this matter. Someone arriving at a four-hour session is
 * thousands of events behind and wants the fold. A tab hidden for ten seconds
 * is a handful behind and wants those events, because the fold would cost it
 * the whole transcript again to learn what a few kilobytes already said — and
 * it is the same tab, holding the same items, so replacing all of them would
 * be work done to arrive back where it was.
 */
const FOLD_ABOVE = 500;

/** The state frame's data, and the seq it leaves the viewer on. */
interface StateFrame {
  seq: number;
  data: string | AsyncIterable<string>;
}

/** The events since `from` as the state frame. */
async function deltaState(id: string, from: number): Promise<StateFrame> {
  const events = redactEvents(slimEvents(await listSessionEvents(id, from)), await currentRules());
  const delta: SessionState = {
    kind: "delta",
    seq: events.length > 0 ? events[events.length - 1].seq : from,
    events,
  };
  return { seq: delta.seq, data: JSON.stringify(delta) };
}

/** The whole conversation's fold as the state frame. */
async function foldState({ id, status }: HarnessSession): Promise<StateFrame> {
  const fold = await foldOf(id);
  const head: Omit<Extract<SessionState, { kind: "snapshot" }>, "snapshot"> = {
    kind: "snapshot",
    seq: fold.seq,
    status,
  };
  return { seq: fold.seq, data: snapshotFrame(JSON.stringify(head), fold) };
}

/** Whether a viewer at `from` is sent the fold rather than the events since. */
async function farBehind(id: string, from: number): Promise<boolean> {
  return (await countSessionEventsSince(id, from)) > FOLD_ABOVE;
}

/**
 * A long session's newest rows as a `tail` frame (AFK-15279), or null where
 * there are none to send ahead. For a page with nothing yet, opening a
 * session with no kept fold to serve (`foldKept`): its whole log has still to be read and
 * folded, and then sent, and all three grow with the session, where the
 * newest rows take one short read. A failure is said in the log alone, since
 * the state frame brings the same rows.
 */
async function tailFrame(id: string): Promise<string | null> {
  try {
    if (await foldKept(id)) return null;
    const tail: SessionTail = { items: await tailOf(id) };
    return tail.items.length > 0 ? `event: tail\ndata: ${JSON.stringify(tail)}\n\n` : null;
  } catch (e) {
    log.warn("sessions/stream", `could not send the newest rows of ${id} ahead of the transcript`, e);
    return null;
  }
}

/**
 * The conversation as it stands at `from`: the events since, when there are
 * few, or the fold of the whole thing when there are many.
 *
 * The fold reads from the top, never from `from` — a fold is the whole
 * conversation or it is nothing, and one started halfway would quietly serve
 * a transcript missing its head.
 *
 * Only the fold carries `status`, and deliberately: it is the arm where no
 * `status` event will be replayed to say what the session is doing, so the
 * row has to. A delta must not, because the row can be *ahead* of its own
 * events — a message that revived a dead session has the browser showing
 * `starting` before the new process has written a thing, and a row still
 * reading `ended` would drag it back.
 *
 * The fold is the kept one (`fold-cache.ts`, AFK-730), extended by whatever
 * was written since it was last served, so only the first viewer of a
 * session reads its whole log. Its JSON is written into the frame a piece
 * at a time as it is made, with the thread let go between slices
 * (`foldJsonParts`, AFK-11490), never stringified whole: one long session's
 * is hundreds of megabytes.
 *
 * Both arms, and every event relayed after them, are the events as the
 * redaction rules now read them (AFK-994): the fold is made of them, and the
 * rest pass through `redactEvent` here. Each is slimmed first (`slimEvent`,
 * AFK-3672): no picture's bytes, and no `tool_use_result`, since the browser
 * reads neither and one design's stills made a first frame of 8.4 MB.
 *
 * A page opening a long session whose fold isn't kept is sent its newest
 * rows ahead of that frame (`tailFrame`, AFK-15279). Answers the seq the
 * state frame leaves the viewer on, or null where the stream closed part-way.
 */
async function catchUp(record: HarnessSession, from: number, frame: (text: string) => void, closed: () => boolean): Promise<number | null> {
  const fold = await farBehind(record.id, from);
  const tail = fold && from === 0 ? await tailFrame(record.id) : null;
  if (closed()) return null;
  if (tail) frame(tail);
  const state = fold ? await foldState(record) : await deltaState(record.id, from);
  return (await writeState(state, frame, closed)) ? state.seq : null;
}

/**
 * Write the state frame: whole, or a long session's fold in pieces as it is
 * made (AFK-11490). False where the stream closed part-way.
 */
async function writeState(state: StateFrame, frame: (text: string) => void, closed: () => boolean): Promise<boolean> {
  const pieces = typeof state.data === "string" ? [state.data] : state.data;
  frame(`id: ${state.seq}\nevent: state\ndata: `);
  for await (const piece of pieces) {
    if (closed()) return false;
    frame(piece);
  }
  frame("\n\n");
  return true;
}

/** The snapshot's frame data a piece at a time (AFK-11490), the head's closing brace taken off and put back after the fold. */
async function* snapshotFrame(head: string, fold: FoldRead): AsyncGenerator<string> {
  yield `${head.slice(0, -1)},"snapshot":`;
  yield* foldJsonParts(fold);
  yield "}";
}

/**
 * Said each time the stream binds a process, at connect or on following one
 * (AFK-758): whatever a viewer was told by a `detached` — on this connection,
 * or on one the browser's own reconnect replaced — a process carries the
 * session now.
 */
const ATTACHED = `event: attached\ndata: {}\n\n`;

export async function GET(req: Request, { params }: Params) {
  const refusal = fromAnotherSite(req.headers);
  if (refusal) return new Response(`afk refused this request: ${refusal}.`, { status: 403 });
  const { id } = await params;
  const record = await getSession(id);
  if (!record) return new Response("not found", { status: 404 });
  // What this reader may do here is said from their sight (AFK-1039), read where the GET is declared to cut (AFK-2033).
  const sight = sightFrom(req);

  // `Last-Event-ID` beats the query string, because it is newer. EventSource
  // reconnects on its own after a dropped connection, and it reconnects to
  // the URL it was opened with — so a flaky link would ask for `from=0` over
  // and over, and be handed the whole fold each time, for events it already
  // has.
  const lastEventId = Number(req.headers.get("last-event-id") ?? 0) || 0;
  const asked = Number(new URL(req.url).searchParams.get("from") ?? 0) || 0;
  const from = Math.max(0, asked, lastEventId);
  const encoder = new TextEncoder();
  // Who is reading (AFK-1038): here now, by person, while this stream is open.
  const reader = await actorFrom(req);
  // Whether this stream is someone looking (AFK-3107): not an idle page, nor software.
  const counted = !idleAsked(req) && !isAutomated(req.headers.get("user-agent"));

  // Reassigned as the stream follows the session from process to process.
  // Hoisted out of `start` so `cancel` can reach it: a viewer that leaks is a
  // session that silently stops notifying, which is the worse direction to
  // fail in.
  let cleanup = () => {};

  const stream = new ReadableStream({
    async start(controller) {
      const frame = (text: string) => controller.enqueue(encoder.encode(text));

      // Listening before the catch-up is read (AFK-654): an event written
      // while `catchUp` awaits the store would otherwise be in neither the
      // catch-up nor the relay. What arrives meanwhile is held, and relayed
      // after the state frame where the catch-up did not cover it.
      // One that has already ended is no process (AFK-2309): it stays in the
      // map for a minute after (`forgetEnded`), carrying nothing more.
      const found = liveSessions.get(id);
      let live: LiveSessionFace | undefined = found && !over(found.status) ? found : undefined;
      const held: SessionEvent[] = [];
      let relay: ((event: SessionEvent) => void) | null = null;
      const onEvent = (event: SessionEvent) => {
        if (relay) relay(event);
        else held.push(event);
      };
      live?.emitter.on("event", onEvent);
      // What is written to the store alone, with no process to emit it (AFK-13835), such as an idle session's new owner.
      let stopStored = onStoredEvent(id, onEvent);

      let closed = false;
      let started = false;
      let relayed = from;
      let release = () => {};
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let stopFollowing = () => {};
      let leave = () => {};
      let stopHere = () => {};
      cleanup = () => {
        closed = true;
        release();
        release = () => {};
        leave();
        leave = () => {};
        stopHere();
        stopHere = () => {};
        clearInterval(heartbeat);
        live?.emitter.off("event", onEvent);
        stopFollowing();
        stopStored();
        stopStored = () => {};
      };

      // What this reader may do here (AFK-1039), and whose it is (AFK-1132).
      const sayReader = async () => {
        const reader = await readerOf(req, record, sight);
        if (!closed) frame(`event: reader\ndata: ${JSON.stringify(reader)}\n\n`);
      };

      const relayOne = (event: SessionEvent) => {
        // A catch-up, or a store read, may already have covered this seq.
        if (event.seq <= relayed) return;
        relayed = event.seq;
        try {
          frame(`id: ${event.seq}\ndata: ${JSON.stringify(redactEvent(slimEvent(event), rulesNow()))}\n\n`);
        } catch {
          cleanup();
        }
        // A new owner moves who may answer (AFK-1132): the reader hears it.
        if (event.type === "owner_changed") void sayReader().catch(() => {});
        // The process ended under the reader (AFK-2309): said now, as at connect.
        if (endsIt(event)) void queue(detach);
      };

      /**
       * Everything written since the last seq relayed, in seq order: what
       * the store holds and what was held off the live process while it was
       * read. A process that came up while nobody here listened to it has
       * already written its first events, and only the store has them.
       */
      const drain = async () => {
        relay = null;
        const missed = await listSessionEvents(id, relayed);
        if (closed) return;
        relay = relayOne;
        for (const event of [...held, ...missed].sort((a, b) => a.seq - b.seq)) relayOne(event);
        held.length = 0;
      };

      /**
       * Follow the session to a new process (AFK-758): a revive, or an
       * adoption after an install. The old one's emitter carries nothing
       * from here, so the subscription and the viewer both move.
       */
      const follow = async (next: LiveSessionFace) => {
        if (closed || next === live) return;
        live?.emitter.off("event", onEvent);
        release();
        release = () => {};
        live = next;
        live.emitter.on("event", onEvent);
        // Before the state frame, the read after it covers the move.
        if (!started) return;
        if (counted) release = live.addViewer(reader?.id ?? null);
        frame(ATTACHED);
        await drain();
      };

      // One at a time, in order: a second revive must not interleave with
      // the store read of the first.
      let following: Promise<void> = Promise.resolve();
      const queue = (step: () => Promise<void>) => {
        following = following.then(step).catch(() => cleanup());
        return following;
      };
      stopFollowing = liveSessions.onLive(id, (next) => void queue(() => follow(next)));

      /**
       * The process this stream follows has ended or errored (AFK-2309), so
       * the reader is told `detached` at once rather than at its next
       * connect: it stays in the live map for a minute after, and the page
       * read as live all that while. A revive that came first is left alone.
       * As at connect, one nothing can resume closes the stream, and one
       * that can stays open for the process a revive brings.
       */
      const detach = async () => {
        if (closed || (live && !over(live.status))) return;
        release();
        release = () => {};
        const { resumable, why } = await resumabilityOf((await getSession(id)) ?? record);
        if (closed || (live && !over(live.status))) return;
        frame(`event: detached\ndata: ${JSON.stringify({ resumable, ...(why ? { why } : {}) })}\n\n`);
        if (!resumable) {
          cleanup();
          controller.close();
        }
      };

      // The catch-up, whole, before anything live. Its `id:` is what a
      // reconnect comes back with, so a fold is never served twice.
      const caughtUp = await catchUp(record, from, frame, () => closed);
      if (caughtUp === null) return;
      relayed = caughtUp;
      // What this reader may do here (AFK-1039): a Viewer's box is a line instead.
      await sayReader();
      // Read before anyone is told who is here, so `detached` follows the
      // reader as it always has. An exploration is also out of reach once
      // Claude Code has dropped its conversation for age (AFK-2460).
      const reach = live ? null : await resumabilityOf(record);

      // Here now (AFK-1038): every change to who has this session open, to
      // every viewer, each with their role at its scope.
      let saying: Promise<void> = Promise.resolve();
      const sayHere = (here: HereNow[]) => {
        saying = saying
          .then(async () => {
            const people = await hereWithRoles(record, here);
            if (!closed) frame(`event: here\ndata: ${JSON.stringify(people)}\n\n`);
          })
          .catch(() => {});
      };
      // Listening after arriving, then told once, so a second tab of someone
      // already here hears the list too. A tab that closed during the awaits
      // above has already cleaned up, while `leave` and `stopHere` were still
      // nothing: registering then would leave its reader here now, and the
      // listener holding this stream, for the life of the process (AFK-12742).
      const arriveHere = (): boolean => {
        if (closed) return false;
        if (counted) leave = arrive(id, reader);
        stopHere = onHere(id, sayHere);
        sayHere(hereNowOf(id));
        return true;
      };
      if (!arriveHere()) return;
      // On a hub, a reader the session's agent hasn't been told of is noted
      // for its next turn (AFK-1022's answer on AFK-1038).
      if (reader && counted) void livePresence.noteReader(id, reader).catch((e) => log.error("sessions/stream", `could not note ${reader.name} reading ${id}`, e));

      await queue(async () => {
        started = true;
        if (closed) return;
        if (!live) {
          // No process (a rest that ended, or a server restart). With a
          // recorded CLI session id the conversation is resumable, and the
          // stream stays open for the process a revive or an adoption
          // brings, which `follow` announces as `attached`. Without one, or
          // on a retired job's (AFK-661), nothing can bring one: the
          // transcript really is all we have.
          const { resumable, why } = reach ?? (await resumabilityOf(record));
          frame(`event: detached\ndata: ${JSON.stringify({ resumable, ...(why ? { why } : {}) })}\n\n`);
          if (!resumable) {
            cleanup();
            controller.close();
            return;
          }
          // What is written to the store alone meanwhile, and from here on, is relayed (AFK-13835).
          await drain();
        } else {
          if (counted) release = live.addViewer(reader?.id ?? null);
          frame(ATTACHED);
          // Re-read (AFK-654): a revive while the catch-up was read made a
          // new process, whose earliest events only the store carries.
          await drain();
        }
        heartbeat = setInterval(() => {
          try {
            frame(`: ping\n\n`);
          } catch {
            cleanup();
          }
        }, 25000);
      });
      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {}
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      // No `no-transform` (AFK-14905): Next's compression gzips the stream, flushing each chunk.
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

/** Whether a session in this status has no process carrying it on. */
function over(status: SessionStatus | undefined): boolean {
  return status === "ended" || status === "error";
}

/** A process's own word that it has ended or errored: its last `status` event. */
function endsIt(event: SessionEvent): boolean {
  return event.type === "status" && over((event.payload as { status?: SessionStatus } | null)?.status);
}

/** Whether the page asked for this stream as idle (AFK-3107): `?idle=1`. */
function idleAsked(req: Request): boolean {
  return new URL(req.url).searchParams.get("idle") === "1";
}

/** What a reader may do in a session (AFK-1039), from the proxy's sight and the session's scope. */
async function readerOf(req: Request, record: HarnessSession, sight: Sight): Promise<SessionReader> {
  const scope = await scopeOfSession(record.id);
  // A session whose owner is gone is at All clients: only a role there reaches it.
  const role = roleIn(sight, scope ?? { kind: "all" });
  const names = scope?.kind === "client" ? await listClients() : await listProductNames();
  const where = scope && scope.kind !== "all" ? (names.find((n) => n.id === scope.id)?.name ?? "") : "";
  // Read afresh each time (AFK-13835): an owner_changed sends this again, and the record read at connect holds the old owner.
  const owner = await ownerOfSessionId(record.id);
  const steers = meets(role, "steer");
  const ref = record.altitude === "todo" ? ((await getTodo(record.attachId))?.ref ?? null) : record.ref;
  const person = await actorFrom(req);
  // Who may answer (AFK-1132): the same gate a press meets (`answerRefusal`).
  const answers = steers && answerRefusal(owner, person, ref) === null;
  return { steers, role: role ? ROLE_NAME[role] : null, where, owner, answers, ownerRef: ref, scope };
}

/**
 * Whether a message can bring this session back, and for an exploration
 * that can't, why (AFK-2460): `too_old` where its newest turn is older than
 * Claude Code keeps a conversation, never on Kiro (AFK-9143), `lost` where
 * afk has no handle for it.
 * Every other session reads `isResumable` alone, as before.
 */
async function resumabilityOf(record: HarnessSession): Promise<{ resumable: boolean; why: "too_old" | "lost" | null }> {
  if (record.altitude !== "product" && record.altitude !== "client") return { resumable: isResumable(record), why: null };
  const [standing] = await explorationStandings({ ids: [record.id] });
  if (!standing) return { resumable: isResumable(record), why: null };
  const { resumable, tooOld } = explorationResumability(standing);
  return { resumable, why: resumable ? null : tooOld ? "too_old" : "lost" };
}
