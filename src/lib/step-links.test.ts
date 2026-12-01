import { describe, expect, it } from "vitest";
import { stepParts } from "./step-links";

describe("a device check's step, cut at its links (AFK-11897)", () => {
  it("links an http or https address, and keeps the words around it", () => {
    expect(stepParts("Open [stg-hub](https://stg.example/) in Safari, then [the todo](http://stg.example/todos/FIX-212).")).toEqual([
      { text: "Open " },
      { text: "stg-hub", href: "https://stg.example/" },
      { text: " in Safari, then " },
      { text: "the todo", href: "http://stg.example/todos/FIX-212" },
      { text: "." },
    ]);
  });

  it("shows a link with any other scheme, or none, as its words", () => {
    expect(stepParts("Press [here](javascript:alert) or [there](data:text/html,x) or [home](/inbox)")).toEqual([
      { text: "Press " },
      { text: "here" },
      { text: " or " },
      { text: "there" },
      { text: " or " },
      { text: "home" },
    ]);
  });

  it("leaves a step without links as it is", () => {
    expect(stepParts("Lock the phone, and wait [a minute].")).toEqual([{ text: "Lock the phone, and wait [a minute]." }]);
  });
});
