import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { getProduct, getTodo } from "@/lib/store/bound/products";
import { getSession } from "@/lib/store/bound/sessions";
import { onHub } from "@/lib/hub";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { heldRecordHead } from "@/lib/held-record";
import { bareRepoPath } from "@/lib/git-remote";
import { mainNameOf } from "@/lib/main-ref";
import { ownTerminals, openTerminal, placeTerminal, startTerminal, warmTerminal, type CloudWhere } from "@/lib/shell-pods/shells";
import { shellImage } from "@/lib/shell-pods/pods";
import { placeOf } from "@/lib/terminal-place";
import { openSessionShell, SESSION_SHELL_WAIT_MS, sessionShells } from "@/lib/session-shells";

export const dynamic = "force-dynamic";

/** What a terminal route answers off a hub (AFK-2282): a terminal is a hub's shell pods. */
const NEEDS_A_HUB = "a terminal needs a hub";

/** What a POST for the person's own terminal answers on a hub with no image for terminals (AFK-8592). */
export const NO_OWN_TERMINAL = "This hub has no terminal of yours.";

/**
 * The shells behind the terminal drawer, each in a person's shell pod on a
 * hub. Off a hub there are none (AFK-2282): GET, POST and DELETE answer 409.
 *
 * GET lists them — the drawer's tab strip, which is the same list in every
 * browser because the shells live here rather than in a page.
 *
 * POST opens one. Where it opens is said by what the page knows: a repo of a
 * product, the product's workspace, or home when the page is not a
 * product's at all.
 *
 * POST also carries what AFK-276's command card needs, which is why this
 * route rather than that one owns it: a `label` and a `note` for the tab, the
 * `requestId` the card is parked on and the `placedBy` ref the banner names,
 * `cursor` for where to leave the cursor afterwards, and `place`, text to put
 * at the prompt **without running it**. A newline in that text is refused here
 * rather than stripped — "placing never runs anything" is the platform's
 * promise to the person reading the card, and a newline would break it.
 * Everything else about the card is AFK-276's.
 *
 * The shells are the person's own (AFK-1124, ADR 0083), in their shell pod,
 * and never a process in the hub's own container: GET lists that pod's, with `cloud` saying whether it is starting and when it last closed
 * for an hour idle, and POST opens one there, making the pod first.
 *
 * **Answering at once** (AFK-4624): making the pod and bringing the repos in
 * outlasts the door's cut on a cold pod, so a POST with `background: true`
 * for the person's own terminal answers `202 { open }` as soon as it has
 * checked what it was sent, and the open goes on here. GET lists it under
 * `opens`, by the id the drawer sent as `openId` or the card's `requestId`,
 * with the step it is at and, once it ends, its shell or why it failed. A
 * POST without the flag waits for the shell and answers `{ shell }`, as a
 * page from before this did. A wait for room in the shells' quota goes on
 * while that request does, or while the person reads this list; a
 * background open's only while they read it (AFK-9955), so a person who
 * closed the drawer or left the page gets no pod.
 *
 * **Warming** (AFK-4625): a command card on the person's screen POSTs
 * `warm: true` for its product, and its repo where it names one. That answers
 * `202 { warming }` at once, under the same gate as an open, and makes the
 * pod and brings the repos up to main with no shell opened and nothing
 * placed, so the press that follows is quick.
 *
 * **A cell session's shell** (AFK-964): on a hub, POST with `sessionId` (the
 * drawer on a session's page) opens a shell in that session's pod instead,
 * through its runner, and GET lists those beside the person's own. Nothing
 * is placed there: a command card's `place` with a `sessionId` is refused.
 *
 * **Into an open terminal** (AFK-6420): POST with `into`, a shell id, puts
 * a command card's `place` at that terminal's prompt in place of opening a
 * new one, only while it is free and only where it opened at the card's
 * place; a shell opened at a product carries that place as `at`.
 *
 * **A hub with no image for terminals** (AFK-8592, ADR 0083): where the
 * server has no `AFK_SHELL_IMAGE` the chart made no namespace or Role for
 * shell pods, so nothing here asks the cluster about the person's own. GET
 * answers their shells in sessions' pods alone, with `ownTerminal: false`
 * beside `hub: true`, and no `cloud`; a POST for their own terminal, warm or
 * `into` included, answers 409 in words at once.
 *
 * **Inside the door's cut** (AFK-5442): GET answers within
 * `LIST_WAIT_MS` of its arrival, or 503 in words, while the agent of a pod
 * this server isn't watching doesn't answer the list; POST with `sessionId`
 * answers with the shell or a refusal in words within
 * `SESSION_SHELL_WAIT_MS` of its arrival, whatever the session's runner does.
 */
