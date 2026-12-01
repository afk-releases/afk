// @vitest-environment jsdom
//
// An open todo's `⋯` (AFK-225), opened on its items, reads as accessible to
// axe (Q8).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListedTodo } from "@/lib/domain/todos";
import TodoMenu from "./TodoMenu";
import { pressTodo } from "./todo-press";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

function todo(over: Partial<ListedTodo> = {}): ListedTodo {
  return {
    id: "id-FIX-1",
    ref: "FIX-1",
    productId: "p1",
    title: "Fixture todo",
    state: "open",
    outcome: null,
    creator: "human",
    creatorSessionId: null,
    filerPart: null,
    kind: "feature",
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: "2026-10-20T08:00:00.000Z",
    updatedAt: "2026-10-20T08:00:00.000Z",
    rankedAt: "2026-10-20T08:00:00.000Z",
    closedAt: null,
    onActivityAt: null,
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    hold: null,
    holdAction: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    askSteps: null,
    askDue: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackStep: null,
    sentBackBy: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    filer: null,
    owner: null,
    accountId: null,
    ...over,
  };
}

function menu(over: Partial<ListedTodo> = {}, liftStop?: { placed: boolean; onLift: () => void }) {
  render(
    <TodoMenu
      todo={todo(over)}
      busy={false}
      unmet={[]}
      starting={null}
      withStart
      onStart={vi.fn()}
      onClose={vi.fn()}
      onLeaveActivity={vi.fn()}
      onIce={vi.fn()}
      rowIce={{ iced: false, onIce: vi.fn() }}
      onMilestone={vi.fn()}
      liftStop={liftStop}
      onSchedule={vi.fn(async () => {})}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "More" }));
}

