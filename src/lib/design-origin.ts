import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { boardOriginsFor, designOriginFor, mintDesignToken, readDesignToken, VIEW_TOKEN_MS, type DesignGrant } from "./design-links.ts";
import { FONTS_CSS, font, printHostHtml, SHARE_CSS, SHARE_JS, sharePage, stillHostHtml } from "./design-pages.ts";
import { isHtml, pdfFileName, type DesignShare, type DesignVersion } from "./designs.ts";
import { SERVER_KEEP_ALIVE_MS } from "./door-idle.ts";
import { arrived } from "./door-traffic.ts";
import { onHub } from "./hub.ts";
import { admitted, RETRY_AFTER_S } from "./leader-gate.ts";
import { storedFileHeaders } from "./stored-file-headers.ts";
import { REVIEW_CSS, REVIEW_GONE, REVIEW_JS, reviewPage } from "./review-page.ts";
import type { ArtefactShare } from "./domain/artefact-reviews.ts";
import type { DocVersion } from "./domain/documents.ts";
import { log } from "./log.ts";

/**
 * afk's design origin (AFK-845, ADR "Designs are hosted by afk on an origin
 * of their own"): a listener of its own that serves agent-written HTML where
 * it can reach nothing of afk's.
 *
 * **Why an origin of its own.** A design is a page a session wrote. Served
 * from the board's origin it could read the board's storage and call every
 * API route as the user — AFK-827's probe watched it do exactly that. Served
 * from here, into `<iframe sandbox="allow-scripts">`, with the CSP below, it
 * runs on an opaque origin with no network, and every theft the probe tried
 * was blocked in Chromium and WebKit alike.
 *
 * **The rules, each kept exactly:**
 * - signed path tokens (`/d/<token>/<file>`), minted by the board for a
 *   signed-in viewer or by the share page for its share; never a cookie,
 *   and this origin sets none and reads none;
 * - a design's HTML only ever into a frame: a request whose `Sec-Fetch-Dest`
 *   says otherwise gets a 303 to the design's page on the board;
 * - the CSP, `nosniff`, `no-referrer` and a restrictive `Permissions-Policy`
 *   on every design response;
 * - afk's own Geist and Geist Mono at `/fonts/`, so afk's designs need
 *   nothing from outside;
 * - the share page at `/s/<token>`, afk's own HTML and the one page a
 *   person opens here, with a CSP of its own; and the still page at
 *   `/still/<token>/<board>`, one board alone for the renderer to draw
 *   (AFK-846), with no script at all; the print page at `/print/<token>`,
 *   every board a page of its own for the renderer to print (AFK-973), with
 *   no script either; and a share's PDF at `/s/<token>/pdf`, stored bytes
 *   checked against the share on every request; and an artefact's review
 *   page at `/r/<token>` (AFK-14486), one version of an artefact with the
 *   PNGs of its diagrams at `/r/<token>/d/<hash>.png`, each read against
 *   its link on every request and never cached, so a revoke ends both.
 *
 * Bound to 127.0.0.1 off a hub, like the side port, so nothing on the
 * network reaches it. On a hub, `AFK_DESIGN_HOST` binds it where the
 * front door reaches it, on its own hostname with no sign-in (AFK-810).
 */

/** The port in production, which the Serve mapping points at. */
export const PRODUCTION_DESIGN_PORT = 2354;

/** What the origin reads, so a test can hand it a store of its own. */
export interface DesignOriginStore {
  getDesignVersion(id: string, version?: number): Promise<DesignVersion | null>;
  getDesignFile(
    id: string,
    version: number,
    filePath: string,
  ): Promise<{ hash: string; mediaType: string; size: number; bytes: Buffer } | null>;
  getDesignShare(by: { id: string } | { token: string }): Promise<DesignShare | null>;
  hasDesignPdf(id: string, version: number): Promise<boolean>;
  getDesignPdf(id: string, version: number): Promise<Buffer | null>;
  /** An artefact's review link, its version and its stored diagrams (AFK-14486). */
  getArtefactShare(by: { token: string }): Promise<ArtefactShare | null>;
  getDocVersion(documentId: string, version: number): Promise<DocVersion | null>;
  artefactDiagramHashes(documentId: string, version: number): Promise<string[]>;
  getArtefactDiagram(documentId: string, version: number, hash: string): Promise<Buffer | null>;
}

interface DesignListener {
  http: Server;
  port: number | null;
  /** Settles once the listener is bound, or has failed to bind. */
  bound: Promise<void>;
}

