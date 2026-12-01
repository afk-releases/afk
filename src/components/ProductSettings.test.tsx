// @vitest-environment jsdom
//
// AFK-2665, Q8. A product's Settings drawn as a level, its cards unstubbed:
// its spend ceiling, credentials and Archive, beside its client's, read as
// accessible to axe. The cards with tests of their own draw as Loading here,
// since only the product's own detail answers. Its Auto mode card is retired
// with auto-mode entries (AFK-1010).

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductToolsPayload } from "@/lib/domain/delivery-chains";
import { productDetailUrl, type ProductDetail } from "@/lib/domain/route-contracts";
import { expectAccessible } from "./test-a11y";

const detail = {
  product: { id: "p1", name: "Fixture product", slug: "fixture-product", status: "active", clientId: "c1" },
  todoPrefix: { prefix: "FIX", source: "client", next: 12 },
  client: { id: "c1", name: "Fixture client", slug: "fixture-client", todoPrefix: "FIX", cellId: null },
  spendCeiling: { capUsd: 200, currentReadingUsd: 41.5, firedCount: 2 },
} as unknown as ProductDetail;

const call = {
  id: "c1",
  tool: "fixture-restart",
  step: "stg",
  state: "ok",
  detail: "app=web",
  exitCode: 0,
  startedAt: "2026-10-20T10:00:00.000Z",
  answered: false,
  who: "FIX-7 · Do",
  href: "/sessions/s7",
} as const;
const tools: ProductToolsPayload = {
  tools: [
    {
      name: "fixture-restart",
      description: "Restarts the web workload.",
      afk: null,
      command: "kubectl rollout restart deploy/web",
      workload: "web",
      args: [],
      steps: [{ step: "stg", jobs: ["Do"], credential: "/data/afk/delivery/fixture/stg-kube.json", unscoped: false, where: null }],
      lastCall: call,
    },
  ],
  calls: [call],
};

// The tools read as the hook answers it (AFK-8506): answered by default, or held, or failed.
const toolsRead = vi.hoisted(() => ({ answered: true, failure: null as string | null }));
// The read a press starts, held where a test sets it (AFK-11246).
const reread = vi.hoisted(() => ({ held: null as Promise<void> | null }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: (url: string) => ({
    data: url === productDetailUrl("p1") ? detail : url === "/api/products/p1/tools" && toolsRead.answered ? tools : null,
    failure: url === "/api/products/p1/tools" ? toolsRead.failure : null,
    missing: false,
    refresh: () => reread.held,
    setData: () => {},
  }),
  mutate: () => answer(),
}));

/** What a write answers: at once, unless a test holds it to see the press while it is out. */
let answer = async () => ({ ok: true, status: 200, data: {} });
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { default: ProductSettings } = await import("./ProductSettings");

afterEach(() => {
  cleanup();
  toolsRead.answered = true;
  toolsRead.failure = null;
});

