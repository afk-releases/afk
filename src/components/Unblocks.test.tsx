// @vitest-environment jsdom
//
// AFK-2804, Q8. An Inbox item's Unblocks list reads as accessible to axe,
// with a count in place of work the reader can't see.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAccessible } from "./test-a11y";
import { Unblocks } from "./Unblocks";

afterEach(cleanup);

describe("the Unblocks list", () => {
  it("reads as accessible to axe (Q8)", async () => {
    render(
      <Unblocks
        label="Unblocks"
        needs={[
          { id: "t1", ref: "FIX-12", title: "Ship the fixture checkout" },
          { id: "t2", ref: "FIX-14", title: "Acme's onboarding" },
          { id: "t3", ref: "", title: "", hidden: true },
        ]}
      />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    await expectAccessible(document.body, "Unblocks");
  });
});
