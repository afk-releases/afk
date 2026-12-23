// @vitest-environment jsdom
//
// AFK-14297. File a conversation… (the board *File a conversation* of the
// team record design, 9901a8d7 version 5): the team it is filed from always
// there, the client's other teams offered to whoever steers at it, a text
// file read into the box as it is attached, Word and PDF sent whole for afk
// to read, and Filing… until afk answers, with afk's refusal in words.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeamsPayload } from "@/lib/domain/teams";
import { expectAccessible } from "./test-a11y";

const sent: { url: string; method?: string; body?: unknown }[] = [];
let answer: { ok: boolean; status: number; data: unknown } = { ok: true, status: 201, data: { conversation: "c9", reading: true } };
const read: string[] = [];
const teams = (names: string[]): TeamsPayload =>
  ({ client: { id: "c1", slug: "acme", name: "Acme Ltd" }, teams: names.map((name, i) => ({ id: `t${i + 1}`, clientId: "c1", name, people: [], holder: null, products: [], nextConversationAt: null, createdAt: "" })), apart: false, steers: true, admin: false }) as TeamsPayload;
/** How the read of the client's other teams stands: answered, still out, or failed. */
let others: "read" | "waiting" | "failed" = "read";
vi.mock("@/lib/client-data", () => ({
  useDelayed: () => true,
  useReadOnce: (url: string | null) => {
    if (url) read.push(url);
    if (url && others !== "read") return { data: null, missing: false, failure: others === "failed" ? "afk couldn't be reached." : null };
    return { data: url ? teams(["Payments platform", "Identity and access", "Brand and content"]) : null, missing: false, failure: null };
  },
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    return answer;
  },
}));

const { FileConversationDialog } = await import("./ConversationDialog");

afterEach(() => {
  cleanup();
  sent.length = 0;
  read.length = 0;
  others = "read";
  answer = { ok: true, status: 201, data: { conversation: "c9", reading: true } };
});

const TEAM = { id: "t1", name: "Payments platform", clientId: "c1", clientName: "Acme Ltd" };

function open(steers: boolean) {
  const done = vi.fn();
  render(<FileConversationDialog team={TEAM} at={{ kind: "client", id: "c1" }} holds={!steers} steers={steers} onClose={() => {}} onDone={done} />);
  return { dialog: screen.getByRole("dialog"), done };
}

describe("File a conversation… (AFK-14297)", () => {
  it("offers a steerer the client's other teams, and sends each ticked with the one it is filed from", async () => {
    const { dialog, done } = open(true);
    expect(read).toEqual(["/api/clients/c1/teams"]);
    const boxes = within(dialog).getAllByRole("checkbox");
    expect(boxes.map((b) => b.closest("label")?.textContent)).toEqual(["Payments platform", "Identity and access", "Brand and content"]);
    fireEvent.click(boxes[1]);
    expect(within(dialog).getByText(/afk reads it against Payments platform and Identity and access’s open requests/)).toBeTruthy();
    const box = within(dialog).getByLabelText("The transcript or notes");
    // 16px or more below md, so a phone doesn't zoom as it is focused.
    expect(box.className.split(" ")).not.toContain("text-xs");
    fireEvent.change(box, { target: { value: "Notes from the sync" } });
    await expectAccessible(document.body, "ConversationDialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "File it" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(sent).toEqual([{ url: "/api/teams/t1/conversations", method: "POST", body: expect.objectContaining({ how: "meeting", teams: ["t1", "t2"], text: "Notes from the sync" }) }]);
  });

  // AFK-14975: the read of the client's other teams waits and fails in afk's way, and the one team filed from stands meanwhile.
  it("says while the client's other teams are read, and why they couldn't be", () => {
    others = "waiting";
    const { dialog } = open(true);
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
    expect(within(dialog).getByText("Loading…")).toBeTruthy();
    cleanup();
    others = "failed";
    const failed = open(true).dialog;
    expect(within(failed).getByRole("status").textContent).toBe("The client's other teams couldn't be read. afk couldn't be reached.");
  });

  it("offers a holder who doesn't steer only the team they file from, reading no other", () => {
    const { dialog } = open(false);
    expect(read).toEqual([]);
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
  });

  it("reads a text file into the box, and sends a PDF whole for afk to read", async () => {
    const { dialog } = open(false);
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["WEBVTT\n\nDev Patel: yes"], "sync.vtt", { type: "text/vtt" })] } });
    await waitFor(() => expect((within(dialog).getByLabelText("The transcript or notes") as HTMLTextAreaElement).value).toBe("WEBVTT\n\nDev Patel: yes"));
    fireEvent.change(input, { target: { files: [new File(["%PDF-1.7"], "notes.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(within(dialog).getByText("notes.pdf")).toBeTruthy());
    expect(within(dialog).getByText("afk reads it as you file it")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "File it" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toMatchObject({ file: { name: "notes.pdf", type: "application/pdf", data: btoa("%PDF-1.7") } });
    expect(sent[0].body).not.toHaveProperty("text");
  });

  it("holds Filing… while afk answers, and says why afk refused", async () => {
    answer = { ok: false, status: 400, data: { error: "Paste the transcript or notes, or attach a file." }, line: "Paste the transcript or notes, or attach a file." } as typeof answer;
    const { dialog } = open(false);
    fireEvent.change(within(dialog).getByLabelText("The transcript or notes"), { target: { value: "x" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "File it" }));
    expect(within(dialog).getByRole("button", { name: "Filing…" })).toBeTruthy();
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Paste the transcript or notes, or attach a file.");
  });
});
