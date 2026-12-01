// @vitest-environment jsdom
//
// AFK-11246. An epic's label editor: a save afk refused or never got reads
// inside its popover as role="alert", never the browser's alert(), and
// Saving… stands until the host's read after the save has landed.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const took = { ok: true, status: 200, data: {} };
const write = vi.hoisted(() => ({ answer: null as unknown }));
vi.mock("./useWrite", () => ({ useWrite: () => async () => write.answer }));

const { EpicLabelEditor } = await import("./EpicPill");

afterEach(() => {
  cleanup();
  write.answer = took;
  vi.restoreAllMocks();
});

const pill = (onSaved: () => unknown) => (
  <EpicLabelEditor productId="p1" epicId="e1" refId="FIX-1" label="Checkout" colour={"blue" as never} neighbours={[]} productName="Fixture" title="Checkout" onSaved={onSaved} />
);

async function save() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /Checkout/ })));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
}

describe("an epic's label editor, a press that fails and the read it starts (AFK-11246)", () => {
  it("reads a save afk never got inside the popover", async () => {
    write.answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(pill(() => {}));
    await save();
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(line.parentElement?.contains(screen.getByRole("button", { name: "Save" }))).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Saving… until the host's read after the save lands, then closes", async () => {
    write.answer = took;
    let landed = () => {};
    render(pill(() => new Promise<void>((r) => (landed = r))));
    await save();
    expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    await act(async () => landed());
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: /Sav/ })).toBeNull());
  });
});
