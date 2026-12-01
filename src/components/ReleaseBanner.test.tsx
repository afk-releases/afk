// @vitest-environment jsdom
//
// AFK-2804, Q8. The strip saying a new build is out reads as accessible to axe.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", "1.4.0");
vi.mock("./StatusProvider", () => ({ useAppStatus: () => ({ version: "1.4.1" }) }));

const { default: ReleaseBanner } = await import("./ReleaseBanner");

afterEach(cleanup);

describe("the release banner", () => {
  it("reads as accessible to axe once the server runs a newer build (Q8)", async () => {
    render(<ReleaseBanner />);
    expect(screen.getByRole("button", { name: "New build 1.4.1 — tap to reload" })).toBeTruthy();
    await expectAccessible(document.body, "ReleaseBanner");
  });
});
