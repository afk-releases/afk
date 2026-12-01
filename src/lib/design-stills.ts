import { designOriginFor, mintDesignToken } from "./design-links";
import { designPort } from "./design-origin";
import { browserSocket, renderVersion, type RenderWant, type StillsResult } from "./design-render";
import type { DesignVersion } from "./designs";
import { onHub } from "./hub";
import { screenPort } from "./screens";

export { heightReport, stillsBrowsers, type RenderWant, type StillsResult } from "./design-render";

/**
 * A design's stills (AFK-846, epic AFK-844): a 2× PNG of every board,
 * rendered on publish exactly as a person sees it — the board alone, loaded
 * from the design origin into a sandboxed frame at its manifest size, never
 * the design page, whose lazy frames left offscreen boards blank in
 * AFK-827's trial.
 *
 * **Where it renders.** Rendering runs the page a session wrote, so it runs
 * where the session runs. The publishing session's own headless Chrome comes
 * first: `screens.ts` gave it a debugging port, which is open once the
 * session has made a browser call. Otherwise afk launches a browser already
 * on the machine (AFK-827's call: no browser is bundled) — `AFK_STILLS_BROWSER`,
 * then Playwright's cached `chrome-headless-shell`, then Google Chrome. Where
 * there is none, the publish still stands and says it has no stills. In a
 * cell the session's runner draws them beside the folder, the same way
 * (`runner-uploads.ts`), and sends them with the publish; a hub draws none
 * (AFK-962).
 *
 * **How** (`design-render.ts`). One raw CDP client over Node's own
 * WebSocket, the way `screens.ts` reaches a session's screen. Each board gets a browser context of its own, so nothing
 * of Playwright's pages or the session's cookies is touched. The page holding
 * the frame is the design origin's still page (`/still/<token>/<board>`),
 * on the same origin as the frame it holds, so a browser's local-network
 * check — which refused a loopback frame in a page CDP had made up — has
 * nothing to refuse, and the frame is exactly the one a person's page holds.
 *
 * **The PDF** (AFK-973) is printed after the stills: the print page
 * (`/print/<token>`) holds every board in that same frame on a page of its
 * own size, and `Page.printToPDF` prints it with the CSS page sizes, the
 * backgrounds and the document outline, whose headings are the boards'
 * titles. A board's text stays text. It is printed only in a browser afk
 * launches, never the session's own (AFK-975): a full Chrome puts a sandboxed
 * frame in a process of its own and then prints it without its backgrounds,
 * whatever `printBackground` says, so a launch turns that isolation off
 * (`IsolateSandboxedIframes`). The frame stays sandboxed on its opaque
 * origin under the design CSP; only the process it runs in changes.
 */

/**
 * Render every board of one version, and print it as one PDF where `want`
 * asks. `sessionId` is the publishing session, whose own browser is tried
 * first for the stills; the PDF is printed in a browser afk launches. Never
 * throws: a render that cannot happen says why in `missing`, and a PDF that
 * cannot in `noPdf`. A hub draws nothing: an agent-written page runs only in
 * the session's cell, whose runner sends its stills with the publish (AFK-962).
 */
export async function renderStills(
  version: DesignVersion,
  sessionId: string | null,
  /** The design origin to render through; this afk's own by default. */
  origins: { design?: string | null } = {},
  want: RenderWant = {},
): Promise<StillsResult> {
  const nothing = (why: string): StillsResult => ({
    stills: [],
    heights: [],
    missing: (want.stills ?? true) ? [why] : [],
    via: null,
    pdf: null,
    noPdf: want.pdf ? why : null,
  });
  if (onHub()) return nothing("a hub draws no design: its stills and PDF are drawn in the publishing session's cell, and this version came without them");
  const designOrigin =
    origins.design !== undefined ? origins.design : designOriginFor({ host: "127.0.0.1" }, designPort());
  if (!designOrigin) return nothing("the design origin is not listening yet");
  const token = mintDesignToken({ designId: version.designId, version: version.version, expires: Date.now() + 30 * 60_000 });
  const port = sessionId && (want.stills ?? true) ? screenPort(sessionId) : null;
  const stillsSocket = port ? await browserSocket(port) : null;
  return renderVersion(version, { origin: designOrigin, token, stillsSocket, want });
}
