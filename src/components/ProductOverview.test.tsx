// @vitest-environment jsdom
//
// AFK-1307. The Overview's goals edit on a click, as a todo's body does, but
// a link in them still navigates and an external image's Load button loads.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import type { RepoLandingSummary } from "@/lib/domain/releases";
import { mutate } from "@/lib/client-data";
import { AskCard, RepoBlock } from "./ProductOverview";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

// Answers as useDetail does: data null until the first answer (AFK-8506).
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  mutate: vi.fn(async () => ({})),
  useDelayed: () => true,
  useDetail: () => ({ data: null, failure: null, missing: false, refresh: async () => {}, setData: () => {} }),
}));

afterEach(cleanup);

const product = {
  id: "p1",
  ask: "Ship it. See [the spec](https://spec.example/doc).\n\n![plan](https://img.example/plan.png)",
} as Product;

function card() {
  render(<AskCard product={product} onChanged={() => {}} />);
}

const editing = () => screen.queryByRole("textbox") !== null;

describe("AskCard", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    card();
    await expectAccessible(document.body, "ProductOverview");
  });

  it("edits on a click on the prose", () => {
    card();
    fireEvent.click(screen.getByText(/Ship it/));
    expect(editing()).toBe(true);
  });

  it("leaves a link its own click", () => {
    card();
    fireEvent.click(screen.getByRole("link", { name: "the spec" }));
    expect(editing()).toBe(false);
  });

  it("loads an external image rather than editing", () => {
    card();
    fireEvent.click(screen.getByText(/Load image from/));
    expect(editing()).toBe(false);
    expect(screen.getByAltText("plan").getAttribute("src")).toBe("https://img.example/plan.png");
  });
});

// AFK-2771: the goals and Push are an Admin's of the product, as PATCH /api/products/[id] and …/repos/push say.
describe("the product's own writes by role", () => {
  const as = (role: "viewer" | "member" | "admin") => ({ all: null, clients: {}, products: { p1: role } });
  const repo = { name: "fixture", remoteUrl: "https://git.example/fixture.git", cloned: true, autoPush: false } as never;
  function draw(role: "viewer" | "member" | "admin") {
    render(
      <SightProvider sight={as(role)}>
        <AskCard product={product} onChanged={() => {}} />
        <RepoBlock productId="p1" repo={repo} landing={null} unpushed={2} first onChanged={() => {}} />
      </SightProvider>,
    );
  }

  it("lets the product's Admin edit the goals and push", () => {
    draw("admin");
    expect(screen.getByRole("button", { name: "Push" })).toBeTruthy();
    fireEvent.click(screen.getByText(/Ship it/));
    expect(editing()).toBe(true);
  });

  it.each(["viewer", "member"] as const)("shows a %s the goals and the unpushed count, with nothing to press", (role) => {
    draw(role);
    expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
    fireEvent.click(screen.getByText(/Ship it/));
    expect(editing()).toBe(false);
  });
});

// AFK-8506: a repo's landing line is drawn only while a landing holds, so until the environments
// read answers it reads Loading… in its place, and the shared line once that read failed.
describe("a repo's landing line before its read answers", () => {
  const repo = { name: "fixture", remoteUrl: "https://git.example/fixture.git", cloned: true, autoPush: false } as never;
  const landing = { state: "failed", at: new Date().toISOString(), checks: [] } as unknown as RepoLandingSummary;
  function draw(props: { landing: RepoLandingSummary | null; landingRead?: { failure: string | null } }) {
    render(<RepoBlock productId="p1" repo={repo} unpushed={undefined} first onChanged={() => {}} {...props} />);
  }

  it("reads Loading… while the read is out, and no landing's word", () => {
    draw({ landing: null, landingRead: { failure: null } });
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/landing failed|landed|declined/)).toBeNull();
  });

  it("reads the shared line once the read failed", () => {
    draw({ landing: null, landingRead: { failure: "afk couldn't be reached." } });
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("The last landing couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("draws nothing in its place once the read answered with no landing, and the landing when there is one", () => {
    draw({ landing: null });
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    cleanup();
    draw({ landing });
    expect(screen.getByRole("button", { name: "landing failed" })).toBeTruthy();
  });
});

// AFK-11246. Saving… and Pushing… stand until the read each press starts has
// landed, and a refusal reads on the card, never in the browser's alert().
describe("the goals' and Push's presses", () => {
  const admin = { all: null, clients: {}, products: { p1: "admin" as const } };
  const repo = { name: "fixture", remoteUrl: "https://git.example/fixture.git", cloned: true, autoPush: false } as never;
  const unreached = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } as const;
  const took = { ok: true, status: 200, data: {} } as const;
  const held = () => {
    let landed!: () => void;
    const onChanged = vi.fn(() => new Promise<void>((r) => (landed = r)));
    return { onChanged, land: () => landed() };
  };
  function goals(onChanged: () => unknown) {
    render(
      <SightProvider sight={admin}>
        <AskCard product={product} onChanged={onChanged} />
      </SightProvider>,
    );
    fireEvent.click(screen.getByText(/Ship it/));
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Ship it sooner." } });
    fireEvent.blur(box);
  }
  function pushed(onChanged: () => unknown) {
    render(
      <SightProvider sight={admin}>
        <RepoBlock productId="p1" repo={repo} landing={null} unpushed={2} first onChanged={onChanged} />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Push" }));
  }
  afterEach(() => vi.restoreAllMocks());

  it("reads the goals' refusal on the card", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.mocked(mutate).mockResolvedValueOnce(unreached);
    goals(() => {});
    expect((await screen.findByRole("alert")).textContent).toBe("Could not save the goals: afk couldn't be reached.");
    expect(alert).not.toHaveBeenCalled();
  });

  it("keeps Saving… until the read after the goals has landed", async () => {
    vi.mocked(mutate).mockResolvedValueOnce(took);
    const read = held();
    goals(read.onChanged);
    await vi.waitFor(() => expect(read.onChanged).toHaveBeenCalled());
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    await act(async () => read.land());
    expect(screen.queryByText("Saving…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads Push's refusal under the repo's line", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.mocked(mutate).mockResolvedValueOnce(unreached);
    pushed(() => {});
    expect((await screen.findByRole("alert")).textContent).toBe("Could not push fixture: afk couldn't be reached.");
    expect(screen.getByRole("button", { name: "Push" })).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
  });

  it("keeps Pushing… until the read after the push has landed", async () => {
    vi.mocked(mutate).mockResolvedValueOnce(took);
    const read = held();
    pushed(read.onChanged);
    await vi.waitFor(() => expect(read.onChanged).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Pushing…" })).toBeTruthy();
    await act(async () => read.land());
    expect(screen.getByRole("button", { name: "Push" })).toBeTruthy();
  });
});
