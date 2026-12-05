import type { IncomingHttpHeaders } from "node:http";
import { gateLookups } from "./gate-lookups";
import { ENVIRONMENT_TOKEN_PREFIX } from "./gateway/environment-driver";
import { onHub } from "./hub";
import { ID_TOKEN_HEADER } from "./id-token";
import { admitted } from "./leader-gate";
import { movedAway } from "./moved-mark";
import { PRESSED_BY_HEADER } from "./proof-session";
import { SIGHT_HEADER } from "./sight-header";
import { crossSiteRefusal, DOOR_HEADER, NO_ROLE_HEADER, PERSON_HEADER, whoIs } from "./sign-in";
import { waitForWarmUp } from "./warm-up";
import { warmUpVerdict } from "./warm-up-key";

/**
 * Which runner outbox posts the board's server answers before Next
 * (AFK-13190, on the Security lead's terms): Next's own handling of a
 * request was about 85% of an outbox post's thread (AFK-11118), and the
 * posts are the most of any route the runners send.
 *
 * It takes only what `proxy.ts`'s gate would pass as a runner on its own
 * runner's route, by the gate's own calls, and refuses nothing: a POST
 * whose raw path is exactly `/api/runner/<id>/events`, `<id>` one segment
 * of a session id's characters; not on a store moved away; with no warm-up
 * key; once this server leads and has taken over, and behind a warm-up
 * running, as the proxy waits; with no environment's driver token; not
 * on the door's people route; whom `whoIs`, asked with the proxy's own
 * lookups (`gate-lookups.ts`), takes for the runner of that same session;
 * and no cross-site refusal. Anything else, a research pod's post among
 * it, goes on to Next and the proxy as before, which answers it as ever.
 *
 * Guardrail code, held with `proxy.ts`.
 */

/** The one path it takes: the session id's characters alone, so no `%`, dot or second slash. */
const EVENTS_PATH = /^\/api\/runner\/([A-Za-z0-9_-]{1,128})\/events$/;

/** Headers only the proxy says, which never reach the route from the request (as the proxy's gate deletes them). */
export const PROXY_SAYS = [PERSON_HEADER, SIGHT_HEADER, PRESSED_BY_HEADER, NO_ROLE_HEADER, ID_TOKEN_HEADER] as const;

type HeaderLike = { get(name: string): string | null };

/** A request's headers as the gate reads them: one value, a repeated header's joined as undici's `Headers` joins it. */
export function headerLike(headers: IncomingHttpHeaders): HeaderLike {
  return {
    get(name) {
      const value = headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(", ") : value;
    },
  };
}

/** The session whose runner's post this is, where it may be answered before Next; null sends it on to Next. */
export async function beforeNext(method: string | undefined, url: string | undefined, headers: IncomingHttpHeaders): Promise<string | null> {
  const id = method === "POST" && url ? EVENTS_PATH.exec(url)?.[1] : undefined;
  if (!id) return null;
  const read = headerLike(headers);
  if (!(await serving("POST", url!, read))) return null;
  return (await theRunner("POST", url!, read, id)) ? id : null;
}

/** Whether this server serves the request now, as the proxy's checks before whoIs say: else the proxy answers it. */
async function serving(method: string, path: string, read: HeaderLike): Promise<boolean> {
  if (movedAway()) return false;
  if (warmUpVerdict({ method, path, headers: read }).kind !== "none") return false;
  if (await admitted()) return false;
  const warming = waitForWarmUp();
  if (warming) await warming;
  return true;
}

/** An environment's driver token, or the door's people route, where a hub that signs people in itself reads its cookie first (`ownToken`). */
function driverOrPerson(read: HeaderLike): boolean {
  if ((read.get("authorization") ?? "").startsWith(`Bearer ${ENVIRONMENT_TOKEN_PREFIX}`)) return true;
  return read.get(DOOR_HEADER)?.trim() === "people";
}

/** Whether the request is the runner of session `id` alone, as whoIs, with the proxy's lookups, and the cross-site check say. */
async function theRunner(method: string, path: string, read: HeaderLike, id: string): Promise<boolean> {
  if (driverOrPerson(read)) return false;
  const verdict = await whoIs(read, null, gateLookups(onHub(), { method, path, linkCode: null }));
  if (!verdict.ok) return false;
  if (verdict.who.kind !== "runner" || verdict.who.sessionId !== id) return false;
  return !crossSiteRefusal(method, read);
}