describe("the todo menu", () => {
  /* AFK-11146: Start a fresh Do is the todo's own ⋯'s, beside a press that
     reads Revive; Plan's menus, drawn without `fresh`, offer no start on a
     todo on Activity. */
  it("offers Start a fresh Do only where its host says the press reads Revive", async () => {
    const onActivity = todo({ onActivityAt: "2026-10-21T08:00:00.000Z" });
    const draw = (fresh: boolean) =>
      render(
        <TodoMenu
          todo={onActivity}
          busy={false}
          unmet={[]}
          starting={null}
          withStart={false}
          fresh={fresh}
          onStart={vi.fn()}
          onClose={vi.fn()}
          onLeaveActivity={vi.fn()}
          onIce={vi.fn()}
          onSchedule={vi.fn(async () => {})}
        />,
      );
    draw(false);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "Start a fresh Do" })).toBeNull();
    cleanup();
    draw(true);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Start a fresh Do" })).toBeTruthy();
    await expectAccessible(document.body, "TodoMenu fresh Do");
  });

  it("reads as accessible to axe, open on its items (Q8)", async () => {
    menu();
    const open = await screen.findByRole("menu");
    for (const item of ["Start now", "Make it a milestone", "Ice", "Schedule…", "Ice the item", "Done", "Won't do"]) {
      expect(screen.getByRole("menuitem", { name: item })).toBeTruthy();
    }
    // Sessions add needs; a person's hand only cuts one (AFK-2904).
    expect(screen.queryByRole("menuitem", { name: "Add a need…" })).toBeNull();
    expect(open).toBeTruthy();
    await expectAccessible(document.body, "TodoMenu open");
  });

  it("reads as accessible to axe on an ask, with no Kind item (Q8, AFK-3404)", async () => {
    menu({ hold: "ask", kind: "proof" });
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: /Kind/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Can't do this…" })).toBeTruthy();
    await expectAccessible(document.body, "TodoMenu ask");
  });

  it("holds Ice, Schedule…, Can't do this… and Won't do… on a click op, with no Send as work and no Done (AFK-10219)", async () => {
    const clickOp = { effect: "e", reach: "r", undo: "u", platform: "GitHub", account: "fixture-bot", hosts: ["github.com"], signIn: { kind: "screen" as const }, keeps: [], uses: [], approvers: "production" as const, approved: null, hash: "h" };
    menu({ hold: "ask", kind: null, clickOp });
    await screen.findByRole("menu");
    for (const item of ["Ice", "Schedule…", "Can't do this…", "Won't do…"]) expect(screen.getByRole("menuitem", { name: item })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Send as work…" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Done" })).toBeNull();
    await expectAccessible(document.body, "TodoMenu click op");
    // Can't do this… on a click op says the ops manager rewrites the click op, as desk-cant draws it.
    fireEvent.click(screen.getByRole("menuitem", { name: "Can't do this…" }));
    expect(await screen.findByText(/until the ops manager rewrites the click op\. Nothing is approved, and the work it holds keeps waiting\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send back" })).toBeTruthy();
    cleanup();
    // A plain ask keeps both, the press renamed (decision 19 of the click ops plan).
    menu({ hold: "ask", kind: null });
    await screen.findByRole("menu");
    expect(screen.getByRole("menuitem", { name: "Send as work…" }).getAttribute("title")).toBe(
      "Send it as work, with your reason — it stops being an ask for good, and the ops manager clears its way",
    );
    expect(screen.getByRole("menuitem", { name: "Done" })).toBeTruthy();
  });

  it("takes no second Done or Won't do while a close is out on the todo (AFK-4707)", async () => {
    const release = pressTodo("FIX-1", "Closing…")!;
    try {
      menu();
      await screen.findByRole("menu");
      for (const item of ["Done", "Won't do"]) {
        expect(screen.getByRole("menuitem", { name: item }).getAttribute("aria-disabled")).toBe("true");
      }
    } finally {
      release();
    }
  });

  it("offers Lift the stop on a stopped todo, titled by whether it has a place in the order (AFK-5674)", async () => {
    const onLift = vi.fn();
    const stop = { stoppedAt: "2026-10-21T08:00:00.000Z", stoppedBy: { id: "p1", name: "Laurence Hartgill" } };
    menu(stop, { placed: true, onLift });
    await screen.findByRole("menu");
    const item = screen.getByRole("menuitem", { name: "Lift the stop" });
    expect(item.getAttribute("title")).toBe("The sweep starts it where it stands in the order, when a turn and a slot come");
    fireEvent.click(item);
    expect(onLift).toHaveBeenCalledOnce();
    await expectAccessible(document.body, "TodoMenu stopped");
    cleanup();
    menu(stop, { placed: false, onLift });
    await screen.findByRole("menu");
    expect(screen.getByRole("menuitem", { name: "Lift the stop" }).getAttribute("title")).toBe("Nothing starts it until it is placed");
  });

  it("offers no Lift the stop on an unstopped todo, an ask, or for a reader with no acts (AFK-5674)", async () => {
    const stop = { stoppedAt: "2026-10-21T08:00:00.000Z" };
    for (const [over, lift] of [
      [{}, { placed: true, onLift: vi.fn() }],
      [{ ...stop, hold: "ask" as const }, { placed: true, onLift: vi.fn() }],
      [stop, undefined],
    ] as const) {
      menu(over, lift);
      await screen.findByRole("menu");
      expect(screen.queryByRole("menuitem", { name: "Lift the stop" })).toBeNull();
      cleanup();
    }
  });

  it("takes no second Lift the stop while the lift is out (AFK-5674)", async () => {
    const release = pressTodo("FIX-1", "Lifting the stop…")!;
    try {
      menu({ stoppedAt: "2026-10-21T08:00:00.000Z" }, { placed: true, onLift: vi.fn() });
      await screen.findByRole("menu");
      expect(screen.getByRole("menuitem", { name: "Lift the stop" }).getAttribute("aria-disabled")).toBe("true");
    } finally {
      release();
    }
  });
});
