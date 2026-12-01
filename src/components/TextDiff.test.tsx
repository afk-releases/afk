// @vitest-environment jsdom
//
// An amendment's edit word for word (AFK-2116), and a notice's (AFK-7227):
// what it takes out, then what it puts in, each line marked. It reads as
// accessible to axe (Q8).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAccessible } from "./test-a11y";
import { TextDiff } from "./TextDiff";

afterEach(cleanup);

describe("an edit word for word", () => {
  it("lists the lines it takes out, then those it puts in, and none for an empty side", async () => {
    render(<TextDiff oldString={"kubectl logs and get.\nOn stg."} newString="" />);
    const group = screen.getByRole("group", { name: "The document before and after" });
    expect(screen.getAllByLabelText("removed")).toHaveLength(2);
    expect(screen.queryAllByLabelText("added")).toHaveLength(0);
    expect(group.textContent).toContain("kubectl logs and get.");
    await expectAccessible(document.body, "TextDiff");
  });
});
