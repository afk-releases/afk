// @vitest-environment jsdom
//
// AFK-2052, Q8. The Ref prefix card in Settings reads as accessible to axe,
// and offers no way to change the prefix by hand (TODO-73).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import RefPrefixCard from "./RefPrefixCard";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("the Ref prefix card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <RefPrefixCard
        effective="FIX"
        next={42}
        help="This product's own prefix. Its client's other products use EXA."
      />,
    );
    expect(document.body.textContent).toContain("next is FIX-42");
    expect(screen.queryByRole("button")).toBeNull();
    await expectAccessible(document.body, "RefPrefixCard");
  });
});
