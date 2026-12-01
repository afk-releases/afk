// @vitest-environment jsdom
//
// AFK-298. The strip above a placed command has to be true at the moment it
// is read, and the shell opens a second or more before the command reaches
// it — so "edit it, then press Enter" must not be on screen over an empty
// prompt. The states this locks are the ones the shell actually goes through:
// placing, placed, run, and over.
//
// The type import is erased, so nothing here loads the drawer or xterm.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import PlacedBanner from "./PlacedBanner";
import type { Shell } from "./terminal-types";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

function shell(over: Partial<Shell> = {}): Shell {
  return {
    id: "sh1",
    label: "afk",
    note: null,
    cwd: "/tmp",
    createdAt: "2026-09-18T10:00:00.000Z",
    exited: null,
    viewers: 1,
    requestId: "req1",
    placed: { by: "AFK-298" },
    placing: false,
    ...over,
  };
}

describe("PlacedBanner", () => {
  it("says the command is on its way while the placement has not landed", () => {
    render(<PlacedBanner shell={shell({ placing: true })} />);
    expect(
      screen.getByText("The AFK-298 session is putting a command at this prompt. Nothing has run."),
    ).toBeTruthy();
    // The instruction is the thing that must not be offered yet: there is
    // nothing at the prompt to edit.
    expect(screen.queryByText(/edit it, then press Enter/)).toBeNull();
  });

  it("reads as accessible to axe placing and placed (Q8)", async () => {
    render(
      <>
        <PlacedBanner shell={shell({ placing: true })} />
        <PlacedBanner shell={shell({ id: "sh2" })} />
      </>,
    );
    expect(screen.getByText(/edit it, then press Enter/)).toBeTruthy();
    await expectAccessible(document.body, "PlacedBanner");
  });

  it("names no todo where the session is on none", () => {
    render(<PlacedBanner shell={shell({ placing: true, placed: { by: null } })} />);
    expect(
      screen.getByText("A session is putting a command at this prompt. Nothing has run."),
    ).toBeTruthy();
  });

  it("asks for the edit once the command has reached the prompt", () => {
    render(<PlacedBanner shell={shell()} />);
    expect(
      screen.getByText("Placed by the AFK-298 session. Nothing has run: edit it, then press Enter."),
    ).toBeTruthy();
  });

  it("goes when the carriage return clears the placement", () => {
    const { container } = render(<PlacedBanner shell={shell({ placed: null })} />);
    expect(container.textContent).toBe("");
  });

  it("goes when a shell dies with the command still in hand", () => {
    // `placing` never comes back down for such a shell (`shell-host.ts`), so
    // without this the strip would promise a command that is never coming.
    const { container } = render(
      <PlacedBanner
        shell={shell({
          placing: true,
          exited: { code: 1, signal: 0, at: "2026-09-18T10:00:01.000Z" },
        })}
      />,
    );
    expect(container.textContent).toBe("");
  });

  it("goes for a tab another browser closed, which is over just the same", () => {
    const { container } = render(<PlacedBanner shell={shell({ ended: "elsewhere" })} />);
    expect(container.textContent).toBe("");
  });
});
