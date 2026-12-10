// @vitest-environment jsdom
//
// AFK-7227 (design 2a3b018a, boards 2 to 5). A notice's pane: the diff whole,
// afk's judge's line, the Security lead's why, and Undo…, which opens in place
// with a reason, Undo the change and Cancel. Undone, it ends on the settled
// line; once the standard changed again in its lines, no Undo shows, nor to
// anyone outside the product's Policy approvers (AFK-7550). Each
// state reads as accessible to axe (Q8).

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AmendmentDetail, LeanInboxItem } from "@/lib/domain/activity";
import { expectAccessible } from "./test-a11y";

const LAURENCE = { id: "p-laurence", name: "Laurence Hartgill" };
const detail = (undo: "available" | "gone" | "undone", by: { id: string; name: string } | null = null, approvers = [LAURENCE]): AmendmentDetail => ({
  id: "n1",
  document: "security_lead",
  oldString: "- **The M5's Mac agent** may read the login Keychain.\n- **The M5's launchd jobs** may restart afk's server.\n",
  newString: "",
  replaceAll: false,
  why: "Both exceptions covered the Mac agent on the M5, which stopped serving the board on 9 Nov.",
  held: [],
  notice: { at: "2026-11-15T14:52:00.000Z", judged: "It retires two exceptions.", undo, approvers, ...(undo === "undone" ? { undone: { at: "2026-11-15T15:04:00.000Z", by } } : {}) },
});

let shown = detail("available");
let mayUndo = true;
const sent: { url: string; body: unknown }[] = [];
let answer: { ok: boolean; status: number; data: object; line?: string } = { ok: true, status: 200, data: {} };

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: shown, missing: false, refresh: () => Promise.resolve() }),
}));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "p-laurence", name: "Laurence Hartgill" }) }));
vi.mock("./useWrite", () => ({
  useWrite: (_method: string, url: string) =>
    mayUndo
      ? async (opts: { body?: unknown } = {}) => {
          sent.push({ url, body: opts.body });
          return answer;
        }
      : null,
}));

afterEach(() => {
  cleanup();
  shown = detail("available");
  mayUndo = true;
  sent.length = 0;
  answer = { ok: true, status: 200, data: {} };
});

const { NoticePane } = await import("./NoticePane");
const item = {
  key: "stay:s1",
  kind: "amendment",
  ref: "AFK-9",
  title: "Known exceptions: the M5's two exceptions are retired",
  product: { id: "p1", name: "afk" },
  from: { lead: "afk security lead", trail: null },
  subject: "Security standard narrowed",
  notice: { id: "n1" },
} as unknown as LeanInboxItem;

