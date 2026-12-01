import { NextResponse } from "next/server";
import { getDoc } from "@/lib/store/bound/docs";
import { getDocVersion } from "@/lib/store/bound/doc-versions";
import { readRoute } from "@/lib/read-memo";
import { historyRows, redactedText, rowFor, seesVersion } from "@/lib/doc-history-view";
import { diffParts } from "@/lib/doc-diff";
import type { DocVersionView } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

const diffOf = ({ parts, cut }: { parts: DocVersionView["parts"]; cut: boolean }) => ({ parts, ...(cut ? { cut: true as const } : {}) });

/**
 * One version of a document on its History tab (AFK-1974): `version`'s
 * diff against `from`, the version before where none is named, or with
 * `read` its text whole, for Read this version. Both texts go through the
 * redaction rules before the diff is taken, as `doc_history` takes it. A
 * reader who can't see where either version was written is sent neither.
 */
export const GET = readRoute(async (req: Request) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const n = Number(url.searchParams.get("version"));
  if (!id || !Number.isInteger(n) || n < 1) return NextResponse.json({ error: "id and version required" }, { status: 400 });
  const rawFrom = url.searchParams.get("from");
  const from = rawFrom === null ? n - 1 : Number(rawFrom);
  if (!Number.isInteger(from) || from >= n) return NextResponse.json({ error: "from is a version before version" }, { status: 400 });
  if (!(await getDoc(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const read = url.searchParams.has("read");
  const [b, a] = await Promise.all([getDocVersion(id, n), !read && from >= 1 ? getDocVersion(id, from) : null]);
  if (!b || (!read && from >= 1 && !a)) return NextResponse.json({ error: "no such version" }, { status: 404 });
  const [rowB, rowA] = await historyRows(a ? [b, a] : [b]);
  const textB = await redactedText(b.content);
  const body: DocVersionView = read
    ? { version: rowB, from: null, content: textB }
    : {
        version: rowB,
        from: rowA ?? null,
        ...diffOf(diffParts(a ? await redactedText(a.content) : "", textB)),
        ...(a && a.title !== b.title ? { titleWas: a.title } : {}),
        ...(a && a.folder !== b.folder ? { folderWas: a.folder } : {}),
      };
  return NextResponse.json(body);
}, {
  sight: (body: DocVersionView, sight) => {
    if (!seesVersion(body.version, sight) || (body.from && !seesVersion(body.from, sight))) return { hidden: true } as DocVersionView;
    return { ...body, version: rowFor(body.version, sight), from: body.from && rowFor(body.from, sight) };
  },
});
