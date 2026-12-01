import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getMacJob, updateMacJob } from "./store/bound/macs";
import { hello, poll, submit } from "./mac-service/coordinator";
import { join } from "./mac-service/joining";
import { mintJoinCode } from "./mac-service/tokens";
import { MAC_ROLES, type MacJob } from "./mac-service/types";
import { fromDevicePoint, simulatorLabel, toDevicePoint, type Rotation } from "./screens-client";
import { listScreens, registerScreen } from "./screens";
// simulators.ts and screens.ts reach runner-link lazily, and some paths here never await it: loaded now, a lazy import never outlives the file.
import "./runner-link";
import {
  appLabel,
  charKey,
  deviceSocketPath,
  idbSocketDir,
  isSimulatorCommand,
  JpegSplitter,
  keptDevice,
  keptDevices,
  appiumSocketPath,
  inspectorSocketPath,
  leaseEndpoints,
  leaseSocketPath,
  listenForLeases,
  noteSimulatorCommand,
  pipeTarget,
  podSockets,
  registerSimulator,
  rotateSimulator,
  simEnv,
  simInputEvents,
  simSocketPath,
  simulatorAct,
  simulatorAppRefusal,
  simulatorUdidRefusal,
  stopSimulator,
  takeLostLeases,
} from "./simulators";

/**
 * A session's simulator (AFK-611): its own device, found by what the session
 * names, driven from its screen in its own portrait points, its Bash calls
 * read for what it did.
 */

const A = "81EB9BF9-8406-4EC6-982C-61C0A2145107";
const B = "4354AA81-C16F-4B65-AD81-BB4527655878";

describe("a session's environment", () => {
  it("names a short socket of its own, inside the 104 bytes a unix socket path may have, and its set", () => {
    const env = simEnv("0b5c6e1e-6f5d-4a8e-9d6c-1f2e3d4c5b6a");
    expect(env.IDB_COMPANION).toBe("/tmp/idb/afk-0b5c6e1e6f5d.sock");
    expect(env.IDB_COMPANION.length).toBeLessThan(104);
    expect(env.AFK_SIM_SET).toMatch(/afk-test-sims\/0b5c6e1e-6f5d-4a8e-9d6c-1f2e3d4c5b6a$/);
    expect(simSocketPath("session-7")).toBe("/tmp/idb/afk-session7.sock");
  });
});

