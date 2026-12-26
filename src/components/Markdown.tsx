"use client";

import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import Link from "next/link";
import { ExternalLink, ImageIcon } from "lucide-react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkRefs, { REF_URL_PREFIX } from "@/lib/remark-refs";
import remarkDesignLines, { DESIGN_CARD_PROPERTY } from "@/lib/remark-design-lines";
import remarkRefLines, { REF_ALONE_PROPERTY } from "@/lib/remark-ref-lines";
import { assetIdFrom } from "@/lib/assets";
import { parseDesignLink } from "@/lib/design-ref";
import AssetReference from "./AssetReference";
import CodeCopy from "./CodeCopy";
import { frameC4 } from "./c4-frame";
import DesignCardLink, { DesignInlineLink } from "./DesignCard";
import { RefPill } from "./RefText";
import { ScrollRegion } from "./ScrollRegion";
import { useRefPrefixes } from "./RefPrefixProvider";

type MarkdownComponents = ComponentProps<typeof ReactMarkdown>["components"];
type MarkdownPlugins = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;

// The default transform strips unknown protocols — doc:, ref:, asset: and
// design: must survive. `asset:` arrives on an `img` src as often as on an `a` href, since
// `![x](asset:id)` is the form a paste writes.
function urlTransform(url: string) {
  return url.startsWith("doc:") ||
    url.startsWith("asset:") ||
    url.startsWith("design:") ||
    url.startsWith(REF_URL_PREFIX)
    ? url
    : defaultUrlTransform(url);
}

/**
 * The text of a link's children, where it is text — the label a
 * `[screenshot.png](asset:…)` reference carries. Anything richer falls back to
 * the stored name, which is the honest answer rather than a rendered
 * approximation of one.
 */
function labelOf(children: ReactNode): string | undefined {
  return typeof children === "string" ? children : undefined;
}

/** Whether `remark-design-lines` found this design link on a line of its own. */
function onItsOwnLine(node: { properties?: Record<string, unknown> } | undefined): boolean {
  return node?.properties?.[DESIGN_CARD_PROPERTY] === true;
}

/**
 * A ref the remark plugin found in prose, as the pill `RefText` draws for a
 * plain string (AFK-1835, AFK-1839), so prose and afk's own lines can't draw
 * a ref two ways.
 */
function RefLink({ href, alone, children }: { href: string; alone: boolean; children: ReactNode }) {
  return (
    <RefPill todoRef={href.slice(REF_URL_PREFIX.length)} alone={alone}>
      {children}
    </RefPill>
  );
}

/**
 * The host an image URL would be fetched from, where that is somebody else's:
 * any absolute or protocol-relative http(s) URL. A relative path is the
 * board's own and loads as it always has.
 */
export function externalImageHost(src: string | undefined): string | null {
  if (!src || !/^(https?:)?\/\//i.test(src)) return null;
  try {
    return new URL(src, "https://board.invalid").host;
  } catch {
    return null;
  }
}

/**
 * An image in prose (AFK-1244). Loading an external one tells its host when
 * the board was read and from which IP, so an agent could beacon on read just
 * by writing `![](https://…)`. It stays a placeholder naming the host until
 * the reader asks for it; only then does the request go. Proxying was set
 * aside: it hides the IP but still beacons on read.
 */
function MarkdownImage({ src, alt }: { src: string | undefined; alt: string }) {
  const host = externalImageHost(src);
  const [loaded, setLoaded] = useState(false);
  if (!host || loaded) return <img src={src} alt={alt} />;
  return (
    <button
      type="button"
      onClick={() => setLoaded(true)}
      title={src}
      className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-left text-xs text-muted-foreground hover:border-muted-foreground hover:text-foreground"
    >
      <ImageIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">
        {alt ? `${alt} · ` : ""}Load image from <span className="font-mono">{host}</span>
      </span>
    </button>
  );
}

// Renderer identities must be stable across renders: an inline function in
// `components` is a brand-new component type each time, which unmounts and
// remounts every element it rendered — mermaid diagrams visibly re-render
// on every poll tick. Hence: module-level code renderer, memoised link
// renderer keyed on the navigator.
function CodeRenderer(props: { className?: string; children?: ReactNode }) {
  const { className, children } = props;
  if (className?.includes("language-mermaid")) {
    return <MermaidDiagram chart={String(children)} className={className} />;
  }
  return <code className={className}>{children}</code>;
}

type HastNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] };