export async function GET(req: Request) {
  const arrived = Date.now();
  if (!onHub()) return NextResponse.json({ error: NEEDS_A_HUB }, { status: 409 });
  const personId = personIdOf(personFrom(req));
  if (!personId) return NextResponse.json({ error: "a hub's terminal is a person's own" }, { status: 403 });
  const inSessions = sessionShells(personId);
  if (!shellImage()) {
    return NextResponse.json({ shells: byCreation(inSessions), hub: true, ownTerminal: false, opens: [] });
  }
  try {
    const own = await ownTerminals(personId, arrived);
    return NextResponse.json({ ...own, hub: true, ownTerminal: true, shells: byCreation([...own.shells, ...inSessions]) });
  } catch (e) {
    return NextResponse.json({ error: message(e) }, { status: 503 });
  }
}

export async function POST(req: Request) {
  // A session pod's shell answers by one deadline taken here (AFK-5442).
  const deadline = Date.now() + SESSION_SHELL_WAIT_MS;
  const body = await req.json().catch(() => ({}));
  const place = typeof body.place === "string" ? body.place : null;
  if (place !== null && /[\n\r]/.test(place)) {
    return NextResponse.json(
      { error: "text placed at a prompt cannot contain a newline" },
      { status: 400 },
    );
  }
  if (!onHub()) return NextResponse.json({ error: NEEDS_A_HUB }, { status: 409 });
  return await openOnHub(req, body, place, deadline);
}

/** POST on a hub: a shell in the person's own pod, never in this container. */
async function openOnHub(req: Request, body: Record<string, unknown>, place: string | null, deadline: number): Promise<Response> {
  const personId = personIdOf(personFrom(req));
  if (!personId) return NextResponse.json({ error: "a hub's terminal is a person's own" }, { status: 403 });
  if (typeof body.sessionId === "string" && body.sessionId) {
    if (body.warm === true) return NextResponse.json({ error: "a session's pod is already up: only your own terminal is warmed" }, { status: 400 });
    return await openInSession(personId, body.sessionId, place, deadline);
  }
  if (!shellImage()) return NextResponse.json({ error: NO_OWN_TERMINAL }, { status: 409 });
  let where: CloudWhere;
  let label = "home";
  let note: string | null = null;
  let at: string | null = null;
  if (typeof body.productId === "string" && body.productId) {
    const product = await getProduct(body.productId);
    if (!product) return NextResponse.json({ error: `no product ${body.productId}` }, { status: 400 });
    const repo = typeof body.repo === "string" && body.repo ? product.repos.find((r) => r.name === body.repo) : null;
    if (typeof body.repo === "string" && body.repo && !repo) {
      return NextResponse.json({ error: `${product.name} has no repo "${body.repo}"` }, { status: 400 });
    }
    const all = product.repos.map((r) => r.name);
    // A held repo's checkout reaches back to what its git of record holds (AFK-9150).
    const record = async (name: string) => {
      const r = product.repos.find((x) => x.name === name);
      if (!r || r.autoPush || !r.remoteUrl) return null;
      const branch = r.releaseBranch ?? r.pushBranch ?? (await mainNameOf(bareRepoPath(product.slug, r.name)));
      return branch ? heldRecordHead(product, r, branch) : null;
    };
    where = { kind: "product", slug: product.slug, repos: repo ? [repo.name] : all, repo: repo?.name ?? null, pinning: all, record };
    label = repo ? repo.name : "workspace";
    note = repo ? null : product.name;
    at = placeOf(product.id, repo?.name ?? null);
  } else {
    where = { kind: "home" };
  }
  if (body.warm === true) {
    warmTerminal(personId, where);
    return NextResponse.json({ warming: true }, { status: 202 });
  }
  const requestId = typeof body.requestId === "string" && body.requestId ? body.requestId : null;
  if (typeof body.into === "string" && body.into) {
    return await placeInto(personId, body.into, at, body, place, requestId);
  }
  const open = {
    label: typeof body.label === "string" && body.label ? body.label : label,
    note: typeof body.note === "string" && body.note ? body.note : note,
    place,
    cursor: typeof body.cursor === "number" ? body.cursor : null,
    requestId,
    placedBy: typeof body.placedBy === "string" && body.placedBy ? body.placedBy : null,
    at,
  };
  if (body.background === true) {
    const id = typeof body.openId === "string" && body.openId ? body.openId : (requestId ?? randomUUID());
    return NextResponse.json({ open: startTerminal(personId, where, open, id) }, { status: 202 });
  }
  try {
    // A wait for room ends with this request (AFK-9955).
    const shell = await openTerminal(personId, where, open, undefined, null, req.signal);
    return NextResponse.json({ shell });
  } catch (e) {
    return NextResponse.json({ error: message(e) }, { status: 409 });
  }
}

