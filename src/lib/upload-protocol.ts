/**
 * What a runner in a pod sends with a tool call that names its files
 * (AFK-962). A hub can't read a pod's paths, so the runner reads the file or
 * folder a tool names and carries its bytes in the call's own `_meta`, over
 * the link it already has (`/api/runner/<id>/mcp/<name>`, which the cell
 * agent's forwarder passes). The hub writes them where the session alone may
 * name them and points the call's arguments there (`uploads.ts`).
 *
 * Shared by the runner and the server, so only erasable TypeScript, and
 * imports carry their `.ts`.
 */

/** The key in a `tools/call`'s `params._meta` that carries the files. */
export const UPLOADS_META = "afk/uploads";

/** The most one call may carry, decoded: a design is at most 16 MB, and a file `add_asset` or `print_on` names may run larger. */
export const UPLOAD_MAX_BYTES = 64 * 1024 * 1024;

/** One file, by its path under what the tool named ("" for a file named itself), base64. */
export interface UploadedFile {
  rel: string;
  data: string;
}

/** A design's stills, PDF and height lint, drawn in the pod (AFK-846, AFK-973), base64. */
export interface UploadedRender {
  stills: { board: string; data: string }[];
  pdf: string | null;
  heights: string[];
  missing: string[];
  noPdf: string | null;
}

/** One path a tool named, and what was under it. */
export interface UploadEntry {
  /** The path as the session named it, on its own machine. */
  at: string;
  kind: "file" | "dir";
  files: UploadedFile[];
  rendered?: UploadedRender;
}

/** One path a tool reads off its caller's machine. */
export interface NamedPath {
  at: string;
  kind: "file" | "dir";
}

/**
 * The paths a call reads from its caller's machine, by tool, on the harness
 * server. Every other tool reads none.
 */
export function namedPaths(tool: string, args: Record<string, unknown>): NamedPath[] {
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  switch (tool) {
    case "add_asset":
    case "print_on":
      return str(args.path) ? [{ at: args.path, kind: "file" }] : [];
    case "ask_questions":
      return Array.isArray(args.questions)
        ? args.questions.flatMap((q) => (q && typeof q === "object" && str((q as { image?: unknown }).image) ? [{ at: (q as { image: string }).image, kind: "file" as const }] : []))
        : [];
    case "publish_design":
      return str(args.dir) ? [{ at: args.dir, kind: "dir" }] : [];
    // Values for a Secret of the session's own copy (AFK-7610), each a file only the pod holds.
    case "put_in_copy":
      return Array.isArray(args.values)
        ? args.values.flatMap((v) => (v && typeof v === "object" && str((v as { file?: unknown }).file) ? [{ at: (v as { file: string }).file, kind: "file" as const }] : []))
        : [];
    default:
      return [];
  }
}
