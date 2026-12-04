import { convertManifest, readAppReady, rereadInstallations, takeManifestState, writeApp, type GitHubAppSecret } from "@/lib/git-of-record";

export const dynamic = "force-dynamic";

/**
 * Where GitHub sends the user's browser once they have created afk's App
 * from its manifest (AFK-649): the one-time code becomes the App and its
 * private key, kept as one of afk's own secrets, and the browser goes back to
 * Settings to install it. The key is never shown.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  // A relative Location, so a browser that came through Tailscale goes back there.
  const back = (hash: string) => new Response(null, { status: 303, headers: { location: `/settings${hash}` } });
  if (await readAppReady()) return back("#apps-and-integrations");
  if (!takeManifestState(url.searchParams.get("state"))) {
    return text(400, "This link didn't come from afk's own Create button, or it has been used. Start again from Settings.");
  }
  const code = url.searchParams.get("code");
  if (!code) return text(400, "GitHub sent no code back.");
  let app: GitHubAppSecret;
  try {
    app = await convertManifest(code);
    await writeApp(app);
  } catch (e) {
    return text(502, (e as Error).message);
  }
  // A new App has no installation yet, and none of an older App's: the card answers from an empty reading while a fresh one lands (AFK-12686).
  rereadInstallations({ app, none: true });
  return back("#apps-and-integrations");
}

function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
