// @vitest-environment jsdom
//
// AFK-14300. An open Ask's row's last line where its person has said where
// they stand: the state in place of who it waits on, whose word it is to
// anyone else, the row's own line for the person it is blocked on, and a
// block's words in peach.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { PersonState } from "@/lib/domain/person-state";
import AskRowWhy from "./AskRowWhy";

afterEach(cleanup);

const AT = new Date().toISOString();
const JO = { id: "jo", name: "Jo Bell" };
const item = (person?: PersonState, blockedOn?: { id: string; by: string }) => ({ kind: "ask", settled: null, why: "Waiting on you · you own ACME-150", ask: { raisedAt: null, ...(person ? { person } : {}) }, to: blockedOn ? { blockedOn } : undefined }) as unknown as LeanInboxItem;
const onAna: PersonState = { state: "blocked", at: AT, by: JO, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "x" }, told: null, writing: null };

describe("an Ask's row's line (AFK-14300)", () => {
  it("keeps the row's own line until a state is set, and for Not started", () => {
    render(<AskRowWhy item={item({ ...onAna, state: "not_started", block: null })} youId="jo" line="Waiting on you · you own ACME-150" />);
    expect(document.body.textContent).toBe("Waiting on you · you own ACME-150");
  });

  it("reads the state, a block's words in peach, to whoever set it, and whose word it is to anyone else", () => {
    const { container, unmount } = render(<AskRowWhy item={item(onAna)} youId="jo" line="Waiting on you · you own ACME-150" />);
    expect([container.textContent, container.querySelector(".text-warning")?.textContent]).toEqual(["Blocked on Ana Ruiz · since today", "Blocked on Ana Ruiz"]);
    unmount();
    render(<AskRowWhy item={item({ ...onAna, state: "on_it", block: null })} youId="sam" line="Waiting on Jo Bell · owns ACME-150" />);
    expect(document.body.textContent).toBe("Jo Bell · On it · since today");
  });

  it("gives the person it is blocked on the row's own line, its block in peach", () => {
    const { container } = render(<AskRowWhy item={item(onAna, { id: "ana", by: "Jo Bell" })} youId="ana" line="Blocked on you · Jo Bell's Ask · 4 min" />);
    expect([container.textContent, container.querySelector(".text-warning")?.textContent]).toEqual(["Blocked on you · Jo Bell's Ask · 4 min", "Blocked on you"]);
  });
});
