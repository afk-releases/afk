import { z } from "zod";
import { getClient } from "../store/bound/clients";
import { deleteDesign, getDesign, getDesignFile, getDesignVersion, listDesignStills, listDesignVersions, moveDesign, publishDesign, putDesignStills, getDesignStill, getDesignPdf, hasDesignPdf, putDesignPdf } from "../store/bound/designs";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { resizeToBudget } from "../asset-ingest";
import { renderStills, type StillsResult } from "../design-stills";
import {
  cleanPath,
  DESIGN_LIMITS,
  designTypeOf,
  hashOf,
  lintDesign,
  MANIFEST_FILE,
  parseManifest,
  type DesignMeta,
  type DesignOwner,
  type DesignVersion,
} from "../designs";
import { readDesignFolder } from "../design-folder";
import { parseDesignLink, stillPath } from "../design-ref";
import { callerFor, placeOf, placeOfRow, requireEdit, requireRead } from "../reach";
import type { UploadedRender } from "../upload-protocol";
import { assertHostPath, renderedFor } from "../uploads";
import { defTool, type HarnessTool, type ToolContent } from "../harness-tool";
import { EPIC_RETIRED, epicRefused } from "./epic-retired";

/**
 * A session's hands on afk's designs (AFK-845): publish a folder it drew,
 * read one back, move one to where the work went, and delete a draft.
 *
 * They ride with doc CRUD (`docsSurface`), since a design is owned as a
 * document is and moves as one does. No tool shares a design: sending one
 * outside afk is a person's act, on the design page.
 */

/**
 * Where a design's own page is, for a session to hand on: the board's path,
 * never afk's own origin (AFK-926). The server knows itself by its loopback
 * address, which opens nowhere but this Mac; a path resolves on whichever
 * host the board is reached from.
 */
export function designHref(id: string, version?: number): string {
  return `/designs/${encodeURIComponent(id)}${version ? `?v=${version}` : ""}`;
}

/** Where one board's still is served, as a path for the same reason. */
export function stillHref(id: string, version: number, board: string): string {
  return stillPath(id, version, board);
}

/** How many stills one read_design hands a session at once: a picture each costs its context. */
const READ_STILLS = 8;

/** Where a version's PDF downloads from on the board, as a path (AFK-973). */
export function pdfHref(id: string, version: number): string {
  return `/api/designs/${encodeURIComponent(id)}/pdf/${version}`;
}

/**
 * Render a version's stills and keep them (AFK-846), and with `pdf` its PDF
 * too (AFK-973), in the same browser. What the version has already is not
 * drawn again. Returns which boards have a still now, whether it has its PDF,
 * and what the render had to say.
 */
export async function ensureStills(
  v: DesignVersion,
  sessionId: string | null,
  opts: { pdf?: boolean; drawn?: StillsResult | null } = {},
): Promise<{ boards: string[]; heights: string[]; missing: string[]; pdf: boolean; noPdf: string | null }> {
  const have = new Set(await listDesignStills(v.designId, v.version));
  const all = () => v.manifest.boards.map((b) => b.file).filter((f) => have.has(f));
  const needStills = !v.manifest.boards.every((b) => have.has(b.file));
  const hadPdf = await hasDesignPdf(v.designId, v.version);
  const needPdf = !!opts.pdf && !hadPdf;
  if (!needStills && !needPdf) return { boards: all(), heights: [], missing: [], pdf: hadPdf, noPdf: null };
  // Drawn already where the session runs, in its cell (AFK-962); else here.
  const out = opts.drawn ?? (await renderStills(v, sessionId, {}, { stills: needStills, pdf: needPdf }));
  if (out.stills.length > 0) await putDesignStills(v.designId, v.version, out.stills);
  for (const s of out.stills) have.add(s.board);
  if (out.pdf) await putDesignPdf(v.designId, v.version, out.pdf);
  return { boards: all(), heights: out.heights, missing: out.missing, pdf: hadPdf || !!out.pdf, noPdf: out.noPdf };
}

