// @vitest-environment jsdom
//
// AFK-3404. The line above a todo's title: its epic's pill, then its kind's,
// a button whose popover says what afk reads it as. Nothing for a hold or a
// milestone, which wear their own mark.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ListedTodo, TodoEpic } from "@/lib/domain/todos";
import TodoPills from "./TodoPills";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const todo = (over: Partial<ListedTodo> = {}) =>
  ({ id: "t1", ref: "AFK-1", kind: "feature", kindReason: "The board records errors it can't see today", hold: null, milestoneAt: null, ...over }) as ListedTodo;
const epic = { ref: "AFK-9", title: "Watched", productId: "p1", label: "Watched", colour: "indigo", href: "/epics/AFK-9" } as unknown as TodoEpic;

describe("TodoPills", () => {
  it("draws the epic's pill, then the kind's, its mark grey beside the epic's, and reads as accessible to axe", async () => {
    render(<TodoPills todo={todo()} epic={epic} />);
    const pill = screen.getByRole("button", { name: "Kind: Feature. What afk reads this as" });
    expect(pill.textContent).toBe("Feature");
    expect(pill.querySelector("svg")!.getAttribute("class")).toContain("text-muted-foreground");
    await expectAccessible(document.body, "TodoPills");
  });

  it("gives the kind's pill a 44px box below lg that takes its height on the line, keeping the 24px pill drawn inside it (AFK-3769, AFK-4470)", () => {
    render(<TodoPills todo={todo()} />);
    const pill = screen.getByRole("button", { name: /^Kind:/ });
    expect(pill.className.split(/\s+/)).toEqual(expect.arrayContaining(["group", "rounded-full", "max-lg:min-h-11"]));
    expect(pill.className).not.toMatch(/-my-/);
    expect(pill.className).not.toContain("border");
    const drawn = pill.firstElementChild!;
    expect(drawn.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["h-6", "rounded-full", "border", "border-border", "group-hover:bg-muted", "group-data-popup-open:bg-muted"]),
    );
    expect(drawn.querySelector("svg")).toBeTruthy();
  });

  it("gives the epic's pill its 44pt box on the line below lg, given back only on the left, so it stays clear of the kind's (AFK-4470)", () => {
    render(<TodoPills todo={todo({ size: "M" })} epic={epic} />);
    const classes = screen.getByRole("link", { name: "Watched" }).className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["max-lg:-ml-[13px]", "max-lg:border-[13px]", "max-lg:max-w-[calc(100%+13px)]", "lg:-m-[3px]"]));
    expect(classes).not.toContain("max-lg:-m-[13px]");
    expect(screen.getByRole("button", { name: /^Size/ }).className).not.toMatch(/-my-/);
  });

  it("opens a popover saying what afk reads it as, and reads as accessible to axe open", async () => {
    render(<TodoPills todo={todo()} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Kind:/ })));
    expect(await screen.findByText("afk reads this as a feature: the board records errors it can't see today.")).toBeTruthy();
    await expectAccessible(document.body, "TodoPills open");
  });

  it("draws the size's pill after the kind's, and opens afk's line on it, accessible to axe shut and open (AFK-3406)", async () => {
    render(<TodoPills todo={todo({ size: "M" })} epic={epic} />);
    const pill = screen.getByRole("button", { name: "Size M. What afk's size means" });
    expect(pill.textContent).toBe("Size M");
    expect(pill.previousElementSibling?.textContent).toBe("Feature");
    await expectAccessible(document.body, "TodoPills size");
    await act(async () => fireEvent.click(pill));
    expect(await screen.findByText("Size M: afk's estimate for the schedule, from the todo's text.")).toBeTruthy();
    await expectAccessible(document.body, "TodoPills size open");
  });

  it("draws a milestone's size but not its kind, and no size on a hold (AFK-3406)", () => {
    render(<TodoPills todo={todo({ milestoneAt: "2026-10-30T00:00:01.000Z", size: "L" })} />);
    expect(screen.queryByRole("button", { name: /^Kind:/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Size L/ })).toBeTruthy();
    cleanup();
    const { container } = render(<TodoPills todo={todo({ hold: "ask", size: "S" })} />);
    expect(container.innerHTML).toBe("");
  });

  it("draws nothing for a hold, a milestone or a todo afk hasn't read, with no epic", () => {
    for (const over of [{ hold: "ask" as const }, { milestoneAt: "2026-10-30T00:00:01.000Z" }, { kind: null }]) {
      const { container } = render(<TodoPills todo={todo(over)} />);
      expect(container.innerHTML).toBe("");
      cleanup();
    }
  });
});
