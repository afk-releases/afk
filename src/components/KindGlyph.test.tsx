// @vitest-environment jsdom
//
// AFK-11181. A row's mark names a trust todo's document only where its reading carries one.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ListedTodo } from "@/lib/domain/todos";
import TodoKindGlyph from "./KindGlyph";

describe("a trust todo's mark on a row", () => {
  afterEach(cleanup);
  const trust = { kind: null, kindReason: null, milestoneAt: null, hold: "trust", clickOp: null } as unknown as ListedTodo;

  it("reads Amendment where the row's read carries no document, as Backlog's and Activity's do", () => {
    render(<TodoKindGlyph todo={trust} />);
    expect(screen.getByRole("img", { name: "Amendment" })).toBeTruthy();
  });

  it("names the document where the reading carries it, as the todo pane's does", () => {
    render(<TodoKindGlyph todo={trust} amends="delivery_lead" />);
    expect(screen.getByRole("img", { name: "Balance standard amendment" })).toBeTruthy();
  });
});
