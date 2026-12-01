import { NextResponse } from "next/server";
import { getDesignPdf, getDesignVersion } from "@/lib/store/bound/designs";
import { pdfFileName } from "@/lib/designs";
import { storedFileHeaders } from "@/lib/stored-file-headers";

type Params = { params: Promise<{ id: string; version: string }> };

/**
 * A version's PDF (AFK-973): every board a page at its own size, printed on
 * publish beside the stills. Stored bytes on the board's origin, so they go
 * out under `storedFileHeaders` like every other (AFK-843), as a download
 * named after the design's title and version. Nothing is printed here: a
 * print runs the boards' agent-written pages, which only happens where the
 * session runs.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id, version } = await params;
  const v = Number(version);
  if (!Number.isInteger(v) || v < 1) return NextResponse.json({ error: "not found" }, { status: 404 });
  const [found, pdf] = await Promise.all([getDesignVersion(id, v), getDesignPdf(id, v)]);
  if (!found || !pdf) return NextResponse.json({ error: "not found" }, { status: 404 });
  return new Response(new Uint8Array(pdf), {
    headers: {
      ...storedFileHeaders({ mediaType: "application/pdf", name: pdfFileName(found.manifest.title, v), download: true }),
      "content-length": String(pdf.length),
      "cache-control": "private, no-cache",
    },
  });
}
