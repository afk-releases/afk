// @vitest-environment jsdom
//
// AFK-4625. On a hub, a command card on a visible page, folded or not, warms
// its person's terminal for its place with one POST /api/terminal
// { warm: true }. A hidden page warms nothing until it is shown, a page back
// after more than ten minutes away warms again, once, and on a Mac nothing is
// sent. Only a mounted card warms: an Inbox row or a stored card nobody has
// opened renders no CommandCard, and nothing else warms.

import { act, cleanup, render } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudOpen } from "./TerminalDrawer";
import type { Shell } from "./terminal-types";

type Listing = { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; cloud?: { state: "ready"; idleClosedAt: null }; opens?: CloudOpen[] };

const store = vi.hoisted(() => {
  let listing: Listing = { shells: [] };
  const subs = new Set<() => void>();
  return {
    get: () => listing,
    set: (next: Listing) => {
      listing = next;
      for (const s of subs) s();
    },
    subscribe: (cb: () => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
});

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: useSyncExternalStore(store.subscribe, store.get), refresh: async () => {} }),
}));
vi.mock("./TerminalDrawer", async (actual) => ({
  ...(await actual<typeof import("./TerminalDrawer")>()),
  useTerminalDrawer: () => ({ open: false, openShell: vi.fn(), followOpen: vi.fn() }),
}));

const { default: CommandCard } = await import("./CommandCard");
const { forgetWarmUps } = await import("@/lib/cloud-warm");

const input = {
  title: "Sign in to the fixture registry",
  why: "The push needs a token only you hold.",
  command: "docker login registry.example.com -u fixture",
  repo: "fixture-repo",
  productId: "fixture-product",
  ref: "FIX-1",
};

const onHub: Listing = { shells: [], hub: true, ownTerminal: true, cloud: { state: "ready", idleClosedAt: null } };

let posted: Record<string, unknown>[];
let visibility: "visible" | "hidden";

function setVisibility(next: "visible" | "hidden") {
  visibility = next;
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
}

function card(props: { folded?: boolean; requestId?: string; repo?: string } = {}) {
  return (
    <CommandCard
      requestId={props.requestId ?? "req-1"}
      input={{ ...input, ...(props.repo ? { repo: props.repo } : {}) }}
      folded={props.folded ?? false}
      onToggleFold={() => {}}
      onResolve={async () => "sent"}
    />
  );
}

beforeEach(() => {
  posted = [];
  forgetWarmUps();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  store.set(onHub);
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return Response.json({ warming: true }, { status: 202 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const warmUps = () => posted.filter((b) => b.warm === true);

describe("a command card warms its terminal (AFK-4625)", () => {
  it("sends one warm-up for its product and repo on mount while the page is visible", () => {
    render(card());
    expect(warmUps()).toEqual([{ productId: "fixture-product", repo: "fixture-repo", warm: true }]);
  });

  it("warms folded too", () => {
    render(card({ folded: true }));
    expect(warmUps()).toHaveLength(1);
  });

  it("sends one between two cards for the same place, and one for each other place", () => {
    render(
      <>
        {card({ requestId: "req-1" })}
        {card({ requestId: "req-2", folded: true })}
        {card({ requestId: "req-3", repo: "other-repo" })}
      </>,
    );
    expect(warmUps().map((b) => b.repo)).toEqual(["fixture-repo", "other-repo"]);
  });

  it("warms nothing on a hidden page, then once when it is shown", () => {
    visibility = "hidden";
    render(card());
    expect(warmUps()).toHaveLength(0);
    setVisibility("visible");
    expect(warmUps()).toHaveLength(1);
    setVisibility("hidden");
    setVisibility("visible");
    expect(warmUps()).toHaveLength(1);
  });

  it("warms again, once, when the page comes back after more than ten minutes away", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    render(card());
    expect(warmUps()).toHaveLength(1);
    setVisibility("hidden");
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    setVisibility("visible");
    expect(warmUps()).toHaveLength(1);
    setVisibility("hidden");
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);
    setVisibility("visible");
    expect(warmUps()).toHaveLength(2);
    setVisibility("visible");
    expect(warmUps()).toHaveLength(2);
  });

  it("sends nothing on a Mac, whose shells start at once", () => {
    store.set({ shells: [] });
    render(card());
    expect(posted).toHaveLength(0);
  });

  it("sends nothing until the terminal list has said this is a hub", () => {
    store.set(undefined as unknown as Listing);
    render(card());
    expect(posted).toHaveLength(0);
    act(() => store.set(onHub));
    expect(warmUps()).toHaveLength(1);
  });

  it("is a card's alone: only the session's card stack draws one, so an Inbox row or a stored card nobody opened warms nothing", () => {
    const dir = path.join(process.cwd(), "src");
    const users: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.(test|guard)\.tsx?$/.test(e.name)) {
          const text = readFileSync(p, "utf8");
          if (/from "@\/lib\/cloud-warm"|from "\.\/CommandCard"/.test(text)) users.push(path.relative(dir, p));
        }
      }
    };
    walk(dir);
    expect(users.sort()).toEqual(["components/CommandCard.tsx", "components/SessionPanel.tsx"]);
  });
});
