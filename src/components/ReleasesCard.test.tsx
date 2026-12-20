// @vitest-environment jsdom
//
// AFK-1661. Overview's Releases card: a line per thing released, how far it
// has got and what is on its way, peach where it waits on you, two or more
// quiet rows past what a group shows folded into one line, and no buttons.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReleaseRow, ReleasesPayload, ReleasesWaiting } from "@/lib/domain/releases";
import { expectAccessible } from "./test-a11y";
import { aheadWords } from "@/lib/moment-words";

/** When afk reads a failed first reading again: a minute from now, as `KEPT_FAILED_MS` sets it. */
const RETRY_AT = new Date(Date.now() + 60_000).toISOString();

const page: { payload: ReleasesPayload | ReleasesWaiting | null } = { payload: null };
vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: page.payload, refresh: () => {} }) }));

const { default: ReleasesCard } = await import("./ReleasesCard");

afterEach(cleanup);

const cell = (version: string | null) => ({ version, commit: !!version, at: null, line: null, empty: version ? null : "Not here yet", building: null });
/** A row's places as it names them: the workshop, then its own target. */
const places = (to: string) => ["Workshop", to].map((name) => ({ name, target: name === "Workshop" ? null : to, carries: { by: "commit" as const, repo: "afk-deploy" } }));
const quiet = (key: string, name: string, to = key): ReleaseRow => ({
  key,
  name,
  line: null,
  repo: "afk-deploy",
  chain: null,
  takes: ["afk-deploy"],
  places: places(to),
  cells: [cell("d317b20aaaa"), cell("9425fe5aaaa")],
  moves: [{ version: null, commit: false, gates: [], quiet: "nothing new", reason: null, deliveryId: null }],
  waitsOnYou: false,
  onTheWay: false,
});

const payload: ReleasesPayload = {
  productId: "afk",
  productName: "afk",
  source: "chains",
  placed: true,
  environmentError: null,
  serves: [],
  groups: [
    {
      key: "release",
      heading: "afk's release",
      places: [
        { key: "workshop", label: "Workshop", line: "", health: "healthy", url: null },
        { key: "hub", label: "hub", line: "", health: "healthy", url: null },
      ],
      rows: [
        {
          key: "afk",
          name: "afk",
          line: null,
          repo: "afk",
          chain: null,
          takes: ["afk"],
          places: [
            { name: "Workshop", target: null, carries: { by: "commit", repo: "afk" } },
            { name: "hub", target: "hub", carries: { by: "commit", repo: "afk" } },
          ],
          cells: [cell("d7b2a2eaaaa"), cell("824e406aaaa")],
          moves: [{ version: "d7b2a2eaaaa", commit: true, gates: [{ key: "built", label: "built", mark: "under-way" }], quiet: null, reason: null, deliveryId: null }],
          waitsOnYou: false,
          onTheWay: true,
        },
      ],
    },
    {
      key: "install",
      heading: "afk's installation",
      places: [
        { key: "workshop", label: "Workshop", line: "", health: null, url: null },
        { key: "step:0", label: "Target", line: "", health: null, url: null },
      ],
      rows: [
        {
          ...quiet("fence", "Dev Squad's cell fence", "devsquad-cell-fence"),
          moves: [{ version: "d317b20aaaa", commit: true, gates: [{ key: "card", label: "your approval", mark: "you", card: "questions:t1", approval: "stored" }], quiet: null, reason: null, deliveryId: "d1" }],
          waitsOnYou: true,
          onTheWay: true,
        },
        quiet("bundle", "hub-bundle"),
        quiet("infra", "hub-infra"),
        quiet("fixture", "Fixture's cell fence"),
      ],
    },
  ],
};

