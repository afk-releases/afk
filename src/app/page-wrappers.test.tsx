// @vitest-environment jsdom
//
// No element that wraps a page's content carries a `:has()` (AFK-14901). The
// browser re-checks a `:has()` on an element against its whole subtree at
// every change inside it, so one on the shell around every page made each key
// in a long session's message box restyle the page: 5.5 ms a key at 76k
// elements, against 0.2 ms without it. A `group-has-…` or `peer-has-…` class
// sits on a small subtree of its own, and the print sheet's rules apply only
// on paper, so neither counts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "font-geist-sans" }),
  Geist_Mono: () => ({ variable: "font-geist-mono" }),
}));
// Who you are, as a hub signs you in: on a Mac it asks `id` and Tailscale.
vi.mock("@/lib/you", () => ({ whoYouAre: async () => ({ id: null, name: "Signed in", signIn: "Signed in", signOut: null }) }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  useParams: () => ({}),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

// The one layout under it, Todos at a product (AFK-833), draws its screen beside the page.
vi.mock("@/lib/scope-server", () => ({ productScope: async () => ({ scope: { kind: "product", id: "p1", slug: "fixture" } }) }));
vi.mock("@/lib/tab-title-server", () => ({ scopedPageMetadata: async () => ({}) }));
vi.mock("@/components/TodosScreen", () => ({ default: () => <section data-todos-screen="" /> }));

const { default: RootLayout } = await import("./layout");
const { default: TodosLayout } = await import("./p/[product]/todos/layout");

const PAGE = "data-the-page";

/** Every element the page's content sits inside, from the page's parent out to `<html>`, through Todos' layout. */
async function wrappers(): Promise<Element[]> {
  const todos = await TodosLayout({ children: <div {...{ [PAGE]: "" }} />, params: Promise.resolve({ product: "fixture" }) } as never);
  const tree = await RootLayout({ children: todos, params: Promise.resolve({}) } as never);
  const doc = new DOMParser().parseFromString(renderToStaticMarkup(tree), "text/html");
  const page = doc.querySelector(`[${PAGE}]`);
  if (!page) throw new Error("the layout drew no page");
  const out: Element[] = [];
  for (let at = page.parentElement; at; at = at.parentElement) out.push(at);
  return out;
}

/** A class with a `has-…` variant among its variants; `group-has-…` and `peer-has-…` name another element's subtree. */
function hasVariant(token: string): boolean {
  return token.split(":").slice(0, -1).some((v) => v.startsWith("has-"));
}

/**
 * The selectors of `css`'s rules that hold a `:has(`, outside any `@media
 * print` block. A scan of braces rather than a parser: globals.css is
 * Tailwind's source, whose `@theme`, `@apply` and `@custom-variant` a CSS
 * parser need not know.
 */
function hasRules(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  const walk = (from: number, to: number) => {
    let start = from;
    for (let i = from; i < to; i++) {
      const c = text[i];
      if (c === ";") start = i + 1;
      else if (c === "}") start = i + 1;
      else if (c === "{") {
        const prelude = text.slice(start, i).trim();
        let depth = 1;
        let j = i + 1;
        for (; j < to && depth > 0; j++) depth += text[j] === "{" ? 1 : text[j] === "}" ? -1 : 0;
        const printOnly = /^@media\b/.test(prelude) && /\bprint\b/.test(prelude) && !/\bscreen\b/.test(prelude);
        if (!printOnly) {
          if (prelude.includes(":has(") && !prelude.startsWith("@")) out.push(prelude);
          walk(i + 1, j - 1);
        }
        i = j - 1;
        start = j;
      }
    }
  };
  walk(0, text.length);
  return out;
}

describe("the elements around every page (AFK-14901)", () => {
  it("are the root layout's own, since Todos' layout draws its screen beside the page", async () => {
    const els = await wrappers();
    expect(els[0].getAttribute("data-slot")).toBe("sidebar-inset");
    expect(els[0].querySelector("[data-todos-screen]")).not.toBeNull();
    expect(els.at(-1)!.tagName).toBe("HTML");
  });

  it("carry no has- class", async () => {
    const carrying = (await wrappers()).flatMap((el) =>
      [...el.classList].filter(hasVariant).map((c) => `<${el.tagName.toLowerCase()} data-slot="${el.getAttribute("data-slot") ?? ""}"> ${c}`),
    );
    expect(carrying).toEqual([]);
  });

  it("match no :has() rule of globals.css outside print", async () => {
    const rules = hasRules(readFileSync(path.join(__dirname, "globals.css"), "utf8"));
    const els = await wrappers();
    const matched = rules.flatMap((rule) =>
      rule
        .split(",")
        .map((s) => s.trim())
        .filter((s) => els.some((el) => el.matches(s)))
        .map((s) => `${s}`),
    );
    expect(matched).toEqual([]);
  });

  it("reads a has- variant wherever it sits among a class's variants, but not a group's or a peer's", () => {
    expect(["has-data-[variant=inset]:bg-sidebar", "lg:has-[:focus-visible]:overflow-visible", "group-has-data-[x]:p-1", "peer-has-checked:p-1", "bg-has", "has-x"].map(hasVariant)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("reads a :has() rule anywhere but inside @media print", () => {
    const css = `
      /* body:has(.x) {} in a comment */
      .a:has(.b) { color: red; }
      @layer base { main:has(> .c), .d { margin: 0; } }
      @media (min-width: 1px) { div:has(.e) { padding: 0; } }
      @media print { body:has([data-print-doc]) * { display: none; } .f { x: y; } }
      @media screen, print { .g:has(.h) { color: blue; } }
      .plain { color: green; }
    `;
    expect(hasRules(css)).toEqual([".a:has(.b)", "main:has(> .c), .d", "div:has(.e)", ".g:has(.h)"]);
  });
});