/**
 * POST on a hub with `into` (AFK-6420): a command card's text into one of
 * the person's own terminals already open at the card's place, which the pod
 * places only while it is free. 200 `{ shell }` where it went in, now or
 * already from another browser showing the same card; 409 `{ busy }` where
 * the terminal isn't free, and `{ gone }` where it is no longer open or not
 * at the card's place, so the card waits or opens a new terminal. A session's
 * pod is never reached from here: `into` names a shell in the person's own.
 */
async function placeInto(personId: string, into: string, at: string | null, body: Record<string, unknown>, place: string | null, requestId: string | null): Promise<Response> {
  const arrived = Date.now();
  if (place === null || !requestId || at === null) {
    return NextResponse.json({ error: "placing into an open terminal takes the card's text, request id and product" }, { status: 400 });
  }
  try {
    const listed = await ownTerminals(personId, arrived);
    const shell = listed.shells.find((s) => s.id === into);
    if (!shell || shell.exited || shell.at !== at) {
      return NextResponse.json({ gone: true, error: "that terminal is no longer open at the card's place" }, { status: 409 });
    }
    const outcome = await placeTerminal(personId, into, {
      text: place,
      cursor: typeof body.cursor === "number" ? body.cursor : null,
      requestId,
      placedBy: typeof body.placedBy === "string" && body.placedBy ? body.placedBy : null,
      note: typeof body.note === "string" && body.note ? body.note : null,
      again: body.again === true,
    }, arrived);
    if (outcome.placed) return NextResponse.json({ shell: outcome.shell });
    return NextResponse.json(
      outcome.why === "busy"
        ? { busy: true, error: "that terminal isn't at an empty prompt" }
        : { gone: true, error: "that terminal is no longer open" },
      { status: 409 },
    );
  } catch (e) {
    return NextResponse.json({ error: message(e) }, { status: 503 });
  }
}

/**
 * POST on a hub from a session's page: a shell in that session's pod, and
 * nowhere else. The tab is named by the session's todo's ref, or its own.
 * It answers by `deadline`, the store's reads here counted against it, with
 * the shell or a refusal in words (AFK-5442).
 */
async function openInSession(personId: string, sessionId: string, place: string | null, deadline: number): Promise<Response> {
  if (place !== null) {
    return NextResponse.json({ error: "nothing is placed in a session's pod: a command goes to your own terminal" }, { status: 400 });
  }
  const session = await getSession(sessionId);
  if (!session) return NextResponse.json({ error: `no session ${sessionId}` }, { status: 400 });
  const todoRef = session.altitude === "todo" ? (await getTodo(session.attachId))?.ref : null;
  try {
    const shell = await openSessionShell(personId, sessionId, todoRef ?? session.ref ?? session.title, deadline);
    return NextResponse.json({ shell });
  } catch (e) {
    return NextResponse.json({ error: message(e) }, { status: 409 });
  }
}

function byCreation<T extends { createdAt: string }>(shells: T[]): T[] {
  return [...shells].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
