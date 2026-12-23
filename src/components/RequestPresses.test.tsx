// @vitest-environment jsdom
//
// AFK-14296. The holder's dialogs on a team's requests (the team's Inbox item
// design's Mark raised and Record an answer boards): what each offers, what
// each sends, Correct it… filled from the answer it corrects, and a request
// raised in a tracker offered only an answer in part.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import { expectAccessible } from "./test-a11y";

const sent: { url: string; method?: string; body?: unknown }[] = [];
vi.mock("@/lib/client-data", () => ({
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    return { ok: true, status: 200, data: {} };
  },
}));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));

const { MarkRaisedDialog, RecordAnswerDialog } = await import("./RequestPresses");
const { SightProvider } = await import("./SightProvider");

afterEach(() => {
  cleanup();
  sent.length = 0;
});

/** Jo, a Member at acme-shop alone, who holds the team. */
const JO: Sight = { all: null, clients: {}, products: { p1: "member" } };
const TEAM = { id: "t1", name: "Payments platform", people: [{ name: "Hannah Webb", role: "Product owner" }], at: { kind: "client" as const, id: "c1" }, holds: true };
const REQUESTS = [
  { id: "r1", title: "Which refund API version stays supported after March?", line: "Raised 4 Dec at a meeting", tracker: false },
  { id: "r2", title: "Can one refund be split across two cards?", line: "Not raised", tracker: false },
  { id: "r3", title: "Allow acme-shop's staging callback URL on the refund webhook", line: "Raised in their Jira as PAY-1482", tracker: true },
];

describe("the holder's dialogs (AFK-14296)", () => {
  it("marks the picked requests raised with one when and one how", async () => {
    let done = false;
    render(
      <SightProvider sight={JO}>
        <MarkRaisedDialog team={TEAM} requests={REQUESTS.slice(0, 2)} picked={["r2"]} onClose={() => {}} onDone={() => (done = true)} />
      </SightProvider>,
    );
    expect(screen.getByText("Payments platform · what you asked them, and when and how.")).toBeTruthy();
    await expectAccessible(document.body, "RequestPresses");
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    fireEvent.click(screen.getByRole("radio", { name: "Meeting" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark 2 raised" }));
    await waitFor(() => expect(done).toBe(true));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/teams/t1/raises", body: { requests: ["r2", "r1"], how: "meeting" } });
  });

  it("offers a request raised in a tracker only an answer in part", async () => {
    render(
      <SightProvider sight={JO}>
        <RecordAnswerDialog team={TEAM} requests={REQUESTS} picked="r3" onClose={() => {}} onDone={() => {}} />
      </SightProvider>,
    );
    expect(screen.getAllByRole("radio", { name: /In full|In part|No, they said no/ }).map((r) => r.textContent)).toEqual(["In part: it stays open, with what they said so far"]);
    expect(document.body.textContent).toContain("It was raised in their tracker, so it closes when the issue there does.");
    await expectAccessible(document.body, "RequestPresses: an answer");
  });

  it("corrects an answer, filled from it, naming the answer it corrects", async () => {
    const answer = { id: "a1", at: "2026-12-11T10:00:00.000Z", how: "teams" as const, by: { id: "jo", name: "Jo Bell" }, conversationId: "c1", words: "Yes.", saidBy: "Hannah Webb", fullness: "full" as const, corrects: null, recordedAt: "2026-12-11T10:00:00.000Z" };
    render(
      <SightProvider sight={JO}>
        <RecordAnswerDialog team={TEAM} requests={REQUESTS.slice(1, 2)} picked="r2" correcting={answer} onClose={() => {}} onDone={() => {}} />
      </SightProvider>,
    );
    expect(screen.getByRole("heading", { name: "Correct the answer" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Their answer, in their words"), { target: { value: "Yes, up to two cards." } });
    fireEvent.click(screen.getByRole("button", { name: "Correct it" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    // Its When opens on the corrected answer's day, and keeps that answer's time.
    expect(sent[0]).toMatchObject({ url: "/api/teams/t1/answers", body: { request: "r2", words: "Yes, up to two cards.", saidBy: "Hannah Webb", at: answer.at, how: "teams", fullness: "full", corrects: "a1" } });
  });
});