describe("a product's Settings", () => {
  it("reads as accessible to axe with a spend ceiling set (Q8)", async () => {
    render(<ProductSettings productId="p1" />);
    expect(screen.getByText(/\$42 of \$200 in the last 7 days/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Auto mode" })).toBeNull();
    expect(screen.getByRole("button", { name: /Archive/ })).toBeTruthy();
    await expectAccessible(document.body, "ProductSettings");
  });

  it("draws Click-op platforms after Tools and before Allow-list, as row C1 gives (AFK-11817)", () => {
    const { container } = render(<ProductSettings productId="p1" />);
    const sections = [...container.querySelectorAll("[data-section]")].map((s) => s.getAttribute("data-section"));
    const from = sections.indexOf("Tools");
    expect(sections.slice(from, from + 3)).toEqual(["Tools", "Click-op platforms", "Allow-list"]);
  });

  it("says a tool's last call as one sentence, its caller a link among the words (AFK-3681)", async () => {
    render(<ProductSettings productId="p1" />);
    const line = screen.getByText(/^Last called by/);
    expect(line.textContent).toBe("Last called by FIX-7 · Do on stg Done");
    const caller = [...line.querySelectorAll("a")];
    expect(caller.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["FIX-7 · Do", "/sessions/s7"]]);
    // A link inline in its sentence is exempt from the 44pt floor; a flex item never is.
    expect(line.className.split(/\s+/)).not.toContain("flex");
    // A link among words is underlined at rest, not marked by its colour alone.
    expect(caller[0].className.split(/\s+/)).toContain("underline");
    await expectAccessible(document.body, "ProductSettings tools");
  });

  it("reads Archiving… and locks Archive until afk answers (AFK-4644)", async () => {
    let release = () => {};
    answer = () => new Promise((resolve) => (release = () => resolve({ ok: true, status: 200, data: {} })));
    render(<ProductSettings productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const pressed = await screen.findByRole("button", { name: "Archiving…" });
    expect(pressed.getAttribute("aria-disabled") ?? String((pressed as HTMLButtonElement).disabled)).toBe("true");
    await act(async () => release());
    expect(await screen.findByRole("button", { name: "Archive" })).toBeTruthy();
    answer = async () => ({ ok: true, status: 200, data: {} });
  });

  it("keeps Archiving… until the read after it has landed (AFK-11246)", async () => {
    let landed = () => {};
    reread.held = new Promise((r) => (landed = r));
    render(<ProductSettings productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(await screen.findByRole("button", { name: "Archiving…" })).toBeTruthy();
    // afk has answered; the read it started has not.
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Archiving…" })).toBeTruthy();
    await act(async () => landed());
    expect(await screen.findByRole("button", { name: "Archive" })).toBeTruthy();
    reread.held = null;
  });

  it("says why Archive failed on its card, never in alert() (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }) as never;
    render(<ProductSettings productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not archive it: afk couldn't be reached.");
    expect(line.closest("#archive")).toBeTruthy();
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
    answer = async () => ({ ok: true, status: 200, data: {} });
  });

  it("shows its id, which another client's Admin gives it a grant by (AFK-3787)", () => {
    render(<ProductSettings productId="p1" />);
    expect(screen.getByRole("heading", { name: "Product id" })).toBeTruthy();
    expect(screen.getByText("p1", { selector: "code" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy product id" })).toBeTruthy();
  });

  it("names the pressed Copy by the Copied it shows (AFK-4990)", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<ProductSettings productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy product id" }));
    const pressed = await screen.findByRole("button", { name: "Copied product id" });
    expect(pressed.textContent).toBe("Copied");
    expect(writeText).toHaveBeenCalledWith("p1");
  });
});

// AFK-11245: the spend ceiling's stepper is a press afk only records.
describe("a product's spend ceiling stepper", () => {
  const writes: { body: unknown; answer: (res?: object) => void }[] = [];
  afterEach(() => {
    writes.length = 0;
    detail.spendCeiling.capUsd = 200;
    answer = async () => ({ ok: true, status: 200, data: {} });
  });
  function hold() {
    answer = () => new Promise((resolve) => writes.push({ body: null, answer: (res) => resolve((res ?? { ok: true, status: 200, data: {} }) as never) }));
  }
  // Drawn twice, in the card's head below `sm` and beside its words above; both draw the one figure.
  const steppers = () => screen.getAllByRole("group", { name: "Fixture product's spend ceiling" });
  const raise = () => steppers()[1].querySelector('[aria-label="Raise the ceiling by $10"]') as HTMLButtonElement;

  it("draws the new ceiling and its caption at once, greys nothing and keeps focus while the write is out", () => {
    hold();
    render(<ProductSettings productId="p1" />);
    raise().focus();
    fireEvent.click(raise());
    expect(steppers().map((g) => g.textContent)).toEqual(["$210", "$210"]);
    expect(screen.getByText(/\$42 of \$210 in the last 7 days/)).toBeTruthy();
    expect(raise().disabled).toBe(false);
    expect(document.activeElement).toBe(raise());
  });

  it("draws a second press and sends it after the first, so afk ends on the ceiling shown", async () => {
    hold();
    render(<ProductSettings productId="p1" />);
    fireEvent.click(raise());
    fireEvent.click(raise());
    expect(steppers()[1].textContent).toBe("$220");
    expect(writes).toHaveLength(1);
    await act(async () => writes[0].answer());
    expect(writes).toHaveLength(2);
    await act(async () => writes[1].answer());
    expect(steppers()[1].textContent).toBe("$220");
  });

  it("keeps the drawn ceiling over a read that lands with the old one, while out and after afk answered", async () => {
    hold();
    const { rerender } = render(<ProductSettings productId="p1" />);
    fireEvent.click(raise());
    rerender(<ProductSettings productId="p1" />);
    expect(steppers()[1].textContent).toBe("$210");
    await act(async () => writes[0].answer());
    rerender(<ProductSettings productId="p1" />);
    expect(steppers()[1].textContent).toBe("$210");
  });

  it("goes back to the stored ceiling on a refusal, and says why in the card", async () => {
    hold();
    render(<ProductSettings productId="p1" />);
    fireEvent.click(raise());
    await act(async () => writes[0].answer({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }));
    expect(steppers()[1].textContent).toBe("$200");
    expect(screen.getByRole("alert").textContent).toBe("Couldn't change this product's spend ceiling: afk couldn't be reached.");
    await expectAccessible(document.body, "ProductSettings ceiling refused");
  });
});

// AFK-8506: the Tools card reads Loading… until /tools answers, never only its lead, and why once it fails.
describe("a product's Tools card before its read answers", () => {
  const card = () => document.getElementById("tools") as HTMLElement;

  it("reads Loading… and neither the tools nor None declared.", () => {
    toolsRead.answered = false;
    render(<ProductSettings productId="p1" />);
    expect(within(card()).getByText("Loading…")).toBeTruthy();
    expect(within(card()).queryByText("None declared.")).toBeNull();
  });

  it("says Tools couldn't be read once its first read failed", () => {
    toolsRead.answered = false;
    toolsRead.failure = "afk couldn't be reached.";
    render(<ProductSettings productId="p1" />);
    const line = within(card()).getByRole("status");
    expect(line.textContent).toBe("Tools couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
  });
});

/* AFK-9115: what the ceiling counts, in the Terms, and a path or command that wraps rather than runs past the card. */
describe("a product's Settings at a phone's width", () => {
  it("says the ceiling counts every model account's spend in the last 7 days", () => {
    render(<ProductSettings productId="p1" />);
    expect(screen.getByText(/What Fixture product may spend in the last 7 days, across every model account\./)).toBeTruthy();
    expect(screen.getByText(/\$42 of \$200 in the last 7 days/)).toBeTruthy();
    expect(screen.queryByText(/on Claude|rolling seven days/)).toBeNull();
  });

  it("wraps a tool's credential path and its command anywhere", () => {
    render(<ProductSettings productId="p1" />);
    const path = screen.getByText("/data/afk/delivery/fixture/stg-kube.json");
    expect(path.className.split(/\s+/)).toContain("wrap-anywhere");
    const command = screen.getByText("kubectl rollout restart deploy/web");
    expect(command.className.split(/\s+/)).toContain("wrap-anywhere");
  });
});
