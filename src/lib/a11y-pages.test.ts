import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { A11Y_PLACES, inboxKeyPrefix, pageName, pagesOf, placesAt, undrawnOf } from "./a11y-check";
import { INBOX_KINDS, INBOX_LEADS, type A11yThings } from "./domain/delivery-chains";
import { ROLE_TAB } from "./domain/sessions";
import { REF_SECTIONS } from "./ref-sections";

import { MANAGER_PAGES, SCOPED_PAGES } from "./scope";

const NO_THINGS: A11yThings = { client: null, todo: null, session: null, design: null, designBoard: null, landing: null, doc: null, epic: null, card: null, attached: null, attachedTo: null, journey: null, exploration: null, kept: null, keptBy: null, unmanaged: null, team: null, inbox: {} };

/**
 * The accessibility check reads every place afk draws, or says why not
 * (AFK-2573): each page route under `src/app`, each value of a segment that
 * picks what a route draws, and each list a page keeps in its URL, against
 * `A11Y_PLACES`. So a page or list built after the table is read by default,
 * or passed over in writing.
 */

const APP = path.join(__dirname, "..", "app");
const COMPONENTS = path.join(__dirname, "..", "components");
const LIB = __dirname;

/** Every `page.tsx` under `src/app`, as its directory spells the route. */
function routeFiles(dir = APP): { route: string; source: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) return routeFiles(at);
    if (e.name !== "page.tsx") return [];
    return [{ route: `/${path.relative(APP, dir).split(path.sep).join("/")}`.replace(/\/$/, "") || "/", source: readFileSync(at, "utf8") }];
  });
}

const literals = (source: string, name: string) =>
  [...source.matchAll(new RegExp(`${name.replace(/[[\]]/g, "\\$&")} === "([\\w-]+)"`, "g"))].map((m) => m[1]);

/**
 * Each route and the segment values that pick what it draws: a `[page]`'s
 * pages, as its source compares them or takes them from a list, and a
 * `[[...level]]`'s levels, "" for none.
 */
function routesInSource(): string[] {
  return routeFiles().flatMap(({ route, source }) => {
    if (route.endsWith("/[page]")) {
      const pages = new Set(literals(source, "page"));
      if (source.includes("SCOPED_PAGES")) SCOPED_PAGES.forEach((p) => pages.add(p));
      if (source.includes("MANAGER_PAGES")) MANAGER_PAGES.forEach((p) => pages.add(p));
      if (source.includes("ROLE_TAB")) Object.values(ROLE_TAB).forEach((p) => pages.add(p));
      return [...pages].map((p) => `${route} at ${p}`);
    }
    // A ref's sections (AFK-3454), each a place of its own.
    if (route.endsWith("/[section]") && source.includes("isRefSection")) return REF_SECTIONS.map((p) => `${route} at ${p}`);
    if (route.endsWith("/[[...level]]")) return ["", ...literals(source, "level[0]")].map((l) => `${route} at ${l}`);
    return [route];
  });
}

/**
 * Each list a page keeps in its URL: a `useUrlState(key, fallback, values)`
 * with its values, written in the call or as a list the file names, as
 * `key=value`.
 */
function listsInSource(): string[] {
  const out = new Set<string>();
  for (const f of readdirSync(COMPONENTS).filter((f) => f.endsWith(".tsx") && !f.includes(".test."))) {
    const source = readFileSync(path.join(COMPONENTS, f), "utf8");
    for (const m of source.matchAll(/useUrlState(?:<[^>]*>)?\(\s*"(\w+)",\s*[^,()]+,\s*([^)]+?)\s*,?\s*\)/g)) {
      const [, key, values] = m;
      const named = /^[A-Z_]+$/.test(values.trim()) ? new RegExp(`const ${values.trim()} = \\[([^\\]]*)\\]`).exec(source)?.[1] : values;
      expect(named, `the values of ${f}'s ?${key}=`).toBeTruthy();
      for (const v of named!.matchAll(/"([\w-]+)"/g)) out.add(`${key}=${v[1]}`);
    }
  }
  return [...out];
}

const SELECTION = /useUrlState(?:<[^>]*>)?\(\s*(?:"(\w+)"|([A-Z_]+)),\s*null\s*\)/g;
const sourcesIn = (dir: string, ext: RegExp) =>
  readdirSync(dir)
    .filter((f) => ext.test(f) && !f.includes(".test."))
    .map((f) => ({ file: f, source: readFileSync(path.join(dir, f), "utf8") }));

/** A selection's key, written in the call or as a constant its file names. */
function keyOf(m: RegExpMatchArray, file: string, source: string): string {
  const key = m[1] ?? new RegExp(`const ${m[2]} = "(\\w+)"`).exec(source)?.[1];
  expect(key, `the key of ${file}'s ${m[2]}`).toBeTruthy();
  return key!;
}

/**
 * The hooks in `lib` that select through `useUrlState(key, null)` (AFK-2814),
 * by name with their key: each function there whose body makes that call, or
 * calls a hook that does. Found from the source, so `useDoc` is one and the
 * next such hook is too.
 */
