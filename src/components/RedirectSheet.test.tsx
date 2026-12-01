// @vitest-environment jsdom
//
// AFK-1951. The Redirect sheet: the person's words, sent by the item's own
// write, with the send button named for where they go. Held to axe open.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({ useCompactViewport: () => false }));

const { RedirectSheet } = await import("./RedirectSheet");

afterEach(cleanup);

describe("the Redirect sheet", () => {
  it("says at the box when the words run past its most, and sends nothing until they don't (AFK-8984)", async () => {
    const sent: string[] = [];
    render(
      <RedirectSheet
        open
        onClose={() => {}}
        title="Redirect: Account"
        what="The product manager redraws it to your words."
        placeholder="What should change"
        send="Send to the product manager"
        most={10}
        onSend={async (w) => {
          sent.push(w);
          return null;
        }}
      />,
    );
    const box = screen.getByRole("textbox", { name: "What should change" });
    fireEvent.change(box, { target: { value: "Show the card, please" } });
    // A warning at the box, not a press's failure: a status line, never an alert (AFK-11246).
    expect(screen.getByRole("status").textContent).toBe("This runs to 21 characters, and afk keeps at most 10. Shorten it to send it.");
    expect(screen.queryByRole("alert")).toBeNull();
    const send = screen.getByRole("button", { name: "Send to the product manager" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await expectAccessible(document.body, "RedirectSheet");
    fireEvent.change(box, { target: { value: "Show it" } });
    expect(screen.queryByText(/Shorten it/)).toBeNull();
    fireEvent.click(send);
    await waitFor(() => expect(sent).toEqual(["Show it"]));
  });

  it("is accessible open, needs words, and sends them", async () => {
    const sent: string[] = [];
    const closed = vi.fn();
    render(
      <RedirectSheet
        open
        onClose={closed}
        title="Redirect: Account"
        what="The product manager redraws it to your words."
        placeholder="What should change"
        send="Send to the product manager"
        onSend={async (w) => {
          sent.push(w);
          return null;
        }}
      />,
    );
    await expectAccessible(document.body, "RedirectSheet");
    const send = screen.getByRole("button", { name: "Send to the product manager" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "What should change" }), { target: { value: "Show the card" } });
    fireEvent.click(send);
    await waitFor(() => expect(sent).toEqual(["Show the card"]));
    expect(closed).toHaveBeenCalled();
  });

  it("shows the write's error inside the sheet as an alert, never the browser's, and stays open (AFK-11246)", async () => {
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const closed = vi.fn();
    render(
      <RedirectSheet
        open
        onClose={closed}
        title="Reject: Account"
        what="It closes."
        placeholder="Why not"
        send="Reject"
        wordsOptional
        onSend={async () => "Couldn't reject it: afk couldn't be reached."}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inSheet: screen.getByRole("dialog").contains(line),
      status: screen.queryByRole("status"),
      closed: closed.mock.calls.length,
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "Couldn't reject it: afk couldn't be reached.", inSheet: true, status: null, closed: 0, alerted: 0 });
    alerted.mockRestore();
  });
});
