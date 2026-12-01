import { NextResponse } from "next/server";
import { killSwitchRefusal } from "@/lib/kill-switch";
import { hasOwnSight, refusal, sightFrom } from "@/lib/access";
import { actorFrom } from "@/lib/actor";
import { personFrom } from "@/lib/sign-in";
import { getClient } from "@/lib/store/bound/clients";
import { getProduct } from "@/lib/store/bound/products";
import { sessionStarts } from "@/lib/session-starts";
import { livePresence } from "@/lib/live-presence";
import { parseAttachments } from "@/lib/attachments";
import { parseEffort } from "@/lib/domain/effort";
import { ALTITUDE_JOBS } from "@/lib/domain/jobs";
import { isRoleJob, type AltitudeJob } from "@/lib/domain/sessions";
import { JOB_PROFILE } from "@/lib/job-profiles";
import { explorationPlaces, explorationsPage } from "@/lib/explorations";
import { decodeSessionCursor, encodeSessionCursor } from "@/lib/session-pages";
import type { ExplorationsPayload } from "@/lib/domain/activity";
import type { SessionCursor } from "@/lib/domain/todos";
import { readRoute } from "@/lib/read-memo";
import { searchWords } from "@/lib/search-words";
import { explorationsFor } from "@/lib/exploration-sight";
import { scopeOfSession } from "@/lib/scope-of";
import { may } from "@/lib/sight";

/** The jobs a client-altitude session can start for: an exploration, and nothing else since AFK-661. */
const CLIENT_JOB_NAMES = ["explore"] as const;

export const dynamic = "force-dynamic";

/**
 * Every exploration, everywhere (AFK-323) — the global screen's one poll.
 *
 * This replaces the two per-altitude reads a product's Explorations tab and a
 * client's Explorations entry used to make. There is no `[id]` above it
 * because there is no attachment to scope it by: the screen is the directory
 * of every conversation started from a prompt, and *where* is a column on each
 * row rather than the address of the list.
 *
 * `?session=` names one the caller has been linked to. It is not a filter —
 * the whole list still comes back — it only says "and this one too, even if
 * its product is archived". The screen sends it whenever the selection is not
 * among the rows it already holds.
 *
 * Every one in Open comes back, and Delivering and Done a page at a time
 * (AFK-724, AFK-1591), all narrowed by `?product=` and `?client=` as the
 * screen's filter is, with an older page of one by `?place=` and `?before=`.
 * `?q=` is the screen's search (AFK-1594): its words, ANDed, narrow
 * Delivering's and Done's pages, and `found` counts the matches.
 *
 * Beside the rows, what the picker and the filter are drawn from: every active
 * product under its client.
 *
 * A person on a hub is sent only what is at the places they read
 * (AFK-1156, `explorationsFor`), and a `?session=` they can't read is
 * refused before the memo, as the gate refuses a key it can't find.
 */
export async function GET(req: Request) {
  const named = new URL(req.url).searchParams.get("session");
  if (named && hasOwnSight(req)) {
    const scope = await scopeOfSession(named);
    if (!may(sightFrom(req), "read", scope ?? { kind: "all" })) {
      return NextResponse.json({ error: "afk refused this request: you hold no role where this session is." }, { status: 403 });
    }
  }
  return read(req);
}

const read = readRoute(async (req: Request) => {
  const search = new URL(req.url).searchParams;
  const list = (name: string) => (search.get(name) ?? "").split(",").filter(Boolean);
  const before = decodeSessionCursor(search.get("before"));
  const asked = search.get("place");
  const place = asked === "delivering" || asked === "done" ? asked : null;
  const page = await explorationsPage({
    openId: search.get("session"),
    products: list("product"),
    clients: list("client"),
    place,
    before,
    words: searchWords(search.get("q") ?? undefined),
  });
  const token = (cursor: SessionCursor | null) => (cursor ? encodeSessionCursor(cursor) : null);
  // A page before the latest, of Delivering or Done: its rows and the token before it (AFK-724).
  if (before && place) return NextResponse.json({ sessions: page.sessions, more: token(page.more[place]) });
  const payload: ExplorationsPayload = {
    sessions: page.sessions,
    places: await explorationPlaces(),
    more: { delivering: token(page.more.delivering), done: token(page.more.done) },
    counts: page.counts,
    found: page.found,
    unmatched: page.unmatched,
  };
  return NextResponse.json(payload);
}, { memo: true, sight: explorationsFor });

