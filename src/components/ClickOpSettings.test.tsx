// @vitest-environment jsdom
//
// AFK-10224. A click op on afk's own Settings, as the click ops design's
// desk-settings board draws it: the effect, and who can use the key before
// and after, as afk's code words them; Changes and Undo; Approve alone, with
// no Do it myself. Approve votes, then this browser sends the one call to
// the Settings route itself, then presses Done.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Todo } from "@/lib/domain/todos";
import type { ClickOp, SettingsWords } from "@/lib/domain/click-ops";
import ClickOpPane from "./ClickOpPane";
import { expectAccessible } from "./test-a11y";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WORDS: SettingsWords = {
  effect: "The Do on AFK-6767 can use FIXTURE_KEY from afk's Credentials, as AFK-6702 already can.",
  diffLabel: "Who can use FIXTURE_KEY",
  rows: [
    { text: "AFK-6702", change: "kept" },
    { text: "AFK-6767", change: "added" },
  ],
  changes: "afk's Settings › Credentials › FIXTURE_KEY",
  undo: "Take AFK-6767 off the key's reach",
  step: "Press Approve on this click op: your browser makes the change on afk's Settings.",
};

const CLICK_OP: ClickOp = {
  effect: "words the filer never wrote",
  reach: "afk's Settings › Credentials › FIXTURE_KEY",
  undo: "Take AFK-6767 off the key's reach",
  platform: "afk Settings",
  account: "the approver",
  hosts: [],
  signIn: { kind: "none" },
  keeps: [],
  uses: [],
  approvers: "production",
  settings: { write: "key_reach", productId: "p1", credentialId: "k1", envVar: "FIXTURE_KEY", todos: ["AFK-6702", "AFK-6767"] },
  approved: null,
  hash: "0123456789abcdef",
};

function todo(o: Partial<ClickOp> = {}): Todo & { clickOp: ClickOp } {
  return {
    id: "id-AFK-10081",
    ref: "AFK-10081",
    productId: "p1",
    title: "Let FIXTURE_KEY reach AFK-6767",
    body: "",
    state: "open",
    outcome: null,
    hold: "ask",
    askSteps: [{ text: WORDS.step }],
    holdCheck: null,
    clickOp: { ...CLICK_OP, ...o },
  } as unknown as Todo & { clickOp: ClickOp };
}

