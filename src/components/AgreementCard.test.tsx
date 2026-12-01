// @vitest-environment jsdom
//
// AFK-2654: a Working agreement's terms in words (board 2 of AFK-2418's
// design). On a change, a term it changes reads as it will, with what it was
// beneath, struck through, and a term it leaves alone reads once.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AgreementTerms } from "./AgreementCard";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("a Working agreement's terms", () => {
  it("shows a change's terms before and after, as accessible", async () => {
    render(
      <AgreementTerms
        card={{
          read: null,
          before: [
            { label: "Roles", words: "architect on. Tech lead off." },
            { label: "How much", words: "At most 5 open at once, and 3 new a week" },
          ],
          terms: [
            { label: "Roles", words: "architect and Tech lead on." },
            { label: "How much", words: "At most 5 open at once, and 3 new a week" },
          ],
          sections: [{ heading: "What they have asked of afk", body: "- No @-mentions" }],
          accept: "Accept writes it word for word into the Working agreement, signed by you, and switches on the tech lead.",
        }}
        fold={<pre>tech_lead: on</pre>}
      />,
    );
    expect(screen.getByText("architect and Tech lead on.")).toBeTruthy();
    expect(screen.getByText("architect on. Tech lead off.").className).toContain("line-through");
    expect(screen.getAllByText("At most 5 open at once, and 3 new a week")).toHaveLength(1);
    expect(screen.getByText("What they have asked of afk")).toBeTruthy();
    await expectAccessible(document.body, "AgreementCard");
  });

  it("says where its terms don't read", () => {
    render(<AgreementTerms card={{ read: null, terms: [], sections: [], accept: "" }} fold={null} />);
    expect(screen.getByText(/Its terms don't read/)).toBeTruthy();
  });
});