/**
 * What a cell drew for a version it published (AFK-962), held to what it
 * claims to be: a still only for a board the manifest names, and only a PNG;
 * a PDF only where it is one. Anything else is dropped as not drawn.
 */
function keptFromCell(drawn: UploadedRender, boards: string[]): StillsResult {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const stills = drawn.stills
    .map((s) => ({ board: s.board, mediaType: "image/png" as const, bytes: Buffer.from(s.data, "base64") }))
    .filter((s) => boards.includes(s.board) && s.bytes.subarray(0, 8).equals(PNG));
  const pdf = drawn.pdf ? Buffer.from(drawn.pdf, "base64") : null;
  const isPdf = !!pdf && pdf.subarray(0, 5).toString("latin1") === "%PDF-";
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    stills,
    heights: strings(drawn.heights),
    missing: strings(drawn.missing),
    via: "session",
    pdf: isPdf ? pdf : null,
    noPdf: isPdf ? null : typeof drawn.noPdf === "string" ? drawn.noPdf : "the cell sent no PDF",
  };
}

/** One still as a picture a session can look at, inside what the model is handed. */
async function stillImage(id: string, version: number, board: string): Promise<ToolContent | null> {
  const still = await getDesignStill(id, version, board);
  if (!still) return null;
  const fit = await resizeToBudget(still.bytes, still.mediaType, `${board}.png`);
  return { type: "image", data: fit.bytes.toString("base64"), mimeType: fit.mediaType };
}

const OWNER_FIELDS = {
  todo_id: z.string().min(1).optional().describe("Keep it on this todo, by ref (AFK-71) or id"),
  epic_id: epicRefused,
  product_id: z.string().min(1).optional().describe("Keep it in this product's tree"),
  client_id: z.string().min(1).optional().describe("Keep it in this client's own tree"),
  session_id: z
    .string()
    .min(1)
    .optional()
    .describe("Keep it on this session, by uuid — a draft; an exploration makes one its plan with make_plan"),
};

type OwnerArgs = { todo_id?: string; epic_id?: string; product_id?: string; client_id?: string; session_id?: string };

async function ownerFrom(args: OwnerArgs): Promise<DesignOwner | undefined> {
  if (args.epic_id !== undefined) throw new Error(EPIC_RETIRED);
  const named = Object.entries(args).filter(([, v]) => v !== undefined);
  if (named.length > 1) throw new Error("name at most one owner: todo_id, product_id, client_id or session_id");
  if (args.todo_id !== undefined) {
    const todo = await getTodo(args.todo_id);
    if (!todo) throw new Error(`no todo ${args.todo_id}`);
    return { todoId: todo.id };
  }
  if (args.product_id !== undefined) {
    if (!(await getProduct(args.product_id))) throw new Error(`no product ${args.product_id} — list_products has the ids`);
    return { productId: args.product_id };
  }
  if (args.client_id !== undefined) {
    if (!(await getClient(args.client_id))) throw new Error(`no client ${args.client_id}`);
    return { clientId: args.client_id };
  }
  if (args.session_id !== undefined) {
    if (!(await getSession(args.session_id))) throw new Error(`no session ${args.session_id}`);
    return { sessionId: args.session_id };
  }
  return undefined;
}

/** The owner as a design carries it, nulls dropped. */
function ownerOf(d: DesignMeta): Record<string, string | boolean> {
  if (d.todoId) return { todoId: d.todoId };
  if (d.productId) return { productId: d.productId };
  if (d.clientId) return { clientId: d.clientId };
  return d.plan ? { sessionId: d.sessionId!, plan: true } : { sessionId: d.sessionId!, draft: true };
}

async function requireDesign(id: string): Promise<DesignMeta> {
  const design = await getDesign(parseDesignLink(id.startsWith("design:") ? id : `design:${id}`)?.id ?? id);
  if (!design) throw new Error(`no design ${id}`);
  return design;
}

