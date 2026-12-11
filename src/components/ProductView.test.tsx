// @vitest-environment jsdom
//
// AFK-2052, Q8. A product's Overview with a product that has goals, two
// repos (one holding its pushes, with commits waiting), its three bands and
// its epics in flight drawn under the header, reads as accessible to
// axe.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type OverviewRead } from "@/lib/domain/delivery-chains";
import { type Product, type ProductRepo } from "@/lib/domain/products";
import { productDetailUrl, type ProductDetail } from "@/lib/domain/route-contracts";
import type { Scope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

const NOW = Date.now();

const repo = (name: string, over: Partial<ProductRepo> = {}): ProductRepo => ({
  id: `r-${name}`,
  productId: "p1",
  name,
  remoteUrl: `https://git.example/fixture/${name}.git`,
  autoPush: true,
  lander: false,
  toolchain: false,
  dco: false,
  public: false,
  releaseBranch: null,
  pushBranch: null,
  pullRequests: null,
  lastArchPassCommit: null,
  createdAt: "2026-10-01T08:00:00.000Z",
  archivedAt: null,
  localPath: `/workspace/fixture-shop/${name}`,
  cloned: true,
  ...over,
});

const product: Product = {
  managed: true,
  lastOperationsPassAt: null,
  lastOperationsPassPlaces: [],
  operationsPassIntervalDays: 28,
  demoCadenceIntervalDays: null,
  demoCadenceHour: null,
  lastDemoWakeAt: null,
  id: "p1",
  name: "Fixture shop",
  slug: "fixture-shop",
  clientId: "c1",
  ask: "A shop for the fixture client. Orders are paid for at the till.",
  icon: "",
  todoPrefix: "FIX",
  upkeepShare: 20,
  paceUsdPerDay: 30,
  defaultOwner: null,
  status: "active",
  createdAt: "2026-10-01T08:00:00.000Z",
  lastUxPassAt: null,
  lastArchPassAt: null,
  archPassIntervalDays: null,
  archPassIntervalCommits: null,
  uxPassIntervalDays: null,
  lastSecurityPassAt: null,
  securityPassIntervalDays: null,
  workspacePath: "/workspace/fixture-shop",
  repos: [repo("app"), repo("infra", { autoPush: false })],
  archivedRepos: [],
  workspaceReady: true,
  rolesOn: [],
};

// The page reads the product, its pushes waiting and its environment.
const detail = {
  product,
  unpushed: { infra: 2 },
  environment: null,
} as unknown as ProductDetail;

const read: OverviewRead = {
  scope: { kind: "product", id: "p1", name: "Fixture shop" },
  now: {
    needsYou: {
      count: 1,
      kinds: [{ kind: "question", count: 1 }],
      oldestAt: new Date(NOW - 3 * 3600_000).toISOString(),
      explorations: 0,
    },
    working: { sessions: 1, live: 1, cap: null, since: new Date(NOW - 41 * 60_000).toISOString() },
    ready: { count: 3, held: [], next: null, runOut: null },
    landedToday: { since: new Date(NOW).toISOString(), landings: 0, deliveries: 0, last: null },
  },
  week: {
    computedAt: new Date(NOW).toISOString(),
    mondays: ["a", "b", "c", "d", "e", "f"],
    handsOff: [0, 0, 0, 0, 10, 10].map((ended) => ({ ended, handsOff: 8 })),
    leadTime: [null, null, null, null, 3600_000 * 10, 3600_000 * 33].map((ms) => ({ ms, count: 4 })),
    startToClose: [null, null, null, null, 60_000 * 54, 60_000 * 64].map((ms) => ({ ms, count: 4 })),
    costPerDone: [null, null, null, null, 7.5, 7.1].map((usd) => ({ usd, count: 4 })),
    spend: null,
  },
  worthALook: [],
  below: { kind: "none" },
};

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => ({
    data: endpoint === productDetailUrl("p1") ? detail : endpoint.startsWith("/api/overview") ? read : null,
    missing: false,
    refresh: () => {},
  }),
  mutate: async () => null,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/p/fixture-shop",
}));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws what it is given.
vi.mock("./PageHeader", () => ({
  default: ({ title, lead, meta, actions }: { title: string; lead?: React.ReactNode; meta?: React.ReactNode; actions?: React.ReactNode }) => (
    <header>
      {lead}
      <h1>{title}</h1>
      {meta}
      {actions}
    </header>
  ),
}));
// The Releases card has a render test of its own.
vi.mock("./ReleasesCard", () => ({ default: () => null }));

