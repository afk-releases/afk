// @vitest-environment jsdom
//
// Q8. A paged list's foot reads as accessible to axe as its button and while
// a page is on its way.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import LoadMoreRow from "./LoadMoreRow";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("LoadMoreRow", () => {
  it("reads as accessible to axe as a button (Q8)", async () => {
    render(<LoadMoreRow onLoad={() => {}} loading={false} label="Load 50 more" />);
    expect(screen.getByRole("button", { name: "Load 50 more" })).toBeTruthy();
    await expectAccessible(document.body, "LoadMoreRow");
  });

  it("reads as accessible to axe while a page loads (Q8)", async () => {
    render(<LoadMoreRow onLoad={() => {}} loading />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await expectAccessible(document.body, "LoadMoreRow loading");
  });
});
