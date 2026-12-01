import { liveMacJobs } from "@/lib/store/bound/macs";
import { getTodo, listProducts } from "@/lib/store/bound/products";
import { getSession, sessionSpawnAccount, sessionWithRunnerToken, todoHasEventOf } from "@/lib/store/bound/sessions";
import { getAccount } from "@/lib/store/bound/accounts";
import { isScriptedProvider } from "@/lib/domain/clients";
import {
  bareRepoPath,
  closedNamespaces,
  findRepo,
  httpBackend,
  parseGitPath,
  prepareBare,
} from "@/lib/git-remote";
import type { PushGrant } from "@/lib/push-hook";
import { isPushRequest, pushGrant } from "@/lib/push-scope";
import { pushHoldRefusal, QUESTION_EVENTS } from "@/lib/plan-hold";
import { fromAnotherSite, hashToken } from "@/lib/sign-in";
import { callerFor, mayRead, reachRefusal } from "@/lib/reach";
import { macInPool } from "@/lib/mac-service/joining";
import { mirrorForRead } from "@/lib/mirror";
import { log } from "@/lib/log";
import { PROXY_BODY_MAX } from "@/lib/capped-body";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ path: string[] }> };

/**
 * afk's own git remote (AFK-650, ADR 0056): `git http-backend` behind the
 * sign-in gate, which has already let this request in. A person's read with
 * no token reaches only a product they hold a role on (AFK-1039, checked at
 * the gate by the route manifest); one carrying a session's token reaches
 * only what that session reaches (AFK-993); one carrying a Mac's reaches only
 * the repos of the jobs placed on that Mac (AFK-1801); a push needs a
 * session's token and lands only under that session's namespace, in its own
 * product's repos. A Do's push waits for a question on its todo (AFK-9598).
 *
 * An unmanaged product's repo is a read-only mirror (AFK-2651): a read
 * fetches it from the code host first where it is stale, and every push is
 * refused.
 *
 * Even a read acts — `prepareBare` makes and syncs the bare repo — and git's
 * smart HTTP is GET for `info/refs`, so another site's page is refused here
 * whatever the method (AFK-842). git itself sends no browser headers.
 */