describe("a notice's pane", () => {
  it("draws the diff whole, the judge's line, the why and Undo… (board 2)", async () => {
    render(<NoticePane item={item} onActed={() => {}} />);
    const text = document.body.textContent!;
    expect(text).toContain("Notice · Security standard narrowed");
    expect(text).toContain("Known exceptions: the M5's two exceptions are retired");
    expect(text).toContain("written by the Security lead");
    expect(text).toContain("- **The M5's launchd jobs** may restart afk's server.");
    expect(text).toMatch(/Written into the Security standard at \d\d:\d\d\. afk's judge found that it only narrows what the standard allows\./);
    expect(text).toContain("which stopped serving the board on 9 Nov.");
    expect(screen.getByRole("button", { name: "Undo…" })).toBeTruthy();
    await expectAccessible(document.body, "NoticePane");
  });

  it("opens Undo… in place with a reason, and sends it with Undo the change (board 3)", async () => {
    const acted = vi.fn();
    render(<NoticePane item={item} onActed={acted} />);
    fireEvent.click(screen.getByRole("button", { name: "Undo…" }));
    const why = screen.getByLabelText("Why undo it? The Security lead hears your reason.");
    expect(document.body.textContent).toContain("Undo writes the two lines back into the Security standard, and the Security lead judges by them again.");
    expect((screen.getByRole("button", { name: "Undo the change" }) as HTMLButtonElement).disabled).toBe(true);
    await expectAccessible(document.body, "NoticePane undo");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Undo the change" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo…" }));
    fireEvent.change(screen.getByLabelText("Why undo it? The Security lead hears your reason."), { target: { value: "The rehearsal Mac still runs the agent until Friday." } });
    expect(why).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo the change" }));
    await act(async () => {});
    expect(sent).toEqual([{ url: "/api/products/p1/amendments/n1", body: { outcome: "undone", note: "The rehearsal Mac still runs the agent until Friday." } }]);
    expect(acted).toHaveBeenCalled();
  });

  it("reads a refused Undo under its press, in the open Undo…, as an alert, never the browser's (AFK-11246)", async () => {
    answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const acted = vi.fn();
    render(<NoticePane item={item} onActed={acted} />);
    fireEvent.click(screen.getByRole("button", { name: "Undo…" }));
    fireEvent.change(screen.getByLabelText("Why undo it? The Security lead hears your reason."), { target: { value: "Still needed." } });
    const press = screen.getByRole("button", { name: "Undo the change" });
    fireEvent.click(press);
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      underPress: !!(press.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING),
      stillOpen: !!screen.queryByRole("button", { name: "Undo the change" }),
      acted: acted.mock.calls.length,
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't undo it just now: try again.", underPress: true, stillOpen: true, acted: 0, alerted: 0 });
    alerted.mockRestore();
  });

  it("ends on the settled line once you undid it, with the byline naming you (board 4)", async () => {
    shown = detail("undone", { id: "p-laurence", name: "Laurence Hartgill" });
    render(<NoticePane item={item} onActed={() => {}} />);
    const text = document.body.textContent!;
    expect(text).toMatch(/undone by you · \d\d:\d\d/);
    expect(text).toMatch(/You undid it at \d\d:\d\d\. The Security standard reads as it did before, and the Security lead has your reason\./);
    expect(screen.queryByRole("button", { name: "Undo…" })).toBeNull();
    await expectAccessible(document.body, "NoticePane undone");
  });

  it("names whoever else undid it", () => {
    shown = detail("undone", { id: "p-sam", name: "Sam Okafor" });
    render(<NoticePane item={item} onActed={() => {}} />);
    expect(document.body.textContent).toMatch(/Sam Okafor undid it at \d\d:\d\d\. .* the Security lead has their reason\./);
  });

  it("shows no Undo once the standard changed again in its lines, nor to someone who can't undo it", () => {
    shown = detail("gone");
    render(<NoticePane item={item} onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: "Undo…" })).toBeNull();
    cleanup();
    shown = detail("available");
    mayUndo = false;
    render(<NoticePane item={item} onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: "Undo…" })).toBeNull();
    expect(document.body.textContent).toContain("An Admin of afk can undo it.");
  });

  it("hides Undo from an Admin outside the product's Policy approvers, saying who may (AFK-7550)", async () => {
    shown = detail("available", null, [{ id: "p-sam", name: "Sam Okafor" }]);
    render(<NoticePane item={item} onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: "Undo…" })).toBeNull();
    expect(document.body.textContent).toContain("Only a Policy approver of afk can undo it.");
    await expectAccessible(document.body, "NoticePane not an approver");
  });
});

// AFK-13648: an Ops policy notice names the policy and the ops manager wherever a Security standard one names the standard and its lead.
describe("an Ops policy notice's pane", () => {
  const ops = { ...item, from: { lead: "afk ops manager", trail: null }, subject: "Ops policy narrowed", title: "Require a release build in staging's soak" } as unknown as LeanInboxItem;

  it("names the Ops policy and the ops manager, and Undo… says who hears the reason", async () => {
    shown = { ...detail("available"), document: "ops_manager", oldString: "soak: stg-hub 2h", newString: "soak: stg-hub 2h, build" };
    render(<NoticePane item={ops} onActed={() => {}} />);
    const text = () => document.body.textContent!;
    expect(text()).toContain("Notice · Ops policy narrowed");
    expect(text()).toContain("written by the ops manager");
    expect(text()).toMatch(/Written into the Ops policy at \d\d:\d\d\. afk's judge found that it only narrows what the policy allows\./);
    expect(text()).not.toContain("Security");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Undo…" })));
    expect(text()).toContain("Why undo it? The ops manager hears your reason.");
    expect(text()).toContain("Undo writes the one line back into the Ops policy, and afk's sessions work by them again.");
    await expectAccessible(document.body, "NoticePane ops");
  });

  it("says the ops manager has the reason once undone", () => {
    shown = { ...detail("undone", { id: "p-laurence", name: "Ada Lovelace" }), document: "ops_manager" };
    render(<NoticePane item={ops} onActed={() => {}} />);
    expect(document.body.textContent).toMatch(/You undid it at \d\d:\d\d\. The Ops policy reads as it\s+did before, and the ops manager has your reason\./);
  });
});
