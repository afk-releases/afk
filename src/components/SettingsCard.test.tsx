// @vitest-environment jsdom
//
// AFK-2052, Q8. Settings' one card anatomy reads as accessible to axe: a
// section with its heading, an action beside it and its rows below.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, it } from "vitest";
import Card from "./SettingsCard";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("the Settings card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <main>
        <Card id="fixture-section" section="Fixture" label="Fixture · 2" action={<button type="button">Add one</button>}>
          <p>The first fixture row.</p>
          <p>The second fixture row.</p>
        </Card>
      </main>,
    );
    await expectAccessible(document.body, "SettingsCard");
  });
});