function selectingHooks(lib: string): Map<string, string> {
  const fns = sourcesIn(lib, /\.tsx?$/).flatMap(({ file, source }) =>
    source.split(/\n(?=(?:export )?(?:async )?function )/).flatMap((body) => {
      const name = /^(?:export )?(?:async )?function (use\w+)/.exec(body)?.[1];
      return name && name !== "useUrlState" ? [{ name, body, file, source }] : [];
    }),
  );
  const hooks = new Map<string, string>();
  for (const f of fns) {
    const m = [...f.body.matchAll(SELECTION)][0];
    if (m) hooks.set(f.name, keyOf(m, f.file, f.source));
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of fns) {
      if (hooks.has(f.name)) continue;
      const via = [...hooks].find(([h]) => new RegExp(`\\b${h}\\(`).test(f.body));
      if (via) (hooks.set(f.name, via[1]), (grew = true));
    }
  }
  return hooks;
}

/**
 * Each pane a link opens by naming one thing (AFK-2794): a
 * `useUrlState(key, null)` in `components`, or a call there of a hook in
 * `lib` that makes one (AFK-2814), as `File.tsx?key`. A filter is found the
 * same way, so it is named too.
 */
function selectionsInSource(components = COMPONENTS, lib = LIB): string[] {
  const hooks = selectingHooks(lib);
  const out = new Set<string>();
  for (const { file, source } of sourcesIn(components, /\.tsx$/)) {
    for (const m of source.matchAll(SELECTION)) out.add(`${file}?${keyOf(m, file, source)}`);
    for (const [hook, key] of hooks) if (new RegExp(`\\b${hook}\\(`).test(source)) out.add(`${file}?${key}`);
  }
  return [...out];
}

const selectionsHere = () => [...new Set(A11Y_PLACES.filter((p) => p.from).map((p) => `${p.from}?${p.list!.split("=")[0]}`))];

const routesHere = () => A11Y_PLACES.filter((p) => !p.list).map((p) => (p.at === undefined ? p.route : `${p.route} at ${p.at}`));
const listsHere = () => A11Y_PLACES.filter((p) => !p.from && p.list?.includes("=")).map((p) => p.list!);

