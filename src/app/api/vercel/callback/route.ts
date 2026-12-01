import { adminNow, completeVercelConnect, VercelRefused } from "@/lib/connections/vercel-binding";
import { vercelCallbackUrl } from "@/lib/connections/vercel-integration";
import { makeRules, redactText } from "@/lib/redaction";
import { PERSON_HEADER, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/**
 * Where Vercel sends the browser once a team has installed afk's
 * integration (AFK-6275). Its path is one fixed URL that names no client,
 * so the handler does the guarding: the state must be one afk issued to
 * this person, unused and within its hour, and the person must still
 * administer its client (`completeVercelConnect`). It answers with a line
 * to go back to afk by.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const personId = personIdOf(req.headers.get(PERSON_HEADER));
  try {
    const done = await completeVercelConnect({
      state: url.searchParams.get("state"),
      code: url.searchParams.get("code"),
      teamId: url.searchParams.get("teamId"),
      configurationId: url.searchParams.get("configurationId"),
      personId,
      redirectUri: vercelCallbackUrl(req),
      stillAdmin: (clientId) => adminNow(personId, clientId),
    });
    return text(200, `afk connected Vercel team ${done.teamSlug} for ${done.clientName}. Go back to afk, where it shows in Settings › Connections.`);
  } catch (e) {
    if (e instanceof VercelRefused) return text(e.status, e.message);
    return text(502, `afk couldn't finish connecting Vercel: ${(e as Error).message}. Start again from afk.`);
  }
}

const PATTERNS_ONLY = makeRules([]);

/** The line, with every token shape the redaction patterns know taken out, in case Vercel echoed one into an error. */
function text(status: number, body: string): Response {
  return new Response(`${redactText(body, PATTERNS_ONLY).text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