const PUBLISH_DESC =
  "Publish a design to afk: a folder on this machine that contains design.json (title; boards in reading order, each {file, title, frame: desk|phone|page, w, h} with h its real height; notes, each {board?, text}), one self-contained HTML file per board, a shared design.css and any images or fonts they use. The server reads the folder (never paste files into a tool call). " +
  "Every publish is a new version; pass design to publish the next version of one you already have, with note saying what changed. A new design lands on this session's default owner unless you name one. " +
  "Limits: 2 MB per file, 16 MB per version, 64 boards; HTML, CSS, JavaScript, SVG, PNG, JPEG, WebP, WOFF2 only. A board runs in a sandbox with no network but Google Fonts; afk's own Geist and Geist Mono are at /fonts/geist.css. " +
  "It also takes a Claude Design canvas folder as the Artifact tool's read saves it (project/canvas.json and each project/<name>.dc.html), and converts it: each artboard a standalone board, {{holes}} filled from data-props defaults, stickies as notes. Save each uploaded /_blob/<id> it uses beside project/ as _blob/<id>.<ext> (the Artifact tool's read with that asset id); imported lists any hole, blob or runtime-only construct the import could not bring over. " +
  "Every board is rendered to a 2× PNG still on publish, alone in a sandboxed frame at the manifest size, in this session's own browser where the session has made a browser call, else a headless one afk launches; and the version is printed in the same browser as one PDF, each board a page at exactly the manifest size (CSS px at 96 dpi) with the text kept as text, titled with the design's title and bookmarked with the boards' titles. " +
  "Returns the design, the version, the path of the design page on the board (url), the design: link (link) and the same pinned to this version (pinned), the still paths, the PDF path (pdf, or noPdf saying why there is none), and the lint. Hand a person the design: link, never a URL: write it as [the title](design:<id>), which opens the design page on whatever device they read it from. On a line of its own markdown draws it as a card with a board's still; inside a sentence it is a link that shows the still on hover, so put it on its own line where the reader should see the picture and inside a sentence where it is only a reference. In a question the picture goes in the design field, not the text. design:<id>@<n> pins a version, as a slide or question card does, and a #<board file> suffix picks the board the card shows. The lint lists what the sandbox will refuse and any board that renders at another height than the h in the manifest, reported and never refused. read_design shows you the stills.";