function textOf(node: HastNode): string {
  return node.type === "text" ? (node.value ?? "") : (node.children ?? []).map(textOf).join("");
}

/** A table's name, as its header row reads (AFK-2225): "Table: GET, 01aa1466, its life". */
export function tableLabel(table: HastNode | undefined): string {
  const head = table?.children?.find((c) => c.tagName === "thead");
  const row = head?.children?.find((c) => c.tagName === "tr");
  const cells = (row?.children ?? []).filter((c) => c.tagName === "th").map((c) => textOf(c).trim()).filter(Boolean);
  return cells.length ? `Table: ${cells.join(", ")}` : "Table";
}

// A wide table scrolls in a wrapper of its own, which takes focus while it
// does (AFK-2225). The region's role is the wrapper's: on the <table> it
// would replace the table's own.
function TableRenderer({ node, children }: { node?: HastNode; children?: ReactNode }) {
  return (
    <ScrollRegion label={tableLabel(node)} className="table-scroll">
      <table>{children}</table>
    </ScrollRegion>
  );
}

// A code block is its own scroll box, so it takes focus while it scrolls
// (AFK-2225). A mermaid fence's source is shown here until it draws.
function PreRenderer({ node, children }: { node?: HastNode; children?: ReactNode }) {
  const code = node?.children?.find((c) => c.tagName === "code");
  const classes = code?.properties?.className;
  const mermaid = Array.isArray(classes) && classes.includes("language-mermaid");
  return (
    <ScrollRegion as="pre" label={mermaid ? "Diagram" : "Code"}>
      {children}
    </ScrollRegion>
  );
}

/** A fenced block's text as the clipboard should take it: the source, less the newline the fence's end leaves. */
export function codeText(code: HastNode | undefined): string {
  return code ? textOf(code).replace(/\n$/, "") : "";
}

// A fenced block with Copy beside it (AFK-10864): the block scrolls under its
// own edge and Copy sits outside it, so a long command never runs under the
// press. A mermaid fence draws as a diagram and has none.
function CopyPreRenderer({ node, children }: { node?: HastNode; children?: ReactNode }) {
  const block = useRef<HTMLElement | null>(null);
  const code = node?.children?.find((c) => c.tagName === "code");
  const classes = code?.properties?.className;
  if (Array.isArray(classes) && classes.includes("language-mermaid")) {
    return <PreRenderer node={node}>{children}</PreRenderer>;
  }
  return (
    <div className="code-block flex items-start max-lg:items-stretch">
      <ScrollRegion as="pre" label="Code" ref={block}>
        {children}
      </ScrollRegion>
      <CodeCopy text={codeText(code)} block={block} />
    </div>
  );
}

// While its message streams, a mermaid fence is half a chart: drawing it each
// frame would fail and flicker to source, so it stays source until it lands.
function StreamingCodeRenderer(props: { className?: string; children?: ReactNode }) {
  return <code className={props.className}>{props.children}</code>;
}

/**
 * An outside link's words and the ↗ that says it opens a new tab (AFK-3735).
 * The mark is held to the link's last word, so at a phone's width it never
 * wraps onto a line of its own; a long address keeps only its last few
 * characters with it, so the rest can still break.
 */
