// @vitest-environment jsdom
//
// AFK-2804, Q8. What a todo waits on, with Lift, and what lifted it, read as
// accessible to axe.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";
import type { TodoAwait } from "@/lib/domain/todos";

// What a write answers: afk took it, unless a test holds it or says it never reached afk (AFK-11246).
let answer: () => Promise<unknown> = async () => ({ ok: true, status: 200, data: {} });
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  mutate: () => answer(),
}));

const { default: WaitLine } = await import("./WaitLine");

afterEach(cleanup);

describe("the wait line", () => {
  it("reads as accessible to axe waiting, with Lift, and lifted (Q8)", async () => {
    render(
      <>
        <WaitLine todo={{ id: "t1", productId: "p1", state: "open", awaits: { kind: "install", commit: "b42c2dd9f0" }, awaitLifted: null, awaitRecheckOn: "2026-11-02" }} />
        <WaitLine todo={{ id: "t2", productId: "p1", state: "open", awaits: { kind: "written", condition: "Acme's sandbox is open again" }, awaitLifted: null }} />
        <WaitLine todo={{ id: "t3", productId: "p1", state: "open", awaits: null, awaitLifted: "Lifted by the install carrying b42c2dd" }} />
      </>,
    );
    expect(screen.getByText(/Waits on An install carrying b42c2dd/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Lift" })).toHaveLength(2);
    // A ref past the line's end opens it to its whole length while it has keyboard focus (AFK-4366).
    const cut = screen.getByText(/Waits on Acme's sandbox/).closest("span.truncate")!;
    expect(cut.className).toContain("has-[:focus-visible]:whitespace-normal");
    // ...and stops clipping, so the focused ref keeps its ring whole at the edge.
    expect(cut.className).toContain("has-[:focus-visible]:overflow-visible");
    await expectAccessible(document.body, "WaitLine");
  });

  it("says an install wait the await sweep found nothing will lift can never lift, and none of its why (AFK-11130)", () => {
    const why = "cffafb18 is the id of a release build of afk, not an afk commit";
    render(<WaitLine todo={{ id: "t4", productId: "p1", state: "open", awaits: { kind: "install", commit: "cffafb18", impossible: why }, awaitLifted: null }} />);
    expect(screen.getByText("Waits on An install carrying cffafb1, which can never lift, since no install of afk will carry it")).toBeTruthy();
    expect(screen.queryByText(new RegExp(why))).toBeNull();
  });
});

// AFK-11832. The line's title says when afk lifts the wait: five minutes
// after the thing where its record is written as it happens, up to an hour
// where afk keeps the record by the hour, and by hand for a written condition.
describe("the wait line's title (AFK-11832)", () => {
  const AFTER = "2026-11-29T10:00:00.000Z";
  const FIVE = "Nothing starts it until this happens. afk checks every five minutes and lifts it then.";
  const HOUR = "Nothing starts it until this happens. afk records this by the hour, so the wait can lift up to an hour later.";
  const BY_HAND = "Nothing starts it until someone lifts this, once the condition is met.";
  const CASES: [string, TodoAwait, string][] = [
    ["an install", { kind: "install", commit: "b42c2dd9f0" }, FIVE],
    ["a check", { kind: "check", check: { kind: "credential", scope: "product", name: "GOOGLE_KEY" } }, FIVE],
    ["a delivery", { kind: "delivery", target: "hub", repo: "afk", commit: "b42c2dd9f0" }, FIVE],
    ["a serves occurrence", { kind: "occurrence", occurrence: { on: "serves", target: "hub", repo: "afk", commit: "b42c2dd9f0" }, after: AFTER }, HOUR],
    ["a route occurrence", { kind: "occurrence", occurrence: { on: "route", route: "/api/version" }, after: AFTER }, HOUR],
    ["an alert occurrence", { kind: "occurrence", occurrence: { on: "alert", source: "grafana" }, after: AFTER }, FIVE],
    ["a judgement occurrence", { kind: "occurrence", occurrence: { on: "judgement", target: "hub", state: "refused" }, after: AFTER }, FIVE],
    ["an export occurrence", { kind: "occurrence", occurrence: { on: "export" }, after: AFTER }, FIVE],
    ["a written condition", { kind: "written", condition: "Acme's sandbox is open again" }, BY_HAND],
  ];
  for (const [name, awaits, said] of CASES) {
    it(`says when ${name} lifts`, () => {
      const { container } = render(<WaitLine todo={{ id: "t1", productId: "p1", state: "open", awaits, awaitLifted: null }} />);
      expect(container.querySelector("p")!.getAttribute("title")).toBe(`${said} The Delivery lead asks the filer about it if nothing is moving it.`);
    });
  }
});

// AFK-11246. Lift reads Lifting… until afk answers, and a refusal reads
// under the line, never in alert().
describe("Lift (AFK-11246)", () => {
  const waiting = { id: "t1", productId: "p1", state: "open" as const, awaits: { kind: "written" as const, condition: "Acme's sandbox is open again" }, awaitLifted: null };
  afterEach(() => {
    answer = async () => ({ ok: true, status: 200, data: {} });
    vi.restoreAllMocks();
  });

  it("keeps Lifting… until afk answers", async () => {
    let answered = () => {};
    answer = () => new Promise((r) => (answered = () => r({ ok: true, status: 200, data: {} })));
    render(<WaitLine todo={waiting} />);
    fireEvent.click(screen.getByRole("button", { name: "Lift" }));
    expect(screen.getByRole("button", { name: "Lifting…" })).toBeTruthy();
    await act(async () => answered());
    expect(screen.getByRole("button", { name: "Lift" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why it failed under the line", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    render(<WaitLine todo={waiting} />);
    fireEvent.click(screen.getByRole("button", { name: "Lift" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not lift the wait: afk couldn't be reached.");
    expect(line.previousElementSibling?.textContent).toMatch(/^Waits on Acme's sandbox/);
    expect(screen.getByRole("button", { name: "Lift" })).toBeTruthy();
    expect(said).not.toHaveBeenCalled();
  });
});
