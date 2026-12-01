import { takeManifestState } from "@/lib/git-of-record";
import { convertReaderManifest, readReaderAppReady, writeReaderApp } from "@/lib/connections/github-reader";

export const dynamic = "force-dynamic";

/**
 * Where GitHub sends the user's browser once they have created afk's reader
 * App from its manifest (AFK-2650): the one-time code becomes the App, its
 * key and its client secret, kept as one of afk's own secrets, and the
 * browser goes back to Settings. Neither is ever shown.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const back = () => new Response(null, { status: 303, headers: { location: "/settings#apps-and-integrations" } });
  if (await readReaderAppReady()) return back();
  if (!takeManifestState(url.searchParams.get("state"))) {
    return text(400, "This link didn't come from afk's own Create button, or it has been used. Start again from Settings.");
  }
  const code = url.searchParams.get("code");
  if (!code) return text(400, "GitHub sent no code back.");
  try {
    await writeReaderApp(await convertReaderManifest(code));
  } catch (e) {
    return text(502, (e as Error).message);
  }
  return back();
}

function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
