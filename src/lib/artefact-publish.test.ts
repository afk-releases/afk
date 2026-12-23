import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A publish nothing awaits once its press has answered (AFK-14487,
 * Verification standard 2.25): where the store fails the write that ends
 * its claim, runPublish says so in the log and settles, never leaving a
 * rejection behind.
 */

const store = vi.hoisted(() => ({ fail: false }));
vi.mock("./store/bound/artefact-publishes", async (actual) => {
  const real = await actual<typeof import("./store/bound/artefact-publishes")>();
  return {
    ...real,
    artefactPageOf: async () => null,
    endPublish: async (...args: Parameters<typeof real.endPublish>) => {
      if (store.fail) throw new Error("the store went away");
      return real.endPublish(...args);
    },
  };
});

const { runPublish } = await import("./artefact-publish");
const { log } = await import("./log");

afterEach(() => {
  store.fail = false;
  vi.restoreAllMocks();
});

const claim = { id: "c1", documentId: "d1", version: 1, place: { space: "ARCH", parent: "1" }, state: "publishing" as const, pageId: null, pageVersion: null, words: null, by: null, at: "", endedAt: null, edit: null, replacedPageVersion: null };

describe("a publish whose claim can't be ended (AFK-14487)", () => {
  it("logs what ended it and settles null, rejecting nothing", async () => {
    store.fail = true;
    const errors: string[] = [];
    vi.spyOn(log, "error").mockImplementation((_area: string, line: string) => void errors.push(line));
    // Jira's stand-in has no publishing port, so the publish is refused before anything is sent.
    const ended = await runPublish({
      claim,
      doc: { id: "d1", productId: "p1", clientId: "c" },
      version: { version: 1, title: "HLD", content: "x" },
      place: { space: "ARCH", parent: "1" },
      connection: { tool: "jira", reach: "acme.atlassian.net", credentialRef: "nowhere" },
    });
    expect(ended).toBeNull();
    expect(errors).toEqual([expect.stringMatching(/^publishing d1 version 1 was refused \(.+\), and ending its claim failed: the store went away$/)]);
  });
});
