import { NextResponse } from "next/server";
import { deferredQuestionImage } from "@/lib/store/bound/deferred-questions";
import { storedFileHeaders } from "@/lib/stored-file-headers";

type Params = { params: Promise<{ id: string }> };

/** The picture a stored card carries (AFK-588), ingested when it was stored; 404 where it has none. */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const image = await deferredQuestionImage(id);
  if (!image) return NextResponse.json({ error: "no picture on that question" }, { status: 404 });
  return new Response(new Uint8Array(image.bytes), {
    headers: {
      ...storedFileHeaders({ mediaType: image.mediaType, name: image.name }),
      "content-length": String(image.bytes.length),
      "cache-control": "no-store",
    },
  });
}
