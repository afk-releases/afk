import { BindingRefused, completeBinding, keptOnGitHub } from "@/lib/connections/github-binding";
import { PERSON_HEADER, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/**
 * Where GitHub sends the browser after a person installs afk's reader App,
 * or authorises afk where it is installed already (AFK-2650). The state
 * must be one afk issued to this person; the installation id GitHub sends
 * is never trusted alone, since anyone can call this URL with any id. What
 * the person reaches is read with their token, which goes at once
 * (`completeBinding`). It answers with a line to go back to afk by, and
 * where GitHub's own pages sent the person with no state, with what afk
 * does next (`keptOnGitHub`, AFK-11546).
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const kept = url.searchParams.get("state") ? null : keptOnGitHub("reader", url.searchParams.get("setup_action"));
  if (kept) return text(200, kept);
  try {
    const done = await completeBinding({
      state: url.searchParams.get("state"),
      code: url.searchParams.get("code"),
      installationId: url.searchParams.get("installation_id"),
      personId: personIdOf(req.headers.get(PERSON_HEADER)),
    });
    return text(200, `afk checked what you reach of its reader App on ${done.owner}. Go back to afk, where Check finishes on the connection.`);
  } catch (e) {
    if (e instanceof BindingRefused) return text(e.status, e.message);
    return text(502, (e as Error).message);
  }
}

function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
