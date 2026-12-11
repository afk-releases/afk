// AFK-456. Every push afk sends is kept, with what each device made of it,
// and every session push withheld when its grace is up is kept with why.

import { afterEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => vi.fn());
vi.mock("web-push", () => ({
  default: {
    generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
    setVapidDetails: () => {},
    sendNotification: sent,
  },
}));

const { listPushLog } = await import("@/lib/store/bound/push-log");
const { deletePushDevice, listPushDevices, savePushDevice } = await import("@/lib/store/bound/push");
const { inboxWithheld, notifyInbox, notifySessionWaiting, sendTestNotification, sessionWarrant } = await import("./push");

afterEach(async () => {
  for (const d of await listPushDevices()) await deletePushDevice(d.endpoint);
  sent.mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("the push record", () => {
  it("keeps a push with each device's status or error, and never an endpoint", async () => {
    const since = new Date().toISOString();
    await savePushDevice("https://fcm.googleapis.com/fcm/send/abc", "k", "a", "Chrome on Mac", "p-1");
    await savePushDevice("https://web.push.apple.com/gone", "k", "a", "Safari on iPhone", "p-1");
    sent.mockImplementation(async (sub: { endpoint: string }) => {
      if (sub.endpoint.includes("apple")) throw Object.assign(new Error("Received unexpected response code"), { statusCode: 410, body: "unsubscribed" });
      return { statusCode: 201, body: "", headers: {} };
    });
    expect(await sendTestNotification()).toBe(1);
    const [entry] = (await listPushLog(since)).filter((e) => e.kind === "test");
    expect(entry).toMatchObject({ sent: true, reason: null, tag: "afk-test", title: "afk", url: "/", error: null });
    expect(entry.devices).toEqual(
      expect.arrayContaining([
        { label: "Chrome on Mac", personId: "p-1", service: "fcm.googleapis.com", status: 201, error: null },
        { label: "Safari on iPhone", personId: "p-1", service: "web.push.apple.com", status: 410, error: "unsubscribed" },
      ]),
    );
    expect(JSON.stringify(entry)).not.toContain("/fcm/send/abc");
    // The 410 reaped its device, as it always did.
    expect((await listPushDevices()).map((d) => d.label)).toEqual(["Chrome on Mac"]);
  });

  it("keeps a send that reached no device", async () => {
    const since = new Date().toISOString();
    expect(await sendTestNotification()).toBe(0);
    expect((await listPushLog(since)).filter((e) => e.kind === "test")).toMatchObject([{ sent: true, devices: [] }]);
  });

  it("keeps a session push withheld when its grace is up, with why", async () => {
    vi.useFakeTimers();
    const since = new Date().toISOString();
    notifySessionWaiting("s-viewed", () => sessionWarrant({ movedOn: false, viewer: true, notYourTurn: false }));
    notifySessionWaiting("s-waiting", () => null, () => ({ state: "waiting", line: "on its sweep", read: false }));
    notifySessionWaiting("s-read", () => null, () => ({ state: "finished", line: "landed", read: true }));
    await vi.advanceTimersByTimeAsync(20_000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect((await listPushLog(since)).filter((e) => e.kind === "session_waiting")).toHaveLength(3));
    const kept = (await listPushLog(since)).filter((e) => e.kind === "session_waiting");
    expect(Object.fromEntries(kept.map((e) => [e.sessionId, [e.sent, e.reason, e.tag]]))).toEqual({
      "s-viewed": [false, "viewer", "session-s-viewed"],
      "s-waiting": [false, "waiting", "session-s-waiting"],
      "s-read": [false, "finished_read", "session-s-read"],
    });
  });

  it("keeps an Inbox item withheld, after the item is gone", async () => {
    const since = new Date().toISOString();
    await inboxWithheld("questions:t1", "seen");
    expect((await listPushLog(since)).filter((e) => e.kind === "inbox")).toMatchObject([
      { sent: false, reason: "seen", keys: ["questions:t1"], coalesced: false },
    ]);
  });

  it("names the one person an Inbox push was sent to, and nobody on a push to several or to every device (AFK-13836)", async () => {
    // On a hub, as people's devices are, so working out whose devices never reads a Mac's person.
    vi.stubEnv("AFK_HUB", "1");
    const since = new Date().toISOString();
    await savePushDevice("https://fcm.googleapis.com/fcm/send/kim", "k", "a", "Chrome on Mac", "p-kim");
    sent.mockResolvedValue({ statusCode: 201, body: "", headers: {} });
    const push = (tag: string) => ({ title: "Sam", body: "Preset a tip?", url: "/inbox", tag, keys: [tag] });
    expect(await notifyInbox(push("inbox:kim"), ["p-kim"])).toBe(1);
    // A device of theirs or not, the row names them.
    expect(await notifyInbox(push("inbox:lee"), ["p-lee"])).toBe(0);
    await notifyInbox(push("inbox:both"), ["p-kim", "p-lee"]);
    await notifyInbox(push("inbox:all"), null);
    const kept = (await listPushLog(since)).filter((e) => e.kind === "inbox");
    expect(Object.fromEntries(kept.map((e) => [e.tag, [e.sent, e.personId]]))).toEqual({
      "inbox:kim": [true, "p-kim"],
      "inbox:lee": [true, "p-lee"],
      "inbox:both": [true, null],
      "inbox:all": [true, null],
    });
  });

  it("names the reasons a session's buzz is withheld, in order", () => {
    expect(sessionWarrant({ movedOn: true, viewer: true, notYourTurn: true })).toBe("moved_on");
    expect(sessionWarrant({ movedOn: false, viewer: true, notYourTurn: true })).toBe("viewer");
    expect(sessionWarrant({ movedOn: false, viewer: false, notYourTurn: true })).toBe("not_your_turn");
    expect(sessionWarrant({ movedOn: false, viewer: false, notYourTurn: false })).toBeNull();
  });
});
