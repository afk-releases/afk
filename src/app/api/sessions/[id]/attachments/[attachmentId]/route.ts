import { NextResponse } from "next/server";
import { getSessionAttachment } from "@/lib/store/bound/sessions";
import { storedFileHeaders } from "@/lib/stored-file-headers";

type Params = { params: Promise<{ id: string; attachmentId: string }> };

/**
 * The bytes of one file attached to one message.
 *
 * This is why the `user_input` event carries refs instead of base64: a
 * transcript with a morning's screenshots in it replays as text, and the
 * images arrive here, one request each, cached forever. Forever is honest —
 * an attachment is written once and never edited, and its id is a uuid, so
 * there is no version of it for a cache to be wrong about.
 *
 * Inline rather than a download, because the common case is an image the
 * panel renders; a document chip that wants a file instead asks for
 * `?download=1`. Only a passive type is ever inline, and nothing runs on
 * the board's origin (`storedFileHeaders`, AFK-843).
 */
export async function GET(req: Request, { params }: Params) {
  const { id, attachmentId } = await params;
  const file = await getSessionAttachment(id, attachmentId);
  if (!file) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const download = new URL(req.url).searchParams.has("download");
  return new Response(new Uint8Array(file.bytes), {
    headers: {
      ...storedFileHeaders({ mediaType: file.mediaType, name: file.name, download }),
      "content-length": String(file.size),
      "cache-control": "private, max-age=31536000, immutable",
    },
  });
}