// A reload must not bind a second listener on the same port.
const g = globalThis as unknown as { __afkDesignListener?: DesignListener };

/** The port this process serves designs on, or null before it is bound. */
export function designPort(): number | null {
  return g.__afkDesignListener?.port ?? null;
}

/**
 * The CSP on every design response. `frame-ancestors` is the board's, and
 * this origin's own share page, named outright: under `sandbox` the framed
 * document's origin is opaque, so `'self'` matches nothing in Chromium.
 * `own` is this origin, named beside `'self'` in every fetch directive for
 * the same reason: Safari (system WebKit, 26.5) matches `'self'` there
 * against the opaque origin too, and refuses a board's own stylesheets,
 * fonts and images without it (AFK-971).
 */
export function designCsp(ancestors: string[], own: string[] = []): string {
  const self = ["'self'", ...own].join(" ");
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    `style-src ${self} 'unsafe-inline' https://fonts.googleapis.com`,
    `font-src ${self} https://fonts.gstatic.com data:`,
    `img-src ${self} data: blob:`,
    `media-src ${self} data: blob:`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "worker-src blob:",
    `frame-ancestors ${[...ancestors, "'self'"].join(" ")}`,
    "sandbox allow-scripts",
  ].join("; ");
}

/** The share page's own: its script from here only, no inline script, no network beyond this origin. */
export const SHARE_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "frame-src 'self'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), usb=(), payment=(), clipboard-read=(), clipboard-write=(), display-capture=(), serial=(), hid=(), bluetooth=(), midi=(), publickey-credentials-get=(), screen-wake-lock=(), xr-spatial-tracking=()";

const COMMON = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": PERMISSIONS_POLICY,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function send(res: ServerResponse, status: number, headers: Record<string, string>, body?: Buffer | string): void {
  res.writeHead(status, { ...COMMON, ...headers });
  res.end(body);
}

function notFound(res: ServerResponse, why = "not found"): void {
  send(res, 404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }, `${why}\n`);
}

/** Is the request loading this file as a document of its own, not into a frame (or, for SVG, as an image)? */
function topLevel(req: IncomingMessage, file: string): boolean {
  const dest = req.headers["sec-fetch-dest"];
  if (typeof dest !== "string") return false;
  if (isHtml(file)) return dest !== "iframe";
  if (/\.svg$/i.test(file)) return dest === "document" || dest === "embed" || dest === "object";
  return false;
}

/** A share still opens: not revoked, not expired, and for the version a token names. */
function shareLive<S extends DesignShare | ArtefactShare>(share: S | null, now = Date.now()): share is S {
  return !!share && !share.revokedAt && Date.parse(share.expiresAt) > now;
}

async function serveDesignFile(req: IncomingMessage, res: ServerResponse, store: DesignOriginStore, token: string, rest: string): Promise<void> {
  const file = rest.split("/").map((s) => decodeURIComponent(s)).join("/");
  const grant: DesignGrant | null = readDesignToken(token);
  const designId = token.split(".")[0];
  const origins = boardOriginsFor(req.headers, upstreamPort());
  // A board URL opened on its own lands on its design's page, valid token or not.
  if (topLevel(req, file) && UUID.test(designId)) {
    const version = grant ? `?v=${grant.version}` : "";
    send(res, 303, { location: `${origins.home}/designs/${designId}${version}`, "cache-control": "no-store" });
    return;
  }
  if (!grant) return notFound(res, "this link has expired or is not afk's: reopen the design");
  if (grant.shareId) {
    const share = await store.getDesignShare({ id: grant.shareId });
    if (!shareLive(share) || share.designId !== grant.designId || share.version !== grant.version) {
      return notFound(res, "this share link has been revoked or has expired");
    }
  }
  const found = await store.getDesignFile(grant.designId, grant.version, file);
  if (!found) return notFound(res);
  const etag = `"${found.hash}"`;
  const own = ownOrigin(req);
  const headers: Record<string, string> = {
    "content-security-policy": designCsp([...origins.ancestors, ...own], own),
    "content-type": found.mediaType,
    etag,
    "cache-control": "private, max-age=3600",
  };
  // A sandboxed frame is an opaque origin, so its images, stylesheets and
  // fonts are cross-origin requests: fonts are CORS-mode, and CORP must let
  // the rest through.
  if (!isHtml(file)) {
    headers["cross-origin-resource-policy"] = "cross-origin";
    headers["access-control-allow-origin"] = "*";
  }
  if (req.headers["if-none-match"] === etag) return send(res, 304, headers);
  send(res, 200, { ...headers, "content-length": String(found.size) }, req.method === "HEAD" ? undefined : found.bytes);
}