async function serve(req: Request, { params }: Params): Promise<Response> {
  const refusal = fromAnotherSite(req.headers);
  if (refusal) return text(403, `afk refused this request: ${refusal}.`);
  // Next keeps no more of a body than PROXY_BODY_MAX (AFK-4077), so a pack
  // declared past it would reach git http-backend cut short.
  if (Number(req.headers.get("content-length")) > PROXY_BODY_MAX) {
    return text(413, `afk's remote takes a request of at most ${PROXY_BODY_MAX / 1024 ** 2} MiB. Push in smaller steps, or amend out what made it this large.`);
  }
  const parsed = parseGitPath((await params).path);
  if (!parsed) return text(404, "Not a repo on afk's remote: the address is /git/<product slug>/<repo>.git.");
  const found = findRepo(await listProducts(), parsed.slug, parsed.repo);
  if (!found) return text(404, `afk has no repo ${parsed.slug}/${parsed.repo}.`);

  const url = new URL(req.url);
  const receive = isPushRequest(parsed.rest, url.searchParams);
  let push: (PushGrant & { closed?: string[] }) | null = null;
  // A read that carries a session's token is held to that session's reach
  // (AFK-993): every session's git config sends it, reads included. One with
  // no token is a person's own, held to their roles at the gate (AFK-1039). afk's own sessions read any
  // repo, and each fetch of another client's is logged where it sees it.
  if (!receive) {
    const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    const sessionId = bearer ? await sessionWithRunnerToken(hashToken(bearer)) : null;
    if (sessionId) {
      const caller = await callerFor(sessionId);
      const place = { productId: found.product.id, clientId: found.product.clientId };
      const fetching = parsed.rest === "git-upload-pack";
      const allowed =
        caller.kind === "session" && caller.platform && !fetching
          ? true
          : await mayRead(caller, place, { kind: "clone", what: `Fetched ${parsed.slug}/${parsed.repo}` });
      if (!allowed) return text(403, `${reachRefusal(`${parsed.slug}/${parsed.repo}`)}`);
    }
    // A Mac fetches a build's or a test's commit as its run starts, while the
    // job is running on it, so that is all its token reads
    // (AFK-1801). A bearer that is neither a session's nor a Mac's reads
    // nothing: no other token reaches here past the gate.
    if (bearer && !sessionId) {
      const macId = await macInPool(bearer);
      if (!macId) return text(403, "afk's remote takes no token but a live session's or a Mac's in afk's pool.");
      if (!(await macHasJobIn(macId, parsed.slug, parsed.repo))) {
        log.warn("git", `refused Mac ${macId} a read of ${parsed.slug}/${parsed.repo}: no job running on it names that repo`);
        return text(403, `A Mac reads only the repos of the jobs running on it, and none on this Mac names ${parsed.slug}/${parsed.repo}.`);
      }
    }
  }
  // Who may push, and under which namespace, is push-scope.ts's (AFK-2257);
  // whether a Do may push yet, plan-hold.ts's (AFK-9598).
  if (receive) {
    const granted = await heldPushGrant(req.headers.get("authorization"), {
      productId: found.product.id,
      name: `${parsed.slug}/${parsed.repo}`,
      managed: found.product.managed !== false,
    });
    if ("refusal" in granted) return text(403, granted.refusal);
    push = granted.grant;
  }

  const bare = bareRepoPath(parsed.slug, parsed.repo);
  // An unmanaged product's repo is a mirror of its code host (AFK-2651),
  // fetched first where it is stale, and never a checkout's.
  if (found.product.managed === false) {
    const missing = await mirrorForRead(found.product, found.repo.name);
    if (missing) return text(503, missing);
  } else await prepareBare(bare, found.repo.localPath);
  // The push itself, whose hook warns of overlap: a closed todo's branches
  // are not in flight (AFK-935).
  if (push && parsed.rest === "git-receive-pack") push.closed = await closedNamespaces(bare, getTodo);
  return httpBackend(req, `/${parsed.slug}/${parsed.repo}.git/${parsed.rest}`, push);
}

/**
 * push-scope.ts's grant, then the plan step's hold (plan-hold.ts): a Do's
 * first push waits for a question on its todo, as its first edit does
 * (AFK-9598), unless the Do runs on a scripted account (AFK-11281). The grant has found a live session's token by then.
 */
async function heldPushGrant(
  authorization: string | null,
  repo: { productId: string; name: string; managed: boolean },
): Promise<{ grant: PushGrant } | { refusal: string }> {
  const granted = await pushGrant(authorization, repo, { sessionWithRunnerToken, getSession, getTodo });
  if ("refusal" in granted) return granted;
  const bearer = /^Bearer (.+)$/.exec(authorization ?? "")?.[1];
  const sessionId = bearer ? await sessionWithRunnerToken(hashToken(bearer)) : null;
  const session = sessionId ? await getSession(sessionId) : null;
  const held = session && (await pushHoldRefusal(session, (todoId) => todoHasEventOf(todoId, QUESTION_EVENTS), () => onScriptedAccount(session.id)));
  return held ? { refusal: held } : granted;
}

/** Whether the session's last spawn ran on a scripted account, whose Do the push hold passes (AFK-11281). */
async function onScriptedAccount(sessionId: string): Promise<boolean> {
  const accountId = await sessionSpawnAccount(sessionId);
  const account = accountId ? await getAccount(accountId) : null;
  return !!account && isScriptedProvider(account.provider);
}

/**
 * Whether a job running on this Mac names this repo (AFK-1801). A job has no
 * Mac until placement moves it to running, and a lease names no repo.
 */
async function macHasJobIn(macId: string, slug: string, repo: string): Promise<boolean> {
  return (await liveMacJobs()).some((j) => {
    const named = j.spec.repo as { slug?: string; name?: string } | undefined;
    return j.macId === macId && j.state === "running" && named?.slug === slug && named.name === repo;
  });
}

function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

export const GET = serve;
export const POST = serve;