/**
 * Start one, wherever it belongs. The composer says the place, so the body
 * carries it: the two routes this replaces took it from the path.
 */
export async function POST(req: Request) {
  const body = await req.json();
  const altitude = body.altitude;
  if (altitude !== "product" && altitude !== "client") {
    return NextResponse.json(
      { error: "altitude must be product or client" },
      { status: 400 },
    );
  }
  const attachId = String(body.attachId ?? "");
  // Starting a session is a Member's of its scope (AFK-1039).
  const refused = refusal(req, "steer", { kind: altitude, id: attachId });
  if (refused) return refused;
  const place = altitude === "product" ? await getProduct(attachId) : await getClient(attachId);
  if (!place) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) {
    return NextResponse.json({ error: "prompt required" }, { status: 400 });
  }
  const attachments = parseAttachments(body.attachments);
  if (!attachments) {
    return NextResponse.json({ error: "malformed attachments" }, { status: 400 });
  }
  const model = typeof body.model === "string" && body.model ? body.model : undefined;
  const effort = parseEffort(body.effort);
  if (effort === "bad") {
    return NextResponse.json({ error: "malformed effort" }, { status: 400 });
  }
  // Which rung it resolves on (AFK-149). Absent is an exploration — whatever
  // is typed into the composer; the Codebase pass button is the one
  // caller that says otherwise, and it only ever says so at product
  // altitude. A client has no job but `explore`, so each altitude validates
  // against its own list.
  const job: unknown = body.job ?? "explore";
  const validJobs = altitude === "product" ? ALTITUDE_JOBS : CLIENT_JOB_NAMES;
  if (!(validJobs as readonly string[]).includes(job as string)) {
    return NextResponse.json(
      { error: `job must be one of ${validJobs.join(", ")}` },
      { status: 400 },
    );
  }
  // A product manager starts from a sitting now, never from here (AFK-380,
  // AFK-372's plan: "managers are separate from explorations") — refused
  // whether or not the role is even switched on, unlike every other role
  // job below, which is refused only when it is off.
  // A job nobody starts by hand (a Verify, AFK-1746, started by what it verifies) says why on its profile.
  const notByHand = altitude === "product" ? JOB_PROFILE[job as AltitudeJob].notByHand : undefined;
  if (notByHand) {
    return NextResponse.json({ error: notByHand }, { status: 400 });
  }
  if (job === "product_manager") {
    return NextResponse.json(
      { error: "product_manager starts from a sitting, not an exploration" },
      { status: 400 },
    );
  }
  // A standing role only starts where its product has switched it on
  // (AFK-336) — off, `rolesOn` is empty and this refuses it.
  if (isRoleJob(job)) {
    const product = altitude === "product" ? await getProduct(attachId) : null;
    if (!product?.rolesOn.includes(job)) {
      return NextResponse.json(
        { error: `${job} is not switched on for this product` },
        { status: 400 },
      );
    }
  }
  // Who typed its first words (AFK-1038).
  const speaker = await actorFrom(req);
  // An exploration a `driver:` machine starts, as the proxy named it and
  // never the request (AFK-7909): it stands for the person its journey
  // names, so it is placed as theirs would be, and is no person otherwise.
  const driven = job === "explore" && !!personFrom(req)?.startsWith("driver:") ? { driven: true as const } : {};
  const stopped = await killSwitchRefusal("Starting an exploration");
  if (stopped) return NextResponse.json({ error: stopped }, { status: 409 });
  const session =
    altitude === "product"
      ? await sessionStarts.startProductSession(
          attachId,
          { text: prompt, attachments, speaker, ...driven },
          model,
          effort,
          job as AltitudeJob,
        )
      : await sessionStarts.startClientDocsSession(attachId, { text: prompt, attachments, speaker, ...driven }, model, effort);
  // The user typed this session's first words, so they are in it (AFK-526).
  livePresence.markUserPresent(session.id, speaker?.id ?? null);
  return NextResponse.json({ id: session.id }, { status: 201 });
}