const { default: ProductView } = await import("./ProductView");

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const scope: Extract<Scope, { kind: "product" }> = {
  kind: "product",
  id: "p1",
  slug: "fixture-shop",
  name: "Fixture shop",
  clientId: "c1",
  clientName: "Fixture client",
};

describe("a product's Overview", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<ProductView scope={scope} />);
    expect(screen.getByRole("heading", { name: "Fixture shop" })).toBeTruthy();
    expect(screen.getAllByText("infra").length).toBeGreaterThan(0);
    await expectAccessible(document.body, "ProductView");
  });

  it("reads pull requests into main on the chip of a repo that lands through them, and says so in its popover (AFK-10411)", async () => {
    const was = product.repos;
    product.repos = [repo("app", { pullRequests: { merge: "checks", method: "rebase" } })];
    try {
      render(<ProductView scope={scope} />);
      const chip = screen.getByTitle("How work lands in this repo");
      expect(chip.textContent).toBe("pull requests into main");
      fireEvent.click(chip);
      expect(await screen.findByText(/^Each landing on this repo opens a pull request on GitHub, and afk merges it by rebase once the repo's rules and every check on it pass, or adds it to main's merge queue where main needs one\. afk never pushes main here\.$/)).toBeTruthy();
      expect(screen.queryByText("Push when it lands")).toBeNull();
      await expectAccessible(document.body, "ProductView with pull requests");
    } finally {
      product.repos = was;
    }
  });

  it("lists the commits on main afk didn't land in the popover of a repo landing through pull requests, the newest five, or none (AFK-10413)", async () => {
    const was = product.repos;
    const wasNot = (detail as { notLanded?: unknown }).notLanded;
    product.repos = [repo("app", { pullRequests: { merge: "checks", method: "rebase" } }), repo("infra", { pullRequests: { merge: "checks", method: "rebase" } })];
    const at = "2026-11-20T10:00:00.000Z";
    (detail as { notLanded?: unknown }).notLanded = {
      app: {
        count: 7,
        newest: [
          { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", author: "Dave Doe <dave@acme.example>", committedAt: at, subject: "Hotfix the checkout by hand" },
          { sha: "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678", author: "Erin <erin@acme.example>", committedAt: at, subject: "Bump the version" },
        ],
      },
      infra: { count: 0, newest: [] },
    };
    try {
      render(<ProductView scope={scope} />);
      const [app, infra] = screen.getAllByTitle("How work lands in this repo");
      fireEvent.click(app);
      await screen.findByText("Commits on main afk didn't land: 7 in the last 30 days");
      const heading = screen.getByText("Commits on main afk didn't land: 7 in the last 30 days");
      const rows = [...heading.parentElement!.querySelectorAll("li")].map((li) => li.textContent);
      expect(rows).toEqual(["a1b2c3dDave DoeHotfix the checkout by hand", "b1b2c3dErinBump the version"]);
      await expectAccessible(document.body, "ProductView with commits afk didn't land");
      fireEvent.click(infra);
      expect(await screen.findByText("None in the last 30 days")).toBeTruthy();
    } finally {
      product.repos = was;
      (detail as { notLanded?: unknown }).notLanded = wasNot;
    }
  });

  it("says in the chip's popover when afk merges under rules and through auto-merge (AFK-10417)", async () => {
    const was = product.repos;
    try {
      for (const [merge, words] of [
        ["rules", "by rebase as soon as the repo's rules allow, whatever checks they don't require"],
        ["auto", "through GitHub's auto-merge, by rebase, once the repo's rules allow"],
      ] as const) {
        product.repos = [repo("app", { pullRequests: { merge, method: "rebase" } })];
        const { unmount } = render(<ProductView scope={scope} />);
        fireEvent.click(screen.getByTitle("How work lands in this repo"));
        expect(await screen.findByText(`Each landing on this repo opens a pull request on GitHub, and afk merges it ${words}, or adds it to main's merge queue where main needs one. afk never pushes main here.`)).toBeTruthy();
        unmount();
      }
    } finally {
      product.repos = was;
    }
  });

  it("names a repo's push branch on its chip in place of main (AFK-10294)", async () => {
    const was = product.repos;
    product.repos = [repo("app", { pushBranch: "afk/line" }), repo("infra", { autoPush: false, pushBranch: "afk/a-very-long-branch-name-for-the-chip" })];
    try {
      render(<ProductView scope={scope} />);
      const chips = screen.getAllByTitle("How work lands in this repo").map((b) => b.textContent);
      expect(chips).toEqual(["direct to afk/line", "direct to afk/a-very-long-branch-name-for-the-chip · held"]);
      await expectAccessible(document.body, "ProductView with push branches");
    } finally {
      product.repos = was;
    }
  });
});