export function NewTabWords({ children }: { children: ReactNode }) {
  const mark = <ExternalLink aria-hidden className="ml-0.5 inline size-[0.85em] align-[-0.1em]" />;
  if (typeof children !== "string") {
    return (
      <>
        {children}
        <span className="whitespace-nowrap">{"\u2060"}{mark}</span>
      </>
    );
  }
  const space = children.search(/\S+$/);
  let cut = space < 0 ? children.length : space;
  if (children.length - cut > 16) cut = children.length - 4;
  return (
    <>
      {children.slice(0, cut)}
      <span className="whitespace-nowrap">
        {children.slice(cut)}
        {mark}
      </span>
    </>
  );
}

/**
 * Markdown as the store means it: GitHub-flavoured (tables, strikethrough,
 * task lists), mermaid code fences rendered as diagrams, doc:<id> links
 * resolved in-app, and bare work-item refs (BUG-14) auto-linked.
 *
 * `onNavigateDoc` means "this page has a doc pane — open it here, without
 * leaving". Without one the link goes to the /docs/<id> resolver, which
 * finds the owner and sends you to its view. Either way it navigates: a
 * document that has been linked to is a document you can get to.
 *
 * `streaming` means the text is still arriving (AFK-757): a mermaid fence
 * shows its source until the message lands, then draws.
 *
 * Every fenced block but a mermaid fence has Copy beside it (AFK-10864),
 * except while `streaming` and where `copy` is false: a box that cuts what
 * it holds, whose Copy would copy what the reader can't see.
 *
 * `plainLinks` draws every link as its label alone and every image as its
 * alt text, for text from outside afk, such as a client's wiki page
 * (AFK-10318), whose links lead nowhere the board can open.
 */
