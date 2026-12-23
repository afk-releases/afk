// AFK-14973. The artefact screens' one sentence(), which makes a refusal or
// failure a full sentence and keeps a leading afk in lower case, and the one
// builder of whose edit made in Confluence the row, Show the edit and
// Publish's warning name.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sentence, whoseEdit } from "./artefact-words";

let zone: string | undefined;
beforeAll(() => {
  zone = process.env.TZ;
  process.env.TZ = "Europe/London";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

describe("sentence (AFK-14973)", () => {
  it("opens with a capital and ends with a stop", () => {
    expect(sentence("the page is in space OPS, not ARCH")).toBe("The page is in space OPS, not ARCH.");
    expect(sentence("Confluence refused it.")).toBe("Confluence refused it.");
    expect(sentence("is it there?")).toBe("Is it there?");
    expect(sentence("still checking…")).toBe("Still checking…");
  });

  it("keeps a leading afk in lower case, and only afk's own name", () => {
    expect(sentence("afk couldn't reach Confluence")).toBe("afk couldn't reach Confluence.");
    expect(sentence("afk’s check timed out.")).toBe("afk’s check timed out.");
    expect(sentence("afkish words")).toBe("Afkish words.");
  });

  it("trims what it is given, and leaves nothing as nothing", () => {
    expect(sentence("  afk didn't answer \n")).toBe("afk didn't answer.");
    expect(sentence("")).toBe("");
  });
});

describe("whoseEdit (AFK-14973)", () => {
  it("names the person and the day with a curly apostrophe, and Someone where afk knows nobody", () => {
    expect(whoseEdit({ by: "Priya Shah", at: "2026-12-20T14:05:00.000Z" })).toBe("Priya Shah’s edit of 20 Dec 2026");
    expect(whoseEdit({ by: null, at: null })).toBe("Someone’s edit");
  });
});
