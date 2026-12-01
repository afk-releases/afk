import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { scopeOfDoc, scopeOfTodo } from "@/lib/scope-of";
import { getDoc } from "@/lib/store/bound/docs";
import { getTodo } from "@/lib/store/bound/products";
import { AssetRefused, ingestAsset } from "@/lib/asset-ingest";
import type { AssetOwner } from "@/lib/assets";

export const dynamic = "force-dynamic";

/**
 * Store one file against the todo or document whose markdown will point at
 * it, and hand back the reference to write.
 *
 * One file per request, deliberately: the editor's chips are per file — in
 * flight, stored, failed with a Retry — and per-file state needs per-file
 * requests. A drop of four files is four POSTs and four chips, three of which
 * can land while the fourth is retried.
 *
 * The body is the composer's own `AttachmentUpload` triple plus the owner, so
 * the browser has one shape for a file on its way anywhere.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const file = body?.file;
  if (
    !file ||
    typeof file.name !== "string" ||
    !file.name ||
    typeof file.mediaType !== "string" ||
    typeof file.data !== "string"
  ) {
    return NextResponse.json({ error: "file must be { name, mediaType, data }" }, { status: 400 });
  }
  const owner = await ownerFrom(body?.owner);
  // Attaching to a todo or a document is a Member's of its scope (AFK-1039).
  const refused = owner ? refusal(req, "steer", "todoId" in owner ? await scopeOfTodo(owner.todoId) : "docId" in owner ? await scopeOfDoc(owner.docId) : null) : null;
  if (refused) return refused;
  if (!owner) {
    return NextResponse.json(
      { error: "owner must be { todoId } or { docId }, naming one that exists" },
      { status: 400 },
    );
  }
  try {
    const stored = await ingestAsset(owner, {
      name: file.name,
      mediaType: file.mediaType,
      bytes: Buffer.from(file.data, "base64"),
    });
    return NextResponse.json(stored);
  } catch (e) {
    // A refusal is a sentence for the person who dropped the file, not a
    // failure of the request — 400 with the message the editor draws.
    if (e instanceof AssetRefused) {
      return NextResponse.json({ error: e.message, refused: true }, { status: 400 });
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

/** The owner a request names, having checked it is real. */
async function ownerFrom(value: unknown): Promise<AssetOwner | null> {
  if (!value || typeof value !== "object") return null;
  const { todoId, docId } = value as Record<string, unknown>;
  if (typeof todoId === "string" && todoId && !docId) {
    return await getTodo(todoId) ? { todoId } : null;
  }
  if (typeof docId === "string" && docId && !todoId) {
    return await getDoc(docId) ? { docId } : null;
  }
  return null;
}