/** `publish_design`, `read_design`, `move_design` and `delete_design`. */
export function designTools(defaultOwner: DesignOwner | null, writer: string | null): HarnessTool[] {
  const publish = defTool(
    "publish_design",
    PUBLISH_DESC,
    {
      dir: z.string().min(1).describe("Absolute path to the design's folder on this machine, or to a Claude Design canvas folder to import"),
      design: z.string().min(1).optional().describe("Publish a new version of this design, by id; omit for a new design"),
      note: z.string().min(1).max(500).describe("One line on what this version is, or what changed since the last"),
      ...OWNER_FIELDS,
    },
    async ({ dir, design, note, ...owners }) => {
      const named = await ownerFrom(owners);
      if (design && named) throw new Error("a new version stays with the design — use move_design to move it");
      const existing = design ? await requireDesign(design) : null;
      const owner = existing ? undefined : (named ?? defaultOwner ?? undefined);
      // A new version, or a design named into someone's tree, is a write there (AFK-993).
      const into = existing ? await placeOfRow(existing) : named ? await placeOf(named) : null;
      if (existing || named) {
        await requireEdit(await callerFor(writer), into, { what: `Published design "${existing?.title ?? "a design"}"` });
      }
      if (!existing && !owner) throw new Error("name an owner: todo_id, product_id, client_id or session_id");
      assertHostPath(writer, dir);
      const { manifest, files, total, imported } = await readDesignFolder(dir);
      const drawn = await renderedFor(dir);
      const lint = lintDesign(manifest, files);
      const { design: stored, version } = await publishDesign({
        designId: existing?.id,
        owner,
        manifest,
        files: [...files].map(([p, bytes]) => ({ path: p, hash: hashOf(bytes), mediaType: designTypeOf(p)!, bytes })),
        note,
        sessionId: writer,
      });
      const rendered = await ensureStills((await getDesignVersion(stored.id, version))!, writer, {
        pdf: true,
        drawn: drawn && keptFromCell(drawn, manifest.boards.map((b) => b.file)),
      });
      return JSON.stringify({
        design: stored.id,
        version,
        title: stored.title,
        url: designHref(stored.id, version),
        link: `design:${stored.id}`,
        pinned: `design:${stored.id}@${version}`,
        owner: ownerOf(stored),
        boards: manifest.boards.length,
        files: files.size,
        bytes: total,
        lint: [...lint, ...rendered.heights],
        stills: rendered.boards.map((b) => stillHref(stored.id, version, b)),
        ...(rendered.missing.length ? { noStills: rendered.missing } : {}),
        ...(rendered.pdf ? { pdf: pdfHref(stored.id, version) } : { noPdf: rendered.noPdf ?? "it was not printed" }),
        ...(imported ? { imported: { from: "Claude Design canvas", ...imported } } : {}),
      });
    },
  );

  const read = defTool(
    "read_design",
    "Read a design stored in afk: the title, owner, versions, manifest and notes, and the board stills as pictures you can look at (the first 8; name a board for another). With board, the HTML and still of that board. With pdf, the version's PDF as a document instead of the stills (each board a page at its own size, the text selectable, board titles as bookmarks). The latest version unless you name one. A design: link is what this takes (design:<id>@<n> pins version n, #<board file> names a board). A version published before stills or a PDF existed gets them now.",
    {
      design: z.string().min(1).describe("The design's id, or a design: link"),
      version: z.number().int().min(1).optional(),
      board: z.string().min(1).optional().describe("A board's file, as the manifest lists it, to read the HTML"),
      pdf: z.boolean().optional().describe("Hand back the version's PDF as a document, printing it first where none exists"),
    },
    async ({ design, version, board, pdf }) => {
      const link = parseDesignLink(design.startsWith("design:") ? design : `design:${design}`);
      const meta = await requireDesign(link?.id ?? design);
      await requireRead(await callerFor(writer), await placeOfRow(meta), { what: `Read design "${meta.title}"` }, meta.id);
      const pinned = version ?? link?.version;
      const v = await getDesignVersion(meta.id, pinned);
      if (!v) throw new Error(`design ${meta.id} has no version ${pinned} — it is at ${meta.latest}`);
      const named = board ?? link?.board;
      const rendered = await ensureStills(v, writer, { pdf: !!pdf });
      if (pdf && !board) {
        const bytes = rendered.pdf ? await getDesignPdf(meta.id, v.version) : null;
        const about = {
          id: meta.id,
          title: meta.title,
          version: v.version,
          latest: meta.latest,
          boards: v.manifest.boards.map((b) => ({ file: b.file, title: b.title, w: b.w, h: b.h })),
          ...(bytes ? { pdf: pdfHref(meta.id, v.version) } : { noPdf: rendered.noPdf ?? "it could not be printed" }),
        };
        const text: ToolContent = { type: "text", text: JSON.stringify(about, null, 2) };
        if (!bytes) return [text];
        return [
          text,
          { type: "resource", resource: { uri: pdfHref(meta.id, v.version), mimeType: "application/pdf", blob: bytes.toString("base64") } },
        ];
      }
      if (board) {
        const file = cleanPath(board);
        if (!file || !v.manifest.boards.some((b) => b.file === file)) {
          throw new Error(`version ${v.version} has no board ${board} — the boards are: ${v.manifest.boards.map((b) => b.file).join(", ")}`);
        }
        const found = await getDesignFile(meta.id, v.version, file);
        const html = found ? found.bytes.toString("utf8") : `the board ${file} has no file in version ${v.version}`;
        const image = await stillImage(meta.id, v.version, file);
        return image ? [{ type: "text", text: html }, image] : html;
      }
      const boards = v.manifest.boards.map((b) => b.file);
      const first = named && boards.includes(named) ? named : null;
      const shown = (first ? [first, ...boards.filter((b) => b !== first)] : boards)
        .filter((b) => rendered.boards.includes(b))
        .slice(0, READ_STILLS);
      const text = JSON.stringify(
        {
          id: meta.id,
          title: meta.title,
          owner: ownerOf(meta),
          url: designHref(meta.id, v.version),
          link: `design:${meta.id}`,
          pinned: `design:${meta.id}@${v.version}`,
          version: v.version,
          latest: meta.latest,
          note: v.note,
          publishedBy: v.sessionId,
          publishedAt: v.createdAt,
          manifest: v.manifest,
          files: v.files.map((f) => ({ path: f.path, size: f.size })),
          versions: await listDesignVersions(meta.id),
          ...(rendered.pdf ? { pdf: pdfHref(meta.id, v.version) } : {}),
          stills: {
            shown,
            ...(rendered.boards.length > shown.length
              ? { more: `${rendered.boards.length - shown.length} more — read_design with board picks one` }
              : {}),
            ...(rendered.heights.length ? { heights: rendered.heights } : {}),
            ...(rendered.missing.length ? { noStills: rendered.missing } : {}),
          },
        },
        null,
        2,
      );
      const images = (await Promise.all(shown.map((b) => stillImage(meta.id, v.version, b)))).filter(
        (i): i is ToolContent => i !== null,
      );
      const out: ToolContent[] = [{ type: "text", text }];
      for (const [i, image] of images.entries()) {
        out.push({ type: "text", text: `${shown[i]}:` }, image);
      }
      return out;
    },
  );

  const move = defTool(
    "move_design",
    "Move a design to another owner — a todo, a product's tree, a client's, or a session — as move_doc moves a document: a design drawn for one todo goes on that todo. An exploration draft does not move to become the plan: make_plan turns it into one where it is, and no design goes on an epic. The id, versions and links stay the same.",
    { design: z.string().min(1).describe("The design's id"), ...OWNER_FIELDS },
    async ({ design, ...owners }) => {
      const owner = await ownerFrom(owners);
      const before = await requireDesign(design);
      if (!owner) throw new Error("name where to move it: todo_id, product_id, client_id or session_id");
      const who = await callerFor(writer);
      await requireEdit(who, await placeOfRow(before), { what: `Moved design "${before.title}"` });
      await requireEdit(who, await placeOf(owner), { what: `Moved design "${before.title}"` });
      const moved = (await moveDesign(before.id, owner))!;
      return JSON.stringify({ design: moved.id, title: moved.title, from: ownerOf(before), to: ownerOf(moved) });
    },
  );

  const del = defTool(
    "delete_design",
    "Delete a draft design — one a session owns and has not made its plan, never a plan or one filed on a todo or a tree. Every version goes, with no undo. A filed design or a plan is never deleted: publish a new version instead.",
    { design: z.string().min(1).describe("The design's id") },
    async ({ design }) => {
      const meta = await requireDesign(design);
      await requireEdit(await callerFor(writer), await placeOfRow(meta), { what: `Deleted design "${meta.title}"` });
      if (meta.plan) {
        throw new Error(`${meta.title} is a plan: the Dos on the todos from that exploration read it in their briefing, so it is never deleted — publish a new version instead`);
      }
      if (!meta.sessionId) {
        throw new Error(
          `${meta.title} is filed (${Object.keys(ownerOf(meta))[0].replace("Id", "")}), and a filed design is never deleted — publish a new version instead`,
        );
      }
      await deleteDesign(meta.id);
      return JSON.stringify({ deleted: meta.id, title: meta.title });
    },
  );

  return [publish, read, move, del];
}