function stubBoard(opts: { inGroup?: boolean; call?: number } = {}) {
  const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (String(url).endsWith("/click-op") && method === "GET") return json({ on: true, runs: [], settings: WORDS });
    if (String(url).startsWith("/api/gates")) {
      return json({
        group: "production",
        needed: 1,
        approvals: [],
        approvers: [{ id: "lee", name: "Lee Hart" }],
        hub: true,
        scope: "Fixture",
        you: { id: "me", name: "Jo Park", as: opts.inGroup === false ? null : { asRole: "Production approver", asSource: "a group" }, approved: false },
      });
    }
    if (String(url).endsWith("/approve")) return json({ ok: true, todo: { clickOp: { ...CLICK_OP, approved: { at: "2026-11-26T09:20:00.000Z", by: { id: "me", name: "Jo Park" } } } } });
    if (String(url).startsWith("/api/products/p1/credentials/k1")) return json(opts.call && opts.call >= 400 ? { error: "Only an Admin of the product changes its keys." } : { credentials: [] }, opts.call ?? 200);
    return json({});
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const Pane = ({ t }: { t: Todo & { clickOp: ClickOp } }) => (
  <ClickOpPane todo={t} steers busy={false} finding={null} onFinding={() => {}} onDone={() => {}} onCloseAnyway={() => {}} closing={false} />
);

describe("a click op on afk's own Settings (AFK-10224)", () => {
  it("leads with afk's words for the effect and who can use the key before and after, then Changes and Undo, with Approve alone", async () => {
    stubBoard();
    render(<Pane t={todo()} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    await waitFor(() => expect(facts.textContent).toContain(WORDS.effect));
    expect(facts.textContent).not.toContain("words the filer never wrote");
    const diff = screen.getByRole("group", { name: "Who can use FIXTURE_KEY, before and after" });
    expect(diff.textContent).toContain("AFK-6702");
    expect(screen.getByLabelText("added").parentElement!.textContent).toContain("AFK-6767");
    expect([...facts.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["Changes", "Undo"]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Approve"]);
    expect(screen.queryByRole("button", { name: "Do it myself" })).toBeNull();
    expect(document.body.textContent).toContain("Approve makes this one change on afk's Settings, from your browser. Nothing signs in.");
    await expectAccessible(document.body, "ClickOpSettings");
  });

  it("on Approve, votes, sends the one call from this browser to the Settings route, then presses Done", async () => {
    const fetch = stubBoard();
    render(<Pane t={todo()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u) === "/api/todos/id-AFK-10081")).toBe(true));
    const writes = fetch.mock.calls.filter(([u, init]) => (init?.method ?? "GET") !== "GET" && !String(u).startsWith("/api/terminal")).map(([u, init]) => [String(u), init!.method, init!.body]);
    expect(writes).toEqual([
      ["/api/todos/AFK-10081/approve", "POST", JSON.stringify({ hash: CLICK_OP.hash })],
      ["/api/products/p1/credentials/k1", "PATCH", JSON.stringify({ jobs: ["do"], todos: ["AFK-6702", "AFK-6767"] })],
      ["/api/todos/id-AFK-10081", "PATCH", JSON.stringify({ state: "closed", outcome: "done" })],
    ]);
  });

  it("leaves it approved where the route refuses the call, saying why, with Make the change to send it again", async () => {
    const fetch = stubBoard({ call: 403 });
    render(<Pane t={todo()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText(/Settings refused the change/)).toBeTruthy());
    expect(screen.getByText(/Only an Admin of the product changes its keys/)).toBeTruthy();
    expect(fetch.mock.calls.some(([u, init]) => String(u) === "/api/todos/id-AFK-10081" && init?.method === "PATCH")).toBe(false);
    await waitFor(() => expect(screen.getByRole("button", { name: "Make the change" })).toBeTruthy());
    expect(screen.getByRole("status").textContent).toContain("Approved by you");
  });

  it("says who it waits for in Approve's place where the reader isn't in the group", async () => {
    stubBoard({ inGroup: false });
    render(<Pane t={todo()} />);
    await waitFor(() => expect(screen.getByText("Waiting for a Production approver")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Do it myself" })).toBeNull();
  });
});

// AFK-11246: a press's failure reads beside Approve as role="alert", never the browser's alert(), and Making the change… stands until the click op's read lands.
describe("a Settings click op's presses until afk answers (AFK-11246)", () => {
  const approved = { at: "2026-11-26T09:20:00.000Z", by: { id: "me", name: "Jo Park" } };

  /** The board, with the writes that match `fails` never reaching afk. */
  function unreached(fails: (url: string, method: string) => boolean) {
    const ok = stubBoard();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => (fails(String(url), init?.method ?? "GET") ? Promise.reject(new TypeError("Load failed")) : ok(url, init))),
    );
  }

  it("says beside Make the change, as an alert, that the Settings call never reached afk", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    unreached((url) => url.startsWith("/api/products/p1/credentials/k1"));
    render(<Pane t={todo({ approved })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Make the change" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Settings refused the change: afk couldn't be reached.");
    expect(line.parentElement!.contains(screen.getByRole("group", { name: "What you can do with this click op" }))).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("says beside Make the change, as an alert, that the close after it never reached afk", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    unreached((url, method) => url === "/api/todos/id-AFK-10081" && method === "PATCH");
    render(<Pane t={todo({ approved })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Make the change" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't close it: afk couldn't be reached.");
    expect(alert).not.toHaveBeenCalled();
  });

  it("keeps Making the change… until the click op's read after it lands", async () => {
    const ok = stubBoard();
    let reads = 0;
    let land: () => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        // The first read of the click op answers; the one Make the change starts is held until the test lands it.
        const read = (init?.method ?? "GET") === "GET";
        const runsRead = read && String(url).endsWith("/click-op");
        if (runsRead && ++reads > 1) await new Promise<void>((r) => (land = r));
        return ok(url, init);
      }),
    );
    render(<Pane t={todo({ approved })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Make the change" }));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByRole("button", { name: "Making the change…" })).toBeTruthy();
    land();
    expect(await screen.findByRole("button", { name: "Make the change" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