/**
 * This origin as the request reached it: where the share page and the still
 * page frame from, and where a board's own files come from. An IPv6 literal
 * is left out, since a CSP source can't name one; the listener binds IPv4
 * loopback, and a hub names itself with `AFK_DESIGN_ORIGIN`.
 */
function ownOrigin(req: IncomingMessage): string[] {
  const asked = Number(String(req.headers.host ?? "").match(/:(\d+)$/)?.[1]);
  const own = designOriginFor(req.headers, designPort() ?? (Number.isInteger(asked) && asked > 0 ? asked : null));
  return own && !own.includes("[") ? [own] : [];
}

/** A design's share closed. */
const DESIGN_GONE = { title: "Link closed", heading: "This link has been revoked or has expired.", note: "Ask whoever sent it for a new one." };

/** A closed link's page, in the words of what it opened (`REVIEW_GONE` for an artefact's, AFK-14486). */
function gone(res: ServerResponse, words = DESIGN_GONE, css = "/share.css", noindex = false): void {
  send(
    res,
    410,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": SHARE_PAGE_CSP, "cache-control": "no-store", ...(noindex ? NOINDEX : {}) },
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${words.title}</title>${noindex ? '<link rel="stylesheet" href="/fonts/geist.css">' : ""}<link rel="stylesheet" href="${css}"></head><body${noindex ? ' class="gone"' : ""}><h1>${words.heading}</h1><p class="note">${words.note}</p></body></html>`,
  );
}

/** What keeps an artefact's review page out of every index (the Security standard's *Routes*). */
const NOINDEX = { "x-robots-tag": "noindex, nofollow" };

/** An artefact's review link that still opens, and the version it names, or null where either is gone. */
async function openReview(store: DesignOriginStore, token: string): Promise<{ share: ArtefactShare; version: DocVersion } | null> {
  const share = await store.getArtefactShare({ token });
  if (!shareLive(share)) return null;
  const version = await store.getDocVersion(share.documentId, share.version);
  return version?.artefact ? { share, version } : null;
}

/**
 * An artefact's review page (AFK-14486): its version on white paper, its
 * stored diagrams at this link's own paths, under the design share page's
 * CSP, `no-store` and `noindex`; a closed link's page in words of its own.
 */
async function serveReview(res: ServerResponse, store: DesignOriginStore, token: string): Promise<void> {
  const open = await openReview(store, token);
  if (!open) return gone(res, REVIEW_GONE, "/review.css", true);
  const { share, version } = open;
  const stored = new Set(await store.artefactDiagramHashes(share.documentId, share.version));
  const imageUrl = (file: string) => {
    const hash = file.replace(/\.png$/, "");
    return stored.has(hash) ? `/r/${token}/d/${hash}.png` : null;
  };
  // The converter, loaded only here: a runner loads this file for its helpers, and never serves this page.
  const { markdownStorage, storageHtml } = await import("./connections/confluence-markdown");
  const body = storageHtml(markdownStorage(version.content), { imageUrl });
  send(
    res,
    200,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": SHARE_PAGE_CSP, "cache-control": "no-store", ...NOINDEX },
    reviewPage({ title: version.title, description: version.description, version: version.version, sentAt: share.createdAt }, body),
  );
}

/** One of a review link's stored diagrams, as `image/png` with `nosniff`, read against the link on every request and never cached. */
async function serveReviewDiagram(res: ServerResponse, store: DesignOriginStore, token: string, hash: string): Promise<void> {
  const open = await openReview(store, token);
  if (!open) return gone(res, REVIEW_GONE, "/review.css", true);
  const png = await store.getArtefactDiagram(open.share.documentId, open.share.version, hash);
  if (!png) return notFound(res);
  send(res, 200, { "content-type": "image/png", "cache-control": "no-store", "content-length": String(png.length), ...NOINDEX }, png);
}

async function serveShare(res: ServerResponse, store: DesignOriginStore, token: string): Promise<void> {
  const share = await store.getDesignShare({ token });
  if (!shareLive(share)) return gone(res);
  const version = await store.getDesignVersion(share.designId, share.version);
  if (!version) return gone(res);
  const expires = Math.min(Date.parse(share.expiresAt), Date.now() + VIEW_TOKEN_MS);
  const frameToken = mintDesignToken({ designId: share.designId, version: share.version, expires, shareId: share.id });
  send(
    res,
    200,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": SHARE_PAGE_CSP, "cache-control": "no-store" },
    sharePage(version, frameToken, (await store.hasDesignPdf(share.designId, share.version)) ? `/s/${token}/pdf` : null),
  );
}

/** A share's PDF (AFK-973): its version's stored bytes, for as long as the share opens, and a closed share's page after. */
async function serveSharePdf(res: ServerResponse, store: DesignOriginStore, token: string): Promise<void> {
  const share = await store.getDesignShare({ token });
  if (!shareLive(share)) return gone(res);
  const [version, pdf] = await Promise.all([
    store.getDesignVersion(share.designId, share.version),
    store.getDesignPdf(share.designId, share.version),
  ]);
  if (!version || !pdf) return notFound(res, "this design has no PDF");
  send(
    res,
    200,
    {
      ...storedFileHeaders({ mediaType: "application/pdf", name: pdfFileName(version.manifest.title, version.version), download: true }),
      "cache-control": "no-store",
      "content-length": String(pdf.length),
    },
    pdf,
  );
}

/** The still page's own CSP: no script at all, and frames from this origin only. */
export const STILL_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "frame-src 'self'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The page a still is rendered from (AFK-846): one board, alone, in its
 * sandboxed frame at its manifest size — afk's own HTML, served top-level
 * like the share page and for a token that already opens the board, so it
 * grants nothing the token did not. It is here, on the design origin, so the
 * renderer's browser loads the frame from the same address space it loads
 * the page from, which a local-network check otherwise refuses.
 */
async function serveStillPage(res: ServerResponse, store: DesignOriginStore, token: string, rest: string): Promise<void> {
  const grant = readDesignToken(token);
  if (!grant || grant.shareId) return notFound(res, "this link has expired or is not afk's");
  const file = rest.split("/").map((s) => decodeURIComponent(s)).join("/");
  const version = await store.getDesignVersion(grant.designId, grant.version);
  const board = version?.manifest.boards.find((b) => b.file === file);
  if (!board) return notFound(res);
  const src = `/d/${token}/${board.file.split("/").map(encodeURIComponent).join("/")}`;
  send(
    res,
    200,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": STILL_PAGE_CSP, "cache-control": "no-store" },
    stillHostHtml(board, src),
  );
}

/**
 * The page a version's PDF is printed from (AFK-973): every board, as the
 * still page holds one, for a viewer's token only. It grants nothing the
 * token did not, and it is here for the same reason the still page is.
 */
async function servePrintPage(res: ServerResponse, store: DesignOriginStore, token: string): Promise<void> {
  const grant = readDesignToken(token);
  if (!grant || grant.shareId) return notFound(res, "this link has expired or is not afk's");
  const version = await store.getDesignVersion(grant.designId, grant.version);
  if (!version) return notFound(res);
  send(
    res,
    200,
    { "content-type": "text/html; charset=utf-8", "content-security-policy": STILL_PAGE_CSP, "cache-control": "no-store" },
    printHostHtml(version, token),
  );
}

const STATIC: Record<string, { type: string; body: () => Buffer | string | null }> = {
  "/share.css": { type: "text/css; charset=utf-8", body: () => SHARE_CSS },
  "/share.js": { type: "text/javascript; charset=utf-8", body: () => SHARE_JS },
  "/review.css": { type: "text/css; charset=utf-8", body: () => REVIEW_CSS },
  "/review.js": { type: "text/javascript; charset=utf-8", body: () => REVIEW_JS },
  "/fonts/geist.css": { type: "text/css; charset=utf-8", body: () => FONTS_CSS },
  "/fonts/Geist.woff2": { type: "font/woff2", body: () => font("Geist.woff2") },
  "/fonts/GeistMono.woff2": { type: "font/woff2", body: () => font("GeistMono.woff2") },
};

/** One request to the design origin. */
export async function handleDesignRequest(req: IncomingMessage, res: ServerResponse, store: DesignOriginStore): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" }, "read only\n");
    return;
  }
  const url = new URL(req.url ?? "/", "http://design.invalid");
  const p = url.pathname;
  let m: RegExpMatchArray | null;
  if ((m = p.match(/^\/d\/([^/]+)\/(.+)$/))) return serveDesignFile(req, res, store, m[1], m[2]);
  if ((m = p.match(/^\/s\/([A-Za-z0-9_-]{16,})\/?$/))) return serveShare(res, store, m[1]);
  if ((m = p.match(/^\/s\/([A-Za-z0-9_-]{16,})\/pdf$/))) return serveSharePdf(res, store, m[1]);
  if ((m = p.match(/^\/r\/([A-Za-z0-9_-]{32,})\/?$/))) return serveReview(res, store, m[1]);
  if ((m = p.match(/^\/r\/([A-Za-z0-9_-]{32,})\/d\/([0-9a-f]{64})\.png$/))) return serveReviewDiagram(res, store, m[1], m[2]);
  if ((m = p.match(/^\/still\/([^/]+)\/(.+)$/))) return serveStillPage(res, store, m[1], m[2]);
  if ((m = p.match(/^\/print\/([^/]+)$/))) return servePrintPage(res, store, m[1]);
  const fixed = STATIC[p];
  if (fixed) {
    const body = fixed.body();
    if (body === null) return notFound(res);
    send(res, 200, {
      "content-type": fixed.type,
      "cache-control": "public, max-age=86400",
      "cross-origin-resource-policy": "cross-origin",
      "access-control-allow-origin": "*",
    }, req.method === "HEAD" ? undefined : body);
    return;
  }
  notFound(res);
}

/**
 * Start listening, settling once the listener is bound (AFK-8312): a hub's
 * leader awaits it in its takeover, so the door is pointed here only once
 * the designs port answers. A bind that fails is logged and settles too,
 * so a held port never stalls a takeover; `designPort()` stays null then.
 */
export function startDesignOrigin(): Promise<void> {
  if (g.__afkDesignListener) return g.__afkDesignListener.bound;
  const http = createServer((req, res) => {
    // What reaches this port, for a stopping leader's drain (AFK-8527).
    res.once("close", arrived(() => false));
    void (async () => {
      // A hub's standby listens here too, and holds a request until it serves (AFK-8527).
      if (await admitted()) {
        send(res, 503, { "content-type": "text/plain; charset=utf-8", "retry-after": String(RETRY_AFTER_S) }, "afk is not serving here yet. Ask again.\n");
        return;
      }
      const db = { ...(await import("./store/bound/designs")), ...(await import("./store/bound/artefact-reviews")), ...(await import("./store/bound/doc-versions")) };
      await handleDesignRequest(req, res, db);
    })().catch((e) => {
      log.error("design-origin", "the design origin failed a request", e);
      if (!res.headersSent) send(res, 500, { "content-type": "text/plain; charset=utf-8" }, "afk could not serve this design\n");
      else res.destroy();
    });
  });
  // Past the door's idle timeout, so the door closes an idle connection first (AFK-5409).
  http.keepAliveTimeout = SERVER_KEEP_ALIVE_MS;
  let settle!: () => void;
  const listener: DesignListener = { http, port: null, bound: new Promise<void>((ok) => (settle = ok)) };
  g.__afkDesignListener = listener;
  http.on("upgrade", (_req, socket) => {
    socket.end("HTTP/1.1 501 Not Implemented\r\nconnection: close\r\n\r\n");
  });
  http.on("error", (e) => {
    log.error("design-origin", "the design origin failed", e);
    settle();
  });
  const port = process.env.AFK_DESIGN_PORT
    ? Number(process.env.AFK_DESIGN_PORT)
    : process.env.NODE_ENV === "production"
      ? PRODUCTION_DESIGN_PORT
      : 0;
  // On a hub (AFK-810) the front door reaches it across the pod network, so
  // the chart binds it wider; it still trusts no one by identity. Never off a
  // hub: on a Mac it stays on loopback, whatever the environment says.
  const host = (onHub() && process.env.AFK_DESIGN_HOST) || "127.0.0.1";
  http.listen(port, host, () => {
    const address = http.address();
    listener.port = typeof address === "object" && address ? address.port : null;
    log.info("design-origin", `designs on ${host}:${listener.port}`);
    settle();
  });
  http.unref();
  return listener.bound;
}

/**
 * afk's own HTTP port, read when a request arrives rather than at boot,
 * since `register` runs before Next has said which port it bound. Never
 * `AFK_URL`, which a server started from a session's shell inherits and
 * which can name another afk.
 */
function upstreamPort(): number | null {
  const origin = process.env.__NEXT_PRIVATE_ORIGIN?.trim();
  if (origin) {
    const port = Number(new URL(origin).port);
    if (Number.isInteger(port) && port > 0) return port;
  }
  const port = Number(process.env.PORT);
  return Number.isInteger(port) && port > 0 ? port : null;
}