describe("Overview's Releases card", () => {
  it("says it couldn't be read where the first reading failed, and when afk reads it again, never that it is still being read (AFK-8806)", () => {
    page.payload = { unread: true, productId: "afk", productName: "afk", retryAt: RETRY_AT };
    render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.getByText(`Releases couldn't be read. afk reads it again at ${aheadWords(RETRY_AT)}, and it shows here once it's in.`)).toBeTruthy();
    expect(screen.queryByText(/still being read/)).toBeNull();
  });

  it("says Releases is still being read after a boot, and draws its lines once the reading is in (AFK-5438)", () => {
    page.payload = { reading: true, productId: "afk", productName: "afk" };
    const { rerender } = render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.getByText("Releases is still being read. It shows here once it's in.")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();

    page.payload = payload;
    rerender(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.queryByText(/still being read/)).toBeNull();
    expect(screen.getByText("hub at 824e406 · d7b2a2e on its way to hub")).toBeTruthy();
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    page.payload = payload;
    render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    await expectAccessible(document.body, "ReleasesCard");
  });

  it("says where each thing has got, links a wait to its card, folds the quiet rest, and has no buttons", () => {
    page.payload = payload;
    render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.getByText("hub at 824e406 · d7b2a2e on its way to hub")).toBeTruthy();
    // Under "Target", a row names its own target (AFK-2012).
    expect(screen.getByText("devsquad-cell-fence at 9425fe5 · d317b20 on its way to devsquad-cell-fence")).toBeTruthy();
    expect(screen.queryByText(/^Target$/)).toBeNull();
    expect(screen.getByText("on its way")).toBeTruthy();
    const toCard = screen.getByRole("link", { name: "waits on your approval" });
    expect(toCard.getAttribute("href")).toBe("/inbox?item=questions%3At1");
    // 44pt below lg, claiming only the padding its row has (AFK-2354).
    expect(toCard.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-h-11", "-my-2", "group-first:mt-0", "lg:my-0", "lg:min-h-0"]));
    // A row's name is 44pt below lg the same way, its words truncating inside it (AFK-6858).
    const name = screen.getByRole("link", { name: "afk" });
    expect(name.className.split(/\s+/)).toEqual(expect.arrayContaining(["flex", "min-h-11", "min-w-0", "-my-2", "group-first:mt-0", "lg:my-0", "lg:min-h-0"]));
    expect(name.firstElementChild?.className).toBe("truncate");
    expect(screen.getByText("3 more")).toBeTruthy();
    expect(screen.getByText("hub-bundle, hub-infra and Fixture's cell fence")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open Releases/ }).getAttribute("href")).toBe("/p/afk/releases");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells a reader who isn't a Production approver the Delivery waits on the group, in the on-its-way colour (AFK-14586)", () => {
    // As the route's cut words it for them (`releasesSeenBy`): the gate the group's and under way, the row waiting on nobody here.
    const fence = payload.groups[1].rows[0];
    const theirs: ReleaseRow = {
      ...fence,
      moves: [{ ...fence.moves[0], gates: [{ key: "card", label: "the Production approvers' approval", mark: "under-way", card: "questions:t1", approval: "stored" }] }],
      waitsOnYou: false,
    };
    page.payload = { ...payload, groups: [payload.groups[0], { ...payload.groups[1], rows: [theirs, ...payload.groups[1].rows.slice(1)] }] };
    const { container } = render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.queryByText("waits on your approval")).toBeNull();
    const toCard = screen.getByRole("link", { name: "waits on the Production approvers" });
    expect(toCard.getAttribute("href")).toBe("/inbox?item=questions%3At1");
    expect(toCard.className.split(/\s+/)).toEqual(expect.arrayContaining(["text-info", "min-h-11", "-my-2", "lg:my-0", "lg:min-h-0"]));
    // Its dot is on its way's, never the warning; the row still shows among those that move.
    expect(container.querySelector(".bg-warning")).toBeNull();
    expect(screen.getByText("devsquad-cell-fence at 9425fe5 · d317b20 on its way to devsquad-cell-fence")).toBeTruthy();
  });

  it("links a move to the release it runs where that is another repo's commit, else to its own version (AFK-12799)", () => {
    const hub: ReleaseRow = {
      ...quiet("chain:hub", "hub"),
      chain: "hub",
      cells: [cell("5e1a90caaaa"), cell("9425fe5aaaa")],
      moves: [{ version: "5e1a90caaaa", commit: true, gates: [], quiet: null, reason: null, deliveryId: "d2", runs: "a4f0c11bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }],
      onTheWay: true,
    };
    page.payload = { ...payload, groups: [{ ...payload.groups[1], rows: [payload.groups[1].rows[0], hub] }] };
    render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.getByRole("link", { name: "hub" }).getAttribute("href")).toBe("/p/afk/releases?v=a4f0c11bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(screen.getByRole("link", { name: payload.groups[1].rows[0].name }).getAttribute("href")).toBe("/p/afk/releases?v=d317b20aaaa");
  });

  it("shows a quiet group's first row before folding the rest", () => {
    page.payload = { ...payload, groups: [{ ...payload.groups[1], rows: payload.groups[1].rows.slice(1).concat(quiet("web", "web")) }] };
    render(<ReleasesCard scope={{ kind: "product", id: "afk", slug: "afk", name: "afk" } as never} productId="afk" />);
    expect(screen.getByText("hub-bundle")).toBeTruthy();
    expect(screen.getByText("3 more")).toBeTruthy();
    expect(screen.getByText("hub-infra, Fixture's cell fence and web")).toBeTruthy();
  });
});