describe("what the accessibility check reads", () => {
  it("reads or names every page route and the pages a route draws", () => {
    const here = new Set(routesHere());
    expect(routesInSource().filter((r) => !here.has(r)), "read each in A11Y_PLACES, or name it there with why").toEqual([]);
  });

  it("names no route the source doesn't have", () => {
    const source = new Set(routesInSource());
    expect(routesHere().filter((r) => !source.has(r)), "take these out of A11Y_PLACES").toEqual([]);
  });

  it("reads or names every list a page keeps in its URL", () => {
    const here = new Set(listsHere());
    const source = listsInSource();
    expect(source).toEqual(expect.arrayContaining(["todos=closed", "explorations=done", "tab=history", "list=epics"]));
    expect(source.filter((l) => !here.has(l)), "read each in A11Y_PLACES, or name it there with why").toEqual([]);
  });

  it("names no list the source doesn't have", () => {
    const source = new Set(listsInSource());
    expect(listsHere().filter((l) => !source.has(l)), "take these out of A11Y_PLACES").toEqual([]);
  });

  it("reads or names every pane a link opens, and every filter", () => {
    const here = new Set(selectionsHere());
    const source = selectionsInSource();
    expect(source).toEqual(expect.arrayContaining(["InboxView.tsx?item", "SessionPane.tsx?session", "TodoBoard.tsx?epic", "AuditView.tsx?kind", "DocsView.tsx?doc", "SessionScreen.tsx?doc"]));
    expect(source.filter((s) => !here.has(s)), "read each in A11Y_PLACES, or name it there with why").toEqual([]);
  });

  it("finds a pane opened through a hook in src/lib, however deep, by the file that calls it (AFK-2814)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "a11y-pages-"));
    try {
      const lib = path.join(root, "lib");
      const components = path.join(root, "components");
      mkdirSync(lib);
      mkdirSync(components);
      writeFileSync(
        path.join(lib, "hooks.ts"),
        [
          "export function useUrlState(key: string, fallback: string | null) {}",
          'export function useZpane() {\n  const [id] = useUrlState("zpane", null);\n  return id;\n}',
          "export function useZwrap() {\n  return useZpane();\n}",
          'const ZKEY = "zconst";',
          "function useZconst() {\n  return useUrlState(ZKEY, null);\n}",
          'export function useZlist() {\n  return useUrlState("zlist", "a", ["a", "b"]);\n}',
        ].join("\n"),
      );
      writeFileSync(path.join(components, "ZHost.tsx"), "export function ZHost() {\n  const id = useZwrap();\n  useZlist();\n  return null;\n}\n");
      writeFileSync(path.join(components, "ZOther.tsx"), "export function ZOther() {\n  useZconst();\n  return null;\n}\n");
      writeFileSync(path.join(components, "ZNone.tsx"), "export function ZNone() {\n  return useZpanes();\n}\n");
      expect(selectionsInSource(components, lib).sort()).toEqual(["ZHost.tsx?zpane", "ZOther.tsx?zconst"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names no pane the source doesn't have", () => {
    const source = new Set(selectionsInSource());
    expect(selectionsHere().filter((s) => !source.has(s)), "take these out of A11Y_PLACES").toEqual([]);
  });

  it("reads an Inbox item of every kind, and a question's led by each card, each a place of its own (AFK-3532)", () => {
    const items = A11Y_PLACES.filter((p) => p.from === "InboxView.tsx" && "read" in p);
    expect(items.map((p) => p.list)).toEqual([...INBOX_KINDS.map((k) => `item=${k}`), ...INBOX_LEADS.map((l) => `item=question&lead=${l}`)]);
    const places = [...INBOX_KINDS, ...INBOX_LEADS];
    const inbox = Object.fromEntries(places.map((k) => [k, `${inboxKeyPrefix(k)}x:${k}`]));
    const pages = pagesOf("afk", { ...NO_THINGS, client: "dev-squad", inbox });
    const url = (k: string) => `/c/dev-squad/inbox?item=${encodeURIComponent(inbox[k])}${(INBOX_LEADS as readonly string[]).includes(k) ? `&lead=${k}` : ""}`;
    const names = places.map((k) => pageName(url(k)));
    expect(new Set(names).size).toBe(places.length);
    expect(names.every((n) => n.endsWith(" in the Inbox"))).toBe(true);
    expect(pages.filter((p) => p.includes("?item="))).toEqual(places.map(url));
    expect(pageName(url("command"))).toBe("a command in the Inbox");
    expect(pageName(url("issue"))).toBe("a public issue in the Inbox");
    expect(pageName(url("demo"))).toBe("a kick-off in the Inbox");
  });

  it("names each place once", () => {
    const keys = A11Y_PLACES.map((p) => `${p.route}|${p.at ?? ""}|${p.list ?? ""}|${p.from ?? ""}|${p.of ?? ""}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it("reads every place it says it reads, under the name it gives it", () => {
    const inbox = Object.fromEntries([...INBOX_KINDS, ...INBOX_LEADS].map((k) => [k, `${inboxKeyPrefix(k)}i-${k}`]));
    const things = {
      client: "dev-squad",
      todo: "AFK-1",
      session: "s-1",
      design: "d-1",
      designBoard: "screens/desk one.html",
      landing: "l-1",
      doc: "doc-1",
      epic: "AFK-2",
      card: "AFK-3",
      attached: "doc-2",
      attachedTo: "AFK-4",
      journey: "AFK-5",
      exploration: "s-2",
      kept: "doc-3",
      keptBy: "s-2",
      unmanaged: "fixture-api",
      team: "t-1",
    };
    const pages = pagesOf("afk", { ...things, inbox });
    for (const p of A11Y_PLACES) {
      if (!("read" in p)) continue;
      const url = p.read
        .replace("{slug}", "afk")
        .replace(/\{([\w.]+)\}/g, (_, k: string) =>
          k === "designBoard"
            ? things.designBoard.split("/").map(encodeURIComponent).join("/")
            : encodeURIComponent(k.startsWith("inbox.") ? inbox[k.slice(6)] : things[k as keyof typeof things]),
        );
      expect(pages).toContain(url);
      expect(pageName(url)).toBe(p.name.replace("{slug}", "afk").replace("{client}", "dev-squad"));
    }
    expect(new Set(pages).size).toBe(pages.length);
    // A board's file is a path: its address keeps the slash and encodes each segment (AFK-11930).
    expect(pages).toContain("/designs/d-1/boards/screens/desk%20one.html");
  });

  it("reads a ref's section pages below lg only, each named as one place whatever the ref (AFK-3454)", () => {
    expect(placesAt(["/todos/AFK-1/needs"]).map((p) => p.width)).toEqual([768, 390, 320]);
    expect(placesAt(["/todos/AFK-1"]).map((p) => p.width)).toEqual([1280, 1024, 768, 390, 320]);
    expect(pageName("/todos/AFK-2/description")).toBe(pageName("/todos/AFK-1/description"));
    expect(pageName("/todos/AFK-1/drawn-by")).toBe("a ref's drawn by");
  });

  it("passes over a page of one thing where the board holds none", () => {
    const pages = pagesOf("afk");
    expect(pages).not.toContain("/todos/");
    expect(pages.some((p) => p.startsWith("/sessions/") || p.startsWith("/c/") || p.includes("doc=") || p.includes("epic="))).toBe(false);
    expect(undrawnOf("afk").map((u) => u.name)).toEqual(expect.arrayContaining(["a question in the Inbox", "an epic in afk's Todos", "a card in Activity"]));
    expect(undrawnOf("afk", { ...NO_THINGS, client: "dev-squad" }).find((u) => u.name === "a held setting in the Inbox")?.why).toBe("the Inbox holds no open held setting afk reads");
    expect(undrawnOf("afk", { ...NO_THINGS, client: "dev-squad" }).find((u) => u.name === "a public issue in the Inbox")?.why).toBe("the Inbox holds no open public issue afk reads");
    expect(pages).toContain("/p/afk/ux-manager");
  });
});
