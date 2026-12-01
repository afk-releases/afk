import { takeManifestState } from "@/lib/git-of-record";
import { convertFixtureWriterManifest, readFixtureWriterReady, writeFixtureWriter } from "@/lib/connections/github-fixture-writer";

export const dynamic = "force-dynamic";

/**
 * Where GitHub sends the person's browser once they have created afk's
 * fixture writer App from its manifest (AFK-9602): the one-time code
 * becomes the App and its key, kept as one of afk's own secrets, and the
 * browser goes back to Settings. The key is never shown.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const back = () => new Response(null, { status: 303, headers: { location: "/settings#apps-and-integrations" } });
  if (await readFixtureWriterReady()) return back();
  if (!takeManifestState(url.searchParams.get("state"))) {
    return text(400, "This link didn't come from afk's own Create button, or it has been used. Start again from Settings.");
  }
  const code = url.searchParams.get("code");
  if (!code) return text(400, "GitHub sent no code back.");
  try {
    await writeFixtureWriter(await convertFixtureWriterManifest(code));
  } catch (e) {
    return text(502, (e as Error).message);
  }
  return back();
}

function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
