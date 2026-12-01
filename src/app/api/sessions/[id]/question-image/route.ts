import { NextResponse } from "next/server";
import { AssetRefused, readQuestionImage } from "@/lib/asset-ingest";
import { storedFileHeaders } from "@/lib/stored-file-headers";
import { liveSessions } from "@/lib/live-sessions";

type Params = { params: Promise<{ id: string }> };

/**
 * The picture a question on a session's card carries (AFK-535), behind the
 * link beneath it. `image` is a path on the machine, which a browser cannot
 * follow, and a card lasts only as long as its queue entry, so nothing is
 * stored for it: the file is read and downscaled on each request.
 *
 * Only a path a question on that session's live queue names is served, and
 * only one that decodes as an image — this route is never a way to read any
 * other file off the disk. A question that has left the queue answers 404.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const question = new URL(req.url).searchParams.get("q");
  const grill = liveSessions.get(id)?.grillState;
  const asked = grill ? [grill.current, ...grill.upcoming].find((q) => q.question === question) : undefined;
  if (!asked?.image) return NextResponse.json({ error: "no such question on offer" }, { status: 404 });
  try {
    const image = await readQuestionImage(asked.image, id);
    return new Response(new Uint8Array(image.bytes), {
      headers: {
        ...storedFileHeaders({ mediaType: image.mediaType, name: image.name }),
        "content-length": String(image.bytes.length),
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    if (e instanceof AssetRefused) return NextResponse.json({ error: e.message }, { status: 404 });
    throw e;
  }
}
