// @vitest-environment jsdom
//
// AFK-2804, Q8. Who filed a todo, as a glyph beside the word naming them,
// reads as accessible to axe.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAccessible } from "./test-a11y";
import { CREATOR_LABEL, CreatorGlyph } from "./CreatorAvatar";

afterEach(cleanup);

describe("the creator glyph", () => {
  it("reads as accessible to axe for an agent and a person (Q8)", async () => {
    render(
      <ul>
        {(["agent", "human"] as const).map((c) => (
          <li key={c}>
            <button type="button">
              <CreatorGlyph creator={c} className="size-3" />
              Filed by {CREATOR_LABEL[c]}
            </button>
          </li>
        ))}
      </ul>,
    );
    expect(screen.getByRole("button", { name: "Filed by a session" })).toBeTruthy();
    await expectAccessible(document.body, "CreatorAvatar");
  });
});
