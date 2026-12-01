// @vitest-environment jsdom
//
// AFK-984: every history entry keeps an id through whatever writes
// `history.state` — Next's commits, `useUrlState`'s `null` — and a push from
// one page to another records where it came from, so the page header's back
// can name it and step back to it. A push started from the sidebar, the tab
// bar, More or the switcher records nothing, and arrives cold.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { backFrom, goBack, goTo, goingUp, install, namePlace, pageOf, stepFrom } from "./back";

const id = () => (window.history.state as { __afkBack?: string } | null)?.__afkBack ?? null;
const at = (path: string, label: string) => {
  window.history.replaceState(null, "", path);
  namePlace(label);
};
const click = (el: Element, init: MouseEventInit = {}) =>
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ...init }));

describe("the record of where you came from", () => {
  beforeAll(() => install());
  beforeEach(() => {
    sessionStorage.clear();
    document.body.innerHTML = "";
  });

  it("gives the entry it opened on an id, and keeps it through a replace with no state", () => {
    const first = id();
    expect(first).toBeTruthy();
    window.history.replaceState(null, "", "/inbox?item=1");
    expect(id()).toBe(first);
    // Next's own write, which copies only its keys.
    window.history.replaceState({ __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: {} }, "", "/inbox?item=2");
    expect(id()).toBe(first);
  });

  it("records the page a push came from, by the name its header gave it", () => {
    at("/inbox?item=7", "Inbox");
    const from = id();
    window.history.pushState({ __NA: true }, "", "/todos/AFK-1");
    expect(id()).not.toBe(from);
    expect(backFrom(id())).toEqual({ id: from, idx: expect.any(Number), label: "Inbox", href: "/inbox?item=7" });
  });

  it("keeps how a page was arrived at across a push within it", () => {
    at("/inbox", "Inbox");
    window.history.pushState(null, "", "/p/afk/todos");
    const arrived = backFrom(id());
    window.history.pushState(null, "", "/p/afk/todos?epic=AFK-2");
    expect(backFrom(id())).toEqual(arrived);
    expect(arrived?.label).toBe("Inbox");
  });

  it("records nothing for a push that a click by place started", () => {
    at("/todos/AFK-1", "AFK-1");
    const nav = document.createElement("nav");
    nav.setAttribute("data-nav-place", "");
    const link = document.createElement("button");
    nav.append(link);
    document.body.append(nav);
    click(link);
    window.history.pushState(null, "", "/inbox");
    expect(backFrom(id())).toBeNull();
  });

  it("does not count a ⌘-click by place, or a click elsewhere after one", () => {
    at("/todos/AFK-1", "AFK-1");
    const nav = document.createElement("nav");
    nav.setAttribute("data-nav-place", "");
    document.body.append(nav);
    const other = document.createElement("button");
    document.body.append(other);

    click(nav, { metaKey: true });
    window.history.pushState(null, "", "/inbox");
    expect(backFrom(id())?.label).toBe("AFK-1");

    at("/inbox", "Inbox");
    click(nav);
    click(other);
    window.history.pushState(null, "", "/activity");
    expect(backFrom(id())?.label).toBe("Inbox");
  });

  it("reads Back where the page it came from never named itself", () => {
    window.history.replaceState(null, "", "/somewhere");
    window.history.pushState(null, "", "/elsewhere");
    expect(backFrom(id())?.label).toBe("Back");
  });

  it("has nothing for an entry with no id, as a new tab's first is", () => {
    expect(backFrom(null)).toBeNull();
    expect(backFrom("not-an-entry")).toBeNull();
  });

  it("goes back by as many entries as it came, as one history step", () => {
    at("/inbox", "Inbox");
    window.history.pushState(null, "", "/p/afk/todos");
    window.history.pushState(null, "", "/p/afk/todos?epic=AFK-2");
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    goBack(backFrom(id())!);
    expect(go).toHaveBeenCalledWith(-2);
    go.mockRestore();
  });

  // AFK-986: a phone drill-in's back is a step when the item was opened from
  // its list, and Todos names the item in the path rather than the query.
  it("counts a todo opened in Todos' path as a step within the page", () => {
    expect(pageOf("/p/afk/todos/AFK-1")).toBe("/p/afk/todos");
    expect(pageOf("/p/afk/todos")).toBe("/p/afk/todos");
    expect(pageOf("/todos/AFK-1")).toBe("/todos/AFK-1");
    at("/inbox", "Inbox");
    window.history.pushState(null, "", "/p/afk/todos");
    const list = id();
    const arrived = backFrom(list);
    window.history.pushState(null, "", "/p/afk/todos/AFK-1");
    expect(stepFrom(id())).toEqual({ id: list, idx: expect.any(Number) });
    expect(backFrom(id())).toEqual(arrived);
  });

  it("records no step for a push up out of a view, so its place goes on up", () => {
    at("/activity?todo=AFK-1&session=s1", "Activity");
    goingUp();
    window.history.pushState(null, "", "/activity?todo=AFK-1");
    expect(stepFrom(id())).toBeNull();
    window.history.pushState(null, "", "/activity?todo=AFK-1&session=s1");
    expect(stepFrom(id())).not.toBeNull();
  });

  // AFK-1019: going up never offers a way back down. A cold page's up-link
  // to its parent records no `from`, so the parent reads as if arrived at
  // cold; an ordinary push to the same place still records it.
  it("records no from for a push up to another page, so the parent offers no way back down", () => {
    at("/sessions/s1", "AFK-12");
    goingUp();
    window.history.pushState({ __NA: true }, "", "/p/afk/todos?todo=AFK-12");
    expect(backFrom(id())).toBeNull();
    expect(stepFrom(id())).toBeNull();
    // Going up again from there is cold too, and an ordinary push after it is warm.
    at("/designs/d1", "A design");
    goingUp();
    window.history.pushState(null, "", "/todos/AFK-12");
    expect(backFrom(id())).toBeNull();
    namePlace("AFK-12");
    window.history.pushState(null, "", "/designs/d1");
    expect(backFrom(id())?.label).toBe("AFK-12");
  });

  it("marks one push going up, not the ones after it", () => {
    at("/inbox", "Inbox");
    goingUp();
    window.history.pushState(null, "", "/todos/AFK-1");
    window.history.pushState(null, "", "/todos/AFK-2");
    expect(backFrom(id())?.href).toBe("/todos/AFK-1");
  });

  // AFK-985: a view that opens inside a page steps back to the entry it was
  // opened from, and has nothing to step to when it was arrived at any other way.
  it("records the entry a push within one page stepped from, and nothing for a push from another page", () => {
    at("/p/afk/product-manager", "Product manager");
    const place = id();
    window.history.pushState(null, "", "/p/afk/product-manager?session=s1");
    expect(stepFrom(id())).toEqual({ id: place, idx: expect.any(Number) });
    // Switching sessions in place is a replace: it keeps the step.
    window.history.replaceState(null, "", "/p/afk/product-manager?session=s2");
    expect(stepFrom(id())?.id).toBe(place);

    at("/inbox", "Inbox");
    window.history.pushState(null, "", "/p/afk/product-manager?session=s1");
    expect(stepFrom(id())).toBeNull();
    expect(stepFrom(null)).toBeNull();
  });

  it("steps back to the entry it stepped from, as one history step", () => {
    at("/sessions/x", "AFK-1");
    window.history.pushState(null, "", "/sessions/x?doc=d");
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    goTo(stepFrom(id())!);
    expect(go).toHaveBeenCalledWith(-1);
    go.mockRestore();
  });
});
