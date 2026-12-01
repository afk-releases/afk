// AFK-11908. afk's server POSTs to whatever endpoint a push subscription
// names, so it takes one only on a browser push service's own host.

import { afterEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => vi.fn());
vi.mock("web-push", () => ({
  default: {
    generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
    setVapidDetails: () => {},
    sendNotification: sent,
  },
}));

const { deletePushDevice, listPushDevices, savePushDevice } = await import("@/lib/store/bound/push");
const { pushEndpointAllowed, sendTestNotification } = await import("@/lib/push");
const { POST } = await import("./route");

afterEach(async () => {
  for (const d of await listPushDevices()) await deletePushDevice(d.endpoint);
  sent.mockReset();
});

const subscribe = (endpoint: string) =>
  POST(
    new Request("http://x/api/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint, keys: { p256dh: "k", auth: "a" } }),
    }),
  );

const ALLOWED = [
  "https://fcm.googleapis.com/fcm/send/abc",
  "https://android.googleapis.com/gcm/send/abc",
  "https://web.push.apple.com/QGx",
  "https://updates.push.services.mozilla.com/wpush/v2/abc",
  "https://wns2-db5p.notify.windows.com/w/?token=abc",
];

const REFUSED = {
  http: "http://fcm.googleapis.com/fcm/send/abc",
  "another port": "https://fcm.googleapis.com:8443/fcm/send/abc",
  "port 443 spelled out to another host": "https://evil.test:443/x",
  "a lookalike suffix": "https://push.apple.com.evil.test/x",
  "a lookalike prefix": "https://evilpush.apple.com/x",
  "the bare apex": "https://push.apple.com/x",
  "a lookalike of an exact host": "https://fcm.googleapis.com.evil.test/x",
  "an IPv4 literal": "https://169.254.169.254/latest",
  "an IPv6 literal": "https://[::1]/x",
  "a userinfo URL": "https://user:pw@fcm.googleapis.com/fcm/send/abc",
  "a username alone": "https://evil.test@fcm.googleapis.com/fcm/send/abc",
  "a cluster name": "https://afk-pg.afk.svc.cluster.local/x",
  "not a URL": "fcm.googleapis.com/fcm/send/abc",
};

describe("which push endpoints afk's server sends to", () => {
  it("takes each browser push service's own host", () => {
    for (const e of ALLOWED) expect(pushEndpointAllowed(e), e).toBe(true);
  });

  it("refuses everything else", () => {
    for (const [why, e] of Object.entries(REFUSED)) expect(pushEndpointAllowed(e), why).toBe(false);
  });
});

describe("POST /api/push", () => {
  it("refuses another endpoint with 400, saving nothing and sending nothing", async () => {
    for (const [why, e] of Object.entries(REFUSED)) {
      expect((await subscribe(e)).status, why).toBe(400);
    }
    expect(await listPushDevices()).toEqual([]);
    expect(sent).not.toHaveBeenCalled();
  });

  it("saves a push service's endpoint and sends it the test", async () => {
    sent.mockResolvedValue({ statusCode: 201, body: "", headers: {} });
    expect((await subscribe(ALLOWED[0])).status).toBe(200);
    expect((await listPushDevices()).map((d) => d.endpoint)).toEqual([ALLOWED[0]]);
    expect(sent.mock.calls.map(([sub]) => sub.endpoint)).toEqual([ALLOWED[0]]);
  });
});

describe("a device saved before the check", () => {
  it("is never sent to, and its row goes", async () => {
    sent.mockResolvedValue({ statusCode: 201, body: "", headers: {} });
    await savePushDevice("https://10.0.0.5:8200/v1/sys", "k", "a", "planted", "p-1");
    await savePushDevice(ALLOWED[2], "k", "a", "Safari on iPhone", "p-1");
    expect(await sendTestNotification()).toBe(1);
    expect(sent.mock.calls.map(([sub]) => sub.endpoint)).toEqual([ALLOWED[2]]);
    expect((await listPushDevices()).map((d) => d.label)).toEqual(["Safari on iPhone"]);
  });
});
