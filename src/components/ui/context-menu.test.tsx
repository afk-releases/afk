// @vitest-environment jsdom
//
// The context menu primitive, opened by a right-click on its items, a label,
// a check, a radio pair and a submenu, reads as accessible to axe (Q8).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuInfo,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "./context-menu";
import { expectAccessible } from "../test-a11y";

afterEach(cleanup);

describe("the context menu", () => {
  it("reads as accessible to axe, opened by a right-click (Q8)", async () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger>Fixture row</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuInfo>Fixture todo, open since Monday.</ContextMenuInfo>
          <ContextMenuGroup>
            <ContextMenuLabel>Fixture</ContextMenuLabel>
            <ContextMenuItem>
              Open
              <ContextMenuShortcut>⏎</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem variant="destructive">Remove</ContextMenuItem>
          </ContextMenuGroup>
          <ContextMenuSeparator />
          <ContextMenuCheckboxItem checked>Pinned</ContextMenuCheckboxItem>
          <ContextMenuRadioGroup value="list">
            <ContextMenuRadioItem value="list">As a list</ContextMenuRadioItem>
            <ContextMenuRadioItem value="board">As a board</ContextMenuRadioItem>
          </ContextMenuRadioGroup>
          <ContextMenuSub>
            <ContextMenuSubTrigger>Move to</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Acme</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText("Fixture row"));
    await screen.findByRole("menu");
    expect(screen.getByRole("menuitem", { name: /Open/ })).toBeTruthy();
    expect(screen.getByRole("menuitemcheckbox", { name: "Pinned" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);
    await expectAccessible(document.body, "context-menu open");
  });
});
