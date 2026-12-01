// @vitest-environment jsdom
//
// AFK-2804: the session column beside a board and the divider that sizes it,
// collapsed and open, held to axe at landing (Q8).

import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SessionPane from "./SessionPane";
import { expectAccessible } from "./test-a11y";

let session: string | null = null;

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useUrlState: (_key: string, fallback: string | null) => useState(session ?? fallback),
}));

afterEach(() => {
  cleanup();
  session = null;
});

describe("the session pane", () => {
  for (const open of [null, "s1"]) {
    it(`reads as accessible to axe ${open ? "open" : "collapsed"} (Q8)`, async () => {
      session = open;
      render(
        <main>
          <SessionPane>
            <p>A session&apos;s transcript</p>
          </SessionPane>
        </main>,
      );
      expect(screen.getByText("A session's transcript")).toBeTruthy();
      await expectAccessible(document.body, "SessionPane");
    });
  }
});