describe("an instance's idb sockets (AFK-1016)", () => {
  it("are the real board's in /tmp/idb itself, and any other store's in a directory of its own there", () => {
    expect(idbSocketDir("postgres://afk@127.0.0.1:5442/afk")).toBe("/tmp/idb");
    expect(idbSocketDir("pglite:")).toBe("/tmp/idb");
    // A copy of the real board knows the real board's leases, sessions and
    // devices, so the names under its directory are the real board's names.
    const copy = idbSocketDir("pglite:/scratch/wt/board");
    expect(copy).toMatch(/^\/tmp\/idb\/[0-9a-f]{8}$/);
    expect(idbSocketDir("postgres://afk@127.0.0.1:5442/afk_tier")).toMatch(/^\/tmp\/idb\/[0-9a-f]{8}$/);
    expect(idbSocketDir("postgres://afk@127.0.0.1:5442/afk_tier")).not.toBe(copy);
    // The same store finds its directory again after a restart, where its runners' IDB_COMPANION points.
    expect(idbSocketDir("pglite:board", "/scratch/wt")).toBe(copy);
    expect(`${copy}/afkd-${A}.sock`.length).toBeLessThan(104);
  });

  it("are named under that directory, on such a store", () => {
    vi.stubEnv("HARNESS_DB", "pglite:/scratch/wt/board");
    try {
      const dir = idbSocketDir();
      expect(dir).not.toBe("/tmp/idb");
      expect(simSocketPath("session-7")).toBe(`${dir}/afk-session7.sock`);
      expect(leaseSocketPath("853b6702-af39")).toBe(`${dir}/afkl-853b6702af39.sock`);
      expect(inspectorSocketPath("853b6702-af39")).toBe(`${dir}/afkw-853b6702af39.sock`);
      expect(appiumSocketPath("853b6702-af39")).toBe(`${dir}/afka-853b6702af39.sock`);
      expect(deviceSocketPath(A)).toBe(`${dir}/afkd-${A}.sock`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a lease its Mac ends (AFK-681)", () => {
  it("leaves the session's screens, and is said once on its next simulator call", async () => {
    listenForLeases();
    const { macId } = await join(mintJoinCode().code);
    const mac = { name: "M5", model: null, memoryGb: 48, host: "127.0.0.1", local: true, agentVersion: "test", buildSlots: 1, simSlots: 1, roles: MAC_ROLES.slice(), leaseUsers: false, unready: null };
    await hello(macId, { ...mac, xcodes: [], runtimes: [], deviceTypes: ["iPhone 17"], devices: [], network: [] }, []);
    const job = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId }, spec: {} });
    await poll(macId, 0);
    await updateMacJob(job.id, { state: "leased", result: { udid: A, name: "iPhone 17" } });
    registerSimulator("lost-1", { leaseId: job.id, macId, udid: A, name: "iPhone 17", size: { w: 402, h: 874 } });
    expect(takeLostLeases("lost-1")).toBeNull();

    await hello(macId, { ...mac, xcodes: [], runtimes: [], deviceTypes: ["iPhone 17"], devices: [], network: [] }, []);
    expect((await getMacJob(job.id))?.state).toBe("released");
    expect((await listScreens("lost-1")).some((s) => s.id === `sim-${job.id}`)).toBe(false);
    expect(takeLostLeases("lost-1")).toMatch(/iPhone 17 .* ended on its Mac: the Mac's agent restarted\. It is no longer yours.*\nCall open_simulator for another\.$/);
    expect(takeLostLeases("lost-1")).toBeNull();
  });

  it("has a socket of its own afk listens on, short enough to be one", () => {
    expect(leaseSocketPath("853b6702-af39-4fed-b891-ce111738154c")).toBe("/tmp/idb/afkl-853b6702af39.sock");
  });

  it("has its web inspector and Appium sockets too, and names Appium only where it was leased with it (AFK-695)", () => {
    const id = "853b6702-af39-4fed-b891-ce111738154c";
    expect(inspectorSocketPath(id)).toBe("/tmp/idb/afkw-853b6702af39.sock");
    expect(appiumSocketPath(id)).toBe("/tmp/idb/afka-853b6702af39.sock");
    expect(leaseEndpoints({ id, result: {} })).toEqual({ companion: "/tmp/idb/afkl-853b6702af39.sock", inspector: "/tmp/idb/afkw-853b6702af39.sock" });
    expect(leaseEndpoints({ id, result: { appium: true } }).appium).toMatch(new RegExp(`/api/macs/jobs/${id}/appium$`));
    // On a hub its session is in a cell's pod, which reaches it at its own $AFK_URL (AFK-965).
    vi.stubEnv("AFK_HUB", "1");
    try {
      expect(leaseEndpoints({ id, result: { appium: true } }).appium).toBe(`/api/macs/jobs/${id}/appium`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a Bash command that opens Simulator.app (AFK-628)", () => {
  it("is refused, pointed at open_simulator, in every form and anywhere in a compound command", () => {
    for (const command of [
      "open -a Simulator",
      'open -a "Simulator"',
      "open -a 'Simulator.app'",
      "open -ga Simulator",
      "open /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      'open -a "$(xcode-select -p)/Applications/Simulator.app"',
      "open -b com.apple.iphonesimulator",
      "xcrun simctl boot X && open -a Simulator",
      "cd till; open -a Simulator; idb ui tap 1 2",
      "(open -a Simulator)",
      "sleep 2\nopen -a Simulator",
      "if true; then open -a Simulator; fi",
    ]) {
      const reason = simulatorAppRefusal(command);
      expect(reason, command).toMatch(/open_simulator/);
      expect(reason).toMatch(/AFK_SIM_SET/);
    }
  });

  it("leaves every other command alone", () => {
    for (const command of [
      `xcrun simctl --set "$AFK_SIM_SET" boot AE3A57C0`,
      "idb ui tap 10 20",
      "open https://example.com",
      "open -a Safari https://example.com",
      "open coverage/index.html",
      "grep -rn open_simulator src",
      'git commit -m "refuse open -a Simulator"',
      "open_simulator",
      "echo reopen -a Simulator",
      "pnpm test",
    ]) {
      expect(simulatorAppRefusal(command), command).toBeNull();
    }
  });
});

describe("what a Bash command did to the device", () => {
  it("knows an idb or simctl call from one that only mentions them", () => {
    expect(isSimulatorCommand("idb ui tap 10 20")).toBe(true);
    expect(isSimulatorCommand(`xcrun simctl --set "$AFK_SIM_SET" install X app.app`)).toBe(true);
    expect(isSimulatorCommand("cd till && idb ui text abc")).toBe(true);
    expect(isSimulatorCommand("grep -r idbClient src")).toBe(false);
    expect(isSimulatorCommand("pnpm test")).toBe(false);
  });

  it("reads the last act, with where a tap landed and the app a launch opened", () => {
    expect(simulatorAct("idb ui tap 120 640")).toEqual({ verb: "tapped", tap: { x: 120, y: 640 } });
    expect(simulatorAct("idb ui tap --duration 0.2 12.5 64")).toEqual({ verb: "tapped", tap: { x: 12.5, y: 64 } });
    expect(simulatorAct("idb ui text 'jess' && idb ui tap 30 40")).toEqual({ verb: "tapped", tap: { x: 30, y: 40 } });
    expect(simulatorAct("idb ui swipe 10 400 300 400")).toEqual({ verb: "swiped" });
    expect(simulatorAct(`xcrun simctl --set "$AFK_SIM_SET" launch AE3A57C0 com.acme.shop.till`)).toEqual({
      verb: "opened",
      app: "com.acme.shop.till",
    });
    expect(simulatorAct("xcrun simctl --set x list devices")).toBeNull();
  });

  it("names an app by the last part of its bundle id", () => {
    expect(appLabel("com.acme.shop.till")).toBe("till");
    expect(appLabel(null)).toBeNull();
    expect(simulatorLabel({ name: "iPhone 16", app: "till" })).toBe("iPhone 16 · till");
    expect(simulatorLabel({ name: "iPhone 16", app: null })).toBe("iPhone 16");
  });
});

describe("a simulator in the session's screens", () => {
  it("is one screen per lease, each turned on its own, the newest getting the session's acts", async () => {
    registerScreen("s-two", null);
    const first = registerSimulator("s-two", { leaseId: "one", udid: A, name: "iPhone 17", size: { w: 402, h: 874 } });
    const second = registerSimulator("s-two", { leaseId: "two", udid: A, name: "iPad Pro 13-inch", size: { w: 1032, h: 1376 } });
    expect(rotateSimulator("s-two", `sim-${first}`)).toBe(true);
    noteSimulatorCommand("s-two", "idb ui tap 10 20");
    const shown = await listScreens("s-two");
    expect(shown.map((x) => x.id)).toEqual(["sim-one", "sim-two"]);
    expect(shown.map((x) => (x.kind === "simulator" ? x.rotation : null))).toEqual([90, 0]);
    expect(shown.map((x) => (x.kind === "simulator" ? x.lastAction?.verb ?? null : null))).toEqual([null, "tapped"]);
    expect(second).toBe("two");
    await stopSimulator("s-two");
    expect(await listScreens("s-two")).toEqual([]);
  });

  it("gives each act to the lease whose socket its command names, else the newest, whatever --udid says", async () => {
    registerScreen("s-named", null);
    registerSimulator("s-named", { leaseId: "till", udid: A, name: "iPhone SE", size: { w: 375, h: 667 }, companion: "/tmp/idb/afkl-till.sock" });
    registerSimulator("s-named", { leaseId: "pad", udid: B, name: "iPad (A16)", size: { w: 820, h: 1180 }, companion: "/tmp/idb/afkl-pad.sock" });
    const verbs = async () =>
      (await listScreens("s-named")).map((x) => (x.kind === "simulator" ? x.lastAction?.verb ?? null : null));
    noteSimulatorCommand("s-named", "idb --companion /tmp/idb/afkl-till.sock ui tap 10 20");
    expect(await verbs()).toEqual(["tapped", null]);
    noteSimulatorCommand("s-named", `idb --companion ${deviceSocketPath(A)} ui text hi && idb --companion /tmp/idb/afkl-pad.sock ui swipe 1 2 3 4`);
    expect(await verbs()).toEqual(["typed", "swiped"]);
    noteSimulatorCommand("s-named", `idb ui button HOME --udid ${A}`);
    expect(await verbs()).toEqual(["typed", "pressed a button"]);
    await stopSimulator("s-named");
  });

  it("is reached by its udid's own socket while a lease holds it, and the socket goes with the last one", async () => {
    registerScreen("s-dev", null);
    registerSimulator("s-dev", { leaseId: "dev-1", udid: B, name: "iPad (A16)", size: { w: 820, h: 1180 }, companion: "/tmp/idb/afkl-dev1.sock" });
    expect(deviceSocketPath(B)).toBe(`/tmp/idb/afkd-${B}.sock`);
    expect(existsSync(deviceSocketPath(B))).toBe(true);
    await stopSimulator("s-dev");
    expect(existsSync(deviceSocketPath(B))).toBe(false);
  });

  it("is offered in a session's pod at the same paths, each piped only to that session's own lease (AFK-965)", async () => {
    registerScreen("s-pod", null);
    registerSimulator("s-pod", { leaseId: "pod-1", udid: A, name: "iPhone 17", size: { w: 402, h: 874 }, companion: "/tmp/idb/afkl-pod1.sock", inspector: "/tmp/idb/afkw-pod1.sock" });
    registerSimulator("s-pod", { leaseId: "pod-2", udid: B, name: "iPad (A16)", size: { w: 820, h: 1180 }, companion: "/tmp/idb/afkl-pod2.sock" });
    registerSimulator("s-other", { leaseId: "other-1", udid: "11111111-2222-3333-4444-555555555555", name: "iPhone 17", size: { w: 402, h: 874 }, companion: "/tmp/idb/afkl-other1.sock" });
    expect(podSockets("s-pod")).toEqual([
      simSocketPath("s-pod"),
      "/tmp/idb/afkl-pod1.sock",
      "/tmp/idb/afkw-pod1.sock",
      deviceSocketPath(A),
      "/tmp/idb/afkl-pod2.sock",
      deviceSocketPath(B),
    ]);
    const at = (name: string) => {
      const t = pipeTarget("s-pod", name);
      return t ? [t.lease.leaseId, t.to] : null;
    };
    // IDB_COMPANION's reaches the newest, as the relay does.
    expect(at(path.basename(simSocketPath("s-pod")))).toEqual(["pod-2", "companion"]);
    expect(at("afkl-pod1.sock")).toEqual(["pod-1", "companion"]);
    expect(at("afkw-pod1.sock")).toEqual(["pod-1", "inspector"]);
    expect(at(`afkd-${A}.sock`)).toEqual(["pod-1", "companion"]);
    // Another session's socket, or one that names nothing, reaches nothing.
    expect(at("afkl-other1.sock")).toBeNull();
    expect(at("afkd-11111111-2222-3333-4444-555555555555.sock")).toBeNull();
    expect(at(path.basename(simSocketPath("s-other")))).toBeNull();
    expect(at("afka-pod1.sock")).toBeNull();
    await stopSimulator("s-pod");
    await stopSimulator("s-other");
    expect(podSockets("s-pod")).toEqual([simSocketPath("s-pod")]);
  });

  it("refuses an idb call whose --udid names a device it would not reach, saying how to reach it", async () => {
    registerScreen("s-udid", null);
    registerSimulator("s-udid", { leaseId: "till", udid: A, name: "iPhone SE", size: { w: 375, h: 667 }, companion: "/tmp/idb/afkl-till.sock" });
    expect(simulatorUdidRefusal("s-udid", `idb ui tap 1 2 --udid ${A}`)).toBeNull();
    registerSimulator("s-udid", { leaseId: "pad", udid: B, name: "iPad (A16)", size: { w: 820, h: 1180 }, companion: "/tmp/idb/afkl-pad.sock" });
    const refusal = simulatorUdidRefusal("s-udid", `cd x && idb ui tap 1 2 --udid ${A.toLowerCase()}`);
    expect(refusal).toContain("would reach your newest device, iPad (A16)");
    expect(refusal).toContain(`idb --companion /tmp/idb/afkd-${A}.sock`);
    expect(simulatorUdidRefusal("s-udid", `idb ui tap 1 2 --udid ${B}`)).toBeNull();
    expect(simulatorUdidRefusal("s-udid", `idb --companion ${deviceSocketPath(A)} ui tap 1 2 --udid ${A}`)).toBeNull();
    expect(simulatorUdidRefusal("s-udid", `idb ui tap 1 2 --udid 00000000-0000-0000-0000-000000000000`)).toBeNull();
    expect(simulatorUdidRefusal("s-udid", `xcrun simctl --set s io ${A} screenshot a.png`)).toBeNull();
    await stopSimulator("s-udid");
  });

  it("is listed beside the browser with its app, its turn and the session's last tap, under the same control", async () => {
    registerScreen("s-strip", null);
    const lease = registerSimulator("s-strip", { udid: A, name: "iPhone 16", size: { w: 393, h: 852 } });
    noteSimulatorCommand("s-strip", "xcrun simctl --set s launch X com.acme.shop.till");
    expect(rotateSimulator("s-strip", `sim-${lease}`)).toBe(true);
    expect(await listScreens("s-strip")).toEqual([
      {
        id: `sim-${lease}`,
        kind: "simulator",
        name: "iPhone 16",
        app: "till",
        size: { w: 393, h: 852 },
        rotation: 90,
        lastAction: { verb: "opened", at: expect.any(String) },
        control: false,
        waiting: false,
      },
    ]);
    await stopSimulator("s-strip");
    expect(await listScreens("s-strip")).toEqual([]);
    expect(rotateSimulator("s-strip")).toBe(false);
  });
});

describe("a press on a turned picture", () => {
  const size = { w: 393, h: 852 };
  const turns: Rotation[] = [0, 90, 180, 270];

  it("lands where the device's portrait picture has that point, at every turn", () => {
    // The device's top left, wherever the turn puts it on the screen.
    expect(toDevicePoint(0, 0, 0, size)).toEqual({ x: 0, y: 0 });
    expect(toDevicePoint(1, 0, 90, size)).toEqual({ x: 0, y: 0 });
    expect(toDevicePoint(1, 1, 180, size)).toEqual({ x: 0, y: 0 });
    expect(toDevicePoint(0, 1, 270, size)).toEqual({ x: 0, y: 0 });
  });

  it("rings where it was tapped: the mapping and its inverse agree", () => {
    for (const turn of turns) {
      const { u, v } = fromDevicePoint(100, 700, turn, size);
      expect(toDevicePoint(u, v, turn, size)).toEqual({ x: 100, y: 700 });
    }
  });
});

describe("a viewer's input, as HID events", () => {
  const size = { w: 393, h: 852 };

  it("is a touch down and up for a tap, inside the device only", () => {
    expect(simInputEvents({ t: "tap", x: 100, y: 200 }, size)).toEqual([
      { press: { action: { touch: { point: { x: 100, y: 200 } } }, direction: "DOWN" } },
      { press: { action: { touch: { point: { x: 100, y: 200 } } }, direction: "UP" } },
    ]);
    expect(simInputEvents({ t: "tap", x: 500, y: 200 }, size)).toBeNull();
    expect(simInputEvents({ t: "tap", x: "1", y: 2 }, size)).toBeNull();
  });

  it("is one swipe for a drag, its duration bounded", () => {
    expect(simInputEvents({ t: "swipe", x1: 10, y1: 400, x2: 300, y2: 400, duration: 9 }, size)).toEqual([
      { swipe: { start: { x: 10, y: 400 }, end: { x: 300, y: 400 }, duration: 2, delta: 10 } },
    ]);
  });

  it("presses Home, and nothing else a viewer names", () => {
    expect(simInputEvents({ t: "button", button: "HOME" }, size)).toHaveLength(2);
    expect(simInputEvents({ t: "button", button: "LOCK" }, size)).toBeNull();
  });

  it("types text through idb's own key map, shifting what needs it", () => {
    expect(charKey("a")).toEqual({ code: 4, shift: false });
    expect(charKey("A")).toEqual({ code: 4, shift: true });
    expect(charKey("@")).toEqual({ code: 31, shift: true });
    expect(charKey("0")).toEqual({ code: 39, shift: false });
    expect(charKey("é")).toBeNull();
    const events = simInputEvents({ t: "text", text: "Hi" }, size)!;
    expect(events).toHaveLength(6);
    expect(events[0]).toEqual({ press: { action: { key: { keycode: 225 } }, direction: "DOWN" } });
  });

  it("takes the browser screen's keys: Return and Backspace by keycode, text on key-down, key-ups dropped", () => {
    expect(simInputEvents({ t: "key", type: "rawKeyDown", key: "Backspace" }, size)).toEqual([
      { press: { action: { key: { keycode: 42 } }, direction: "DOWN" } },
      { press: { action: { key: { keycode: 42 } }, direction: "UP" } },
    ]);
    expect(simInputEvents({ t: "key", type: "keyDown", key: "Enter", text: "\r" }, size)![0]).toEqual({
      press: { action: { key: { keycode: 40 } }, direction: "DOWN" },
    });
    expect(simInputEvents({ t: "key", type: "keyDown", key: "b", text: "b" }, size)).toHaveLength(2);
    expect(simInputEvents({ t: "key", type: "keyUp", key: "b" }, size)).toEqual([]);
    expect(simInputEvents({ t: "mouse", type: "mousePressed", x: 1, y: 1 }, size)).toBeNull();
  });
});

describe("sim-video's MJPEG stream", () => {
  const jpeg = (body: number[]) =>
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xda, 0x00, 0x02, ...body, 0xff, 0xd9]);

  it("splits into whole frames, however the chunks fall", () => {
    const one = jpeg([1, 2, 3]);
    const two = jpeg([4, 0xff, 0x00, 5]);
    const stream = Buffer.concat([one, two]);
    const splitter = new JpegSplitter();
    const frames = [...splitter.push(stream.subarray(0, 7)), ...splitter.push(stream.subarray(7, 20)), ...splitter.push(stream.subarray(20))];
    expect(frames).toEqual([one, two]);
  });

  it("is not ended early by an EOI inside a segment before the scan, an EXIF thumbnail's", () => {
    const exif = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x06, 0xff, 0xd9, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 9, 0xff, 0xd9]);
    expect(new JpegSplitter().push(exif)).toEqual([exif]);
  });
});

describe("the device a session kept (AFK-996)", () => {
  const lease = (id: string, result: Record<string, unknown>) =>
    ({ id, kind: "simulator", state: "released", spec: {}, result: { udid: `U-${id}`, ...result } }) as unknown as MacJob;

  it("is its newest given back, never one it deleted", () => {
    expect(keptDevice([lease("a", {}), lease("b", {})])?.id).toBe("b");
    expect(keptDevice([lease("a", {}), lease("b", { discarded: true })])?.id).toBe("a");
    expect(keptDevice([lease("b", { discarded: true })])).toBeNull();
  });

  it("is every device its last give-back kept, oldest first, less one already booted again (AFK-2072)", () => {
    const at = (t: string) => ({ keptAt: t });
    const four = [lease("a", at("1")), lease("b", at("2")), lease("c", at("2")), lease("d", at("2"))];
    expect(keptDevices(four).map((j) => j.id)).toEqual(["b", "c", "d"]);
    // One the session discarded is not among them.
    expect(keptDevices([...four.slice(0, 3), lease("d", { ...at("2"), discarded: true })]).map((j) => j.id)).toEqual(["b", "c"]);
    // One a later lease booted again is spent.
    const again = { id: "e", kind: "simulator", state: "leased", spec: { resume: "U-c" }, result: {} } as unknown as MacJob;
    expect(keptDevices([...four, again]).map((j) => j.id)).toEqual(["b", "d"]);
    // A give-back from before the stamp: the newest, as before.
    expect(keptDevices([lease("a", {}), lease("b", {})]).map((j) => j.id)).toEqual(["b"]);
    expect(keptDevices([])).toEqual([]);
  });
});