const Markdown = memo(function Markdown({
  children,
  onNavigateDoc,
  streaming = false,
  plainLinks = false,
  copy = true,
}: {
  children: string;
  onNavigateDoc?: (docId: string) => void;
  streaming?: boolean;
  plainLinks?: boolean;
  copy?: boolean;
}) {
  const prefixes = useRefPrefixes();
  const components = useMemo<MarkdownComponents>(
    () => ({
      a({ node, href, children: linkChildren }) {
        if (plainLinks) return <span>{linkChildren}</span>;
        if (href?.startsWith(REF_URL_PREFIX)) {
          return (
            <RefLink href={href} alone={node?.properties?.[REF_ALONE_PROPERTY] === true}>
              {linkChildren}
            </RefLink>
          );
        }
        if (href?.startsWith("doc:")) {
          const docId = href.slice(4);
          if (onNavigateDoc) {
            return (
              <a
                href={`#doc-${docId}`}
                onClick={(e) => {
                  e.preventDefault();
                  onNavigateDoc(docId);
                }}
              >
                {linkChildren}
              </a>
            );
          }
          // No in-page home for it: the resolver looks the doc up and sends
          // you to whichever owner's view holds it. A doc: link is a link
          // wherever it is written — a todo body, a bug body, a transcript —
          // not dead text everywhere the page has no doc pane of its own.
          return <Link href={`/docs/${encodeURIComponent(docId)}`}>{linkChildren}</Link>;
        }
        // `[x](asset:id)` renders exactly what `![x](asset:id)` does: the
        // stored media type decides, never the syntax, so an agent writing
        // either form is right.
        const assetId = assetIdFrom(href);
        if (assetId) {
          return <AssetReference id={assetId} label={labelOf(linkChildren)} />;
        }
        // `[x](design:id@n#board.html)` on a line of its own is a design's
        // card (AFK-846): its still, title and version, opening the design
        // page. Inside a sentence it is a link that shows the still on hover
        // (AFK-2643), so the sentence still reads as one.
        const design = parseDesignLink(href);
        if (design) {
          return onItsOwnLine(node) ? (
            <DesignCardLink link={design} label={labelOf(linkChildren)} />
          ) : (
            <DesignInlineLink link={design} label={labelOf(linkChildren)} />
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer">
            <NewTabWords>{linkChildren}</NewTabWords>
          </a>
        );
      },
      img({ node, src, alt }) {
        if (plainLinks) return <span>{alt}</span>;
        const assetId = assetIdFrom(typeof src === "string" ? src : null);
        if (assetId) return <AssetReference id={assetId} label={alt || undefined} />;
        const design = parseDesignLink(typeof src === "string" ? src : null);
        if (design) {
          return onItsOwnLine(node) ? (
            <DesignCardLink link={design} label={alt || undefined} />
          ) : (
            <DesignInlineLink link={design} label={alt || undefined} />
          );
        }
        return <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt ?? ""} />;
      },
      code: streaming ? StreamingCodeRenderer : CodeRenderer,
      pre: streaming || !copy ? PreRenderer : CopyPreRenderer,
      table: TableRenderer,
    }),
    [onNavigateDoc, prefixes, streaming, plainLinks, copy],
  );
  // The plugin list is an argument to ReactMarkdown, so a fresh array each
  // render would re-parse every document on every render.
  const remarkPlugins = useMemo<MarkdownPlugins>(
    () => [remarkGfm, [remarkRefs, prefixes], remarkDesignLines, remarkRefLines],
    [prefixes],
  );

  return (
    <div className="prose-doc text-sm">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={urlTransform}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});

export default Markdown;

/**
 * Whether a click on a rendered body opens its editor — a todo's, an epic's
 * or the Overview's goals (AFK-1307). Links in the
 * markdown still navigate, a control in it (an external image waiting to load,
 * AFK-1244) works, and a stored file — an image, a chip, the broken
 * state — takes its own click; anywhere else edits. Without this one click
 * would both open the preview and open the editor behind it.
 *
 * A click from a portal — the image preview's backdrop or its close button —
 * bubbles here through the React tree though it is nowhere in the body's
 * DOM, so closing a preview would open the editor (AFK-238). Only a click
 * the body actually contains counts.
 */
export function clickEditsBody(e: { target: EventTarget; currentTarget: Element }): boolean {
  const target = e.target as Node;
  if (!e.currentTarget.contains(target)) return false;
  return !(target instanceof Element && target.closest("a, img, button, [data-asset]"));
}

const INLINE_ELEMENTS = ["p", "strong", "em", "del", "code", "a", "br"];
const INLINE_PLUGINS: MarkdownPlugins = [remarkGfm];
const INLINE_COMPONENTS: MarkdownComponents = {
  // A paragraph break still reads as one, from a span: a block element has no
  // place inside the controls this renders into.
  p: ({ children }) => <span className="mt-1 block first:mt-0">{children}</span>,
  a: ({ children }) => <span className="text-primary">{children}</span>,
};

/**
 * Markdown for text that sits inside a control — a question option's label
 * and description (AFK-146). Phrasing only, because nothing interactive may
 * live inside a `<button>`: a link renders as link-coloured text and the
 * click stays the control's, refs stay plain, and anything block-level is
 * unwrapped to its text.
 */
export function InlineMarkdown({ children }: { children: string }) {
  return (
    <span className="prose-inline">
      <ReactMarkdown
        remarkPlugins={INLINE_PLUGINS}
        allowedElements={INLINE_ELEMENTS}
        unwrapDisallowed
        components={INLINE_COMPONENTS}
      >
        {children}
      </ReactMarkdown>
    </span>
  );
}

/* Catppuccin Mocha for mermaid. `theme: "base"` is the only theme that reads
   `themeVariables` — "dark" ignores them entirely — so the whole palette has to
   be spelled out rather than nudged.

   Four diagram types appear in the doc store (flowchart, stateDiagram-v2,
   erDiagram, sequenceDiagram) and each reads a different subset of these
   names, which is why the list is long and grouped by who consumes it. The
   greys go one step above the surface the diagram sits on: nodes are
   `surface0`, subgraphs and composite states drop to `mantle`, and borders are
   `surface1`/`surface2` — the theme's own `badge.background` and
   `panel.border`. */
const MERMAID_CONFIG = {
  startOnLoad: false,
  // render() draws into a temporary div on <body> and, on a parse or draw
  // error, fills it with its "Syntax error" bomb and throws without removing
  // it — only this flag makes it clean up first. MermaidDiagram shows the
  // source instead, so without it every failed open orphans a bomb below the
  // status bar.
  suppressErrorRendering: true,
  theme: "base" as const,
  darkMode: true,
  themeVariables: {
    darkMode: true,
    background: "#1e1e2e", // base
    fontFamily: "var(--font-geist-sans), system-ui, sans-serif",

    // Shared: nodes, edges, clusters, notes.
    primaryColor: "#313244", // surface0
    primaryTextColor: "#cdd6f4", // text
    primaryBorderColor: "#585b70", // surface2
    secondaryColor: "#45475a", // surface1
    secondaryTextColor: "#cdd6f4",
    secondaryBorderColor: "#585b70",
    tertiaryColor: "#181825", // mantle
    tertiaryTextColor: "#cdd6f4",
    tertiaryBorderColor: "#45475a",
    lineColor: "#7f849c", // overlay1
    textColor: "#cdd6f4",
    titleColor: "#cdd6f4",
    mainBkg: "#313244",
    nodeBorder: "#585b70",
    nodeTextColor: "#cdd6f4",
    clusterBkg: "#181825",
    clusterBorder: "#45475a",
    edgeLabelBackground: "#1e1e2e",
    noteBkgColor: "#45475a",
    noteTextColor: "#cdd6f4",
    noteBorderColor: "#585b70",
    errorBkgColor: "#f38ba8", // --destructive
    errorTextColor: "#11111b", // --destructive-foreground

    // sequenceDiagram.
    actorBkg: "#313244",
    actorBorder: "#585b70",
    actorTextColor: "#cdd6f4",
    actorLineColor: "#6c7086", // overlay0
    signalColor: "#cdd6f4",
    signalTextColor: "#cdd6f4",
    labelBoxBkgColor: "#45475a",
    labelBoxBorderColor: "#585b70",
    labelTextColor: "#cdd6f4",
    loopTextColor: "#cdd6f4",
    activationBkgColor: "#45475a",
    activationBorderColor: "#585b70",
    sequenceNumberColor: "#11111b", // crust, on the mauve numbering circle

    // stateDiagram-v2.
    labelColor: "#cdd6f4",
    transitionColor: "#7f849c",
    transitionLabelColor: "#cdd6f4",
    stateBkg: "#313244",
    stateBorder: "#585b70",
    stateLabelColor: "#cdd6f4",
    altBackground: "#181825",
    compositeBackground: "#181825",
    compositeTitleBackground: "#313244",
    compositeBorder: "#45475a",
    innerEndBackground: "#585b70",
    specialStateColor: "#cdd6f4", // the start/end discs

    // erDiagram: the striped attribute rows.
    attributeBackgroundColorOdd: "#1e1e2e",
    attributeBackgroundColorEven: "#181825",
  },
  // C4 (AFK-2427) reads none of the theme's names: each element type has
  // its own pair of colours here, and its lines and boundaries are drawn in
  // a hardcoded #444444 that `globals.css` lifts beside the markers' rules.
  // Elements sit on `surface0` as nodes do; a system, which on a context
  // view is another afk product, is outlined blue; anything external drops
  // to `mantle` with an `overlay0` outline. A change's marks, green and
  // peach, are `UpdateElementStyle` lines a card adds (`architecture-views.ts`).
  c4: c4Colours(),
};

/** Every C4 element type's colours, from the Mocha palette. */
function c4Colours(): Record<string, string> {
  const inside = { bg: "#313244", border: "#585b70" }; // surface0, surface2
  const system = { bg: "#313244", border: "#89b4fa" }; // surface0, blue
  const outside = { bg: "#181825", border: "#6c7086" }; // mantle, overlay0: `--c4-outside` in globals.css
  const out: Record<string, string> = {};
  const set = (type: string, c: { bg: string; border: string }) => {
    out[`${type}_bg_color`] = c.bg;
    out[`${type}_border_color`] = c.border;
  };
  set("person", inside);
  set("external_person", outside);
  for (const kind of ["", "_db", "_queue"]) {
    set(`system${kind}`, system);
    set(`external_system${kind}`, outside);
    set(`container${kind}`, inside);
    set(`external_container${kind}`, outside);
    set(`component${kind}`, inside);
    set(`external_component${kind}`, outside);
  }
  return out;
}

/** How many draws are running with the screen's width lifted: Mermaid's C4 layout wraps a row at `screen.availWidth`, past the count a frame sets (AFK-14969). */
let unbounded = 0;

/**
 * Draws with `screen.availWidth` read as no limit, and puts the screen's own back once the last such draw ends.
 * The limit is the window's, so a C4 chart that draws in the same moment, a document's say, wraps past the
 * screen too; the only draws that overlap today are a frame's Before and After, drawn wide together.
 */
export async function withScreenUnbounded<T>(draw: () => Promise<T>): Promise<T> {
  if (unbounded++ === 0) Object.defineProperty(screen, "availWidth", { configurable: true, get: () => Number.MAX_SAFE_INTEGER });
  try {
    return await draw();
  } finally {
    if (--unbounded === 0) delete (screen as { availWidth?: number }).availWidth;
  }
}

/** A chart rendered to SVG, or its source until it draws and where Mermaid
 * refuses it. The source is exactly the `<code>` StreamingCodeRenderer gives,
 * inside react-markdown's own `<pre>`, so a reply landing goes from source
 * straight to diagram with no step between (AFK-765). */
export function MermaidDiagram({
  chart,
  className,
  onDrawn,
  wide = false,
}: {
  chart: string;
  className?: string;
  /** A C4 chart whose rows wrap at the count it sets alone, never at the screen's width (AFK-14969). */
  wide?: boolean;
  /** Called with the drawn SVG each time a chart is drawn, and again once a C4 chart drawn hidden is framed (`frameC4`), so a caller can make its parts act (AFK-2433) and size it by its frame (AFK-3548). */
  onDrawn?: (svg: SVGSVGElement) => void;
}) {
  const id = useId().replaceAll(":", "");
  const [svg, setSvg] = useState<string | null>(null);
  const drawn = useRef<HTMLDivElement>(null);
  const onDrawnRef = useRef(onDrawn);
  onDrawnRef.current = onDrawn;

  useEffect(() => {
    let cancelled = false;
    async function render() {
      try {
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize(MERMAID_CONFIG);
        const draw = () => mermaid.render(`mermaid-${id}`, chart);
        const { svg: rendered } = wide ? await withScreenUnbounded(draw) : await draw();
        if (!cancelled) setSvg(rendered);
      } catch {
        // Refused: it shows as its source.
        if (!cancelled) setSvg(null);
      }
    }
    render();
    return () => {
      cancelled = true;
    };
  }, [chart, id, wide]);

  useEffect(() => {
    const el = drawn.current?.querySelector("svg");
    if (!svg || !el) return;
    // A C4 drawing drawn in a hidden pane has no layout to frame it by
    // (AFK-3512), so it is framed once it is shown, when its size changes.
    const framed = frameC4(el);
    onDrawnRef.current?.(el);
    if (framed || el.getAttribute("aria-roledescription") !== "c4" || typeof ResizeObserver !== "function") return;
    const shown = new ResizeObserver(() => {
      if (!frameC4(el)) return;
      shown.disconnect();
      // Framed only now, so a caller sizing it by its frame hears again (AFK-3548).
      onDrawnRef.current?.(el);
    });
    shown.observe(el);
    return () => shown.disconnect();
  }, [svg]);

  if (!svg) return <code className={className}>{chart}</code>;
  return (
    <ScrollRegion
      ref={drawn}
      label="Diagram"
      className="mermaid-diagram my-3 overflow-x-auto [&_svg]:max-w-full [&_svg]:h-auto"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
