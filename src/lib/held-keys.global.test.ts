import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveSessionFace } from "./live-session-face";

/**
 * The keys of what is held for a session's turn end are distinct in every
 * bundle (AFK-3100, Verification standard 2.15). A live session is one per
 * process, on globalThis, and its `whenTurnEnds` keeps one wait a key, so a
 * second held under a key already waiting is dropped. The platform's held
 * tells (`role-wakes.ts`) come from routes (sittings, session tells) and
 * clocks (place next, revives), and the relay's held messages
 * (`peer-messages.ts`) from runners that different bundles made. Loading
 * each module twice under `vi.resetModules` makes two such copies, and what
 * each holds keeps a key of its own. Its own file, because it resets the
 * module registry.
 */
afterEach(() => {
  vi.resetModules();
});

/** A finishing session that records the keys held on it. */
function finishing(): { session: LiveSessionFace; keys: string[] } {
  const keys: string[] = [];
  const session = { id: "session-held", holdsWordsForTurnEnd: () => true, whenTurnEnds: (key: string) => void keys.push(key) } as unknown as LiveSessionFace;
  return { session, keys };
}

describe("keys held for a turn end, across bundles", () => {
  it("are distinct for tells two copies of role-wakes hold on one session", async () => {
    vi.resetModules();
    const route = await import("./role-wakes");
    vi.resetModules();
    const clock = await import("./role-wakes");
    expect(clock.roleWakes).not.toBe(route.roleWakes);
    const { session, keys } = finishing();
    expect(route.roleWakes.holdForTurnEnd(session, {}, async () => undefined)).toBe(true);
    expect(clock.roleWakes.holdForTurnEnd(session, {}, async () => undefined)).toBe(true);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it("are distinct for messages two copies of the relay hold", async () => {
    vi.resetModules();
    const one = await import("./peer-messages");
    vi.resetModules();
    const other = await import("./peer-messages");
    expect(other.heldRelayKey).not.toBe(one.heldRelayKey);
    const keys = [one.heldRelayKey(), other.heldRelayKey(), one.heldRelayKey()];
    expect(new Set(keys).size).toBe(3);
  });
});
