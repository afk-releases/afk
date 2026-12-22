import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createSocket } from "node:dgram";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { MacHello } from "../src/lib/mac-service/types.ts";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { macCommonName as hubMacCommonName } from "../src/lib/cells/certificates.ts";
import { DOOR_CN, DOOR_REQUEST_INFO, doorKey, RENEW_ANSWERS, renewAnswers, requestInfo } from "../src/lib/cells/door.fixture.ts";
import { MAC_JOIN, MAC_RENEWAL } from "../src/lib/mac-service/requests.ts";
import { readFields } from "../src/lib/wire-read.ts";
import {
  certificateRequest,
  doorFiles,
  macCommonName,
  renewDue,
  p12ExportArgs,
  fetchIssuer,
  issuerUrl,
  makeP12,
  readProfilePlist,
  withFetchCredential,
  Agent,
  appiumCaps,
  forwardEnv,
  forwardsOf,
  holdSlot,
  SLOT_IN_USE_MS,
  slotEvictions,
  companionRoot,
  inspectorSocketIn,
  launchdSimOf,
  safeJobId,
  simOpCalls,
  pasteboardRequest,
  failureOf,
  schemeApp,
  strayAppiums,
  testRunnerEnv,
  withoutActions,
  type TargetSettings,
  companionSocket,
  strayCompanions,
  lpRequestId,
  mergePrinters,
  parseBrowse,
  parseDevicectl,
  parseLpstatE,
  parseTurn,
  parsePrinterOverrides,
  parseResolve,
  parseArp,
  parseVendorReply,
  broadcastAddresses,
  sweepUdp,
  VENDOR_DISCOVERY,
  pickSource,
  refToResolve,
  slotsFor,
  readPeaks,
  withPeak,
  parseTop,
  uidMemory,
  treeMemory,
  vmStatInUse,
  MemoryWatch,
  PEAKS_KEPT,
  streamUrl,
  tail,
  inTurns,
  versionMatches,
  xcodeFor,
  type Device,
  testSummary,
} from "./agent.mts";

/**
 * The Mac service's agent (AFK-646): the parts of it that decide, held here;
 * the rest is xcrun and git, driven live.
 */

const device = (over: Partial<Device>): Device => ({ udid: "", name: "iPhone 16", state: "Shutdown", ...over });
const A = "81EB9BF9-8406-4EC6-982C-61C0A2145107";
const B = "76579E91-7178-4D65-8B98-49E32594564F";
const C = "84B4DDCF-B46E-4D22-B46A-6815AD2372D3";

describe("the device a lease clones", () => {
  const devices = [
    device({ udid: A, name: "iPhone SE (3rd generation)" }),
    device({ udid: B, name: "iPhone 16", state: "Booted" }),
    device({ udid: C, name: "iPhone 16 Plus" }),
  ];

  it("is found by udid, in either case, or by its exact name", () => {
    expect(pickSource(devices, A.toLowerCase())).toMatchObject({ udid: A });
    expect(pickSource(devices, "iPhone 16 Plus")).toMatchObject({ udid: C });
  });

  it("is refused while booted, since simctl will not clone one", () => {
    const why = pickSource(devices, B);
    expect(typeof why).toBe("string");
    expect(why).toContain("booted");
  });

  it("is refused where nothing has that name, or two devices share it", () => {
    expect(pickSource(devices, "iPad")).toMatch(/no simulator on this Mac/);
    const twins = [...devices, device({ udid: "11111111-2222-3333-4444-555555555555", name: "iPhone 16 Plus" })];
    expect(pickSource(twins, "iPhone 16 Plus")).toMatch(/2 simulators are named/);
  });
});

describe("a Mac's slots (AFK-9846)", () => {
  const GiB = 1024;
  const none = { build: [], sim: [], idle: [] };

  it("stand at 24 GB a build and 12 GB a lease over half its memory each until it has its readings, and say so", () => {
    expect(slotsFor(48 * GiB, none)).toMatchObject({ builds: 1, sims: 2 });
    expect(slotsFor(32 * GiB, none)).toMatchObject({ builds: 1, sims: 1 });
    expect(slotsFor(8 * GiB, none)).toMatchObject({ builds: 1, sims: 1 });
    expect(slotsFor(48 * GiB, none).said).toBe("1 builds (unread, 0 of 5 readings, standing at 24576 MiB), 2 simulators (unread, 0 of 5 readings, standing at 12288 MiB), from 49152 MiB less 0 MiB idle");
  });

  it("rest on the highest of its own readings once a kind has five, after the most it held idle", () => {
    const peaks = { build: [6000, 9000, 7000, 8000, 5000], sim: [2000, 2500, 3000, 2200], idle: [6000, 8000, 7000] };
    const s = slotsFor(48 * GiB, peaks);
    // (49152 - 8000) / 2 = 20576: two builds of 9000, and leases still at the stand-in's 12288.
    expect(s).toMatchObject({ builds: 2, sims: 1 });
    expect(s.said).toBe("2 builds (derived from 5 readings, the highest 9000 MiB), 1 simulators (unread, 4 of 5 readings, standing at 12288 MiB), from 49152 MiB less 8000 MiB idle");
    expect(slotsFor(48 * GiB, { ...peaks, sim: [...peaks.sim, 2400] })).toMatchObject({ builds: 2, sims: 6 });
  });

  it("on a VM host, count a build at its VM's size, as its readings are", () => {
    expect(slotsFor(32 * GiB, { build: [8192, 8192, 8192, 8192, 8192], sim: [], idle: [6000] }).builds).toBe(1);
    expect(slotsFor(48 * GiB, { build: [8192, 8192, 8192, 8192, 8192], sim: [], idle: [6000] }).builds).toBe(2);
  });

  it("offer one of each however little is left", () => {
    expect(slotsFor(8 * GiB, { build: [9000, 9000, 9000, 9000, 9000], sim: [9000, 9000, 9000, 9000, 9000], idle: [10 * GiB] })).toMatchObject({ builds: 1, sims: 1 });
  });
});

describe("a Mac's memory readings (AFK-9846)", () => {
  it("are read from their file as lists of numbers at or above 0, and anything else as none", () => {
    expect(readPeaks(null)).toEqual({ build: [], sim: [], idle: [] });
    expect(readPeaks("not json")).toEqual({ build: [], sim: [], idle: [] });
    expect(readPeaks(JSON.stringify({ build: [1, -2, "3", null, 4.5], sim: "x", idle: [7] }))).toEqual({ build: [1, 4.5], sim: [], idle: [7] });
  });

  it("keep the newest of each kind, the oldest dropped", () => {
    let peaks = readPeaks(null);
    for (let i = 0; i < PEAKS_KEPT + 3; i++) peaks = withPeak(peaks, "sim", i);
    expect(peaks.sim).toHaveLength(PEAKS_KEPT);
    expect(peaks.sim[0]).toBe(3);
    expect(peaks.build).toEqual([]);
  });

  // As `top -l 1 -stats pid,ppid,uid,mem` printed it in a VM on the M4 (AFK-9846), its header cut short.
  const top = ["Processes: 781 total, 184 running, 1 stuck, 596 sleeping, 2913 threads", "PhysMem: 8024M used (1628M wired, 1653M compressor), 155M unused.", "", "PID   PPID UID MEM  ", "1     0    0   12M", "10    1    501 1024K", "11    10   501 2048K+", "12    11   600 4096K-", "13    1    600 8M", "14    12   600 512B", "15    1    501 1.5G"].join("\n");

  it("sum a uid's processes' footprints, or a tree's, from top, whatever unit each is in", () => {
    const rows = parseTop(top);
    expect(rows).toHaveLength(7);
    expect(rows[0]).toEqual({ pid: 1, ppid: 0, uid: 0, kib: 12 * 1024 });
    expect(uidMemory(rows, 600)).toBe(4096 + 8192 + 0.5);
    expect(uidMemory(rows, 501)).toBe(1024 + 2048 + 1.5 * 1024 * 1024);
    // 10 and everything under it, whoever runs it; a pid that has gone counts nothing.
    expect(treeMemory(rows, [10])).toBe(1024 + 2048 + 4096 + 0.5);
    expect(treeMemory(rows, [12, 14, 99])).toBe(4096.5);
    expect(treeMemory(rows, [])).toBe(0);
  });

  it("read macOS's memory in use from vm_stat: wired, anonymous and compressed, without the file cache", () => {
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               12345.",
      "Pages active:                            200000.",
      "Pages wired down:                        150000.",
      "File-backed pages:                       180000.",
      "Anonymous pages:                         215000.",
      "Pages stored in compressor:              300000.",
      "Pages occupied by compressor:            100000.",
    ].join("\n");
    expect(vmStatInUse(vmStat)).toBe(((150000 + 215000 + 100000) * 16384) / 1024);
    expect(vmStatInUse(vmStat.replace(/Anonymous.*\n/, ""))).toBeNull();
    expect(vmStatInUse("")).toBeNull();
  });

  it("keep a job's highest reading, read at once, each tick and a last time, and none where nothing read", async () => {
    const said = [1024, null, 4096, 2048];
    let i = 0;
    let ticked = () => {};
    const third = new Promise<void>((r) => (ticked = r));
    const w = new MemoryWatch(async () => {
      if (i === 2) ticked();
      return said[i++] ?? 512;
    }).start(1);
    await third;
    expect(await w.finish()).toBe(4);
    const reads = i;
    await new Promise((r) => setTimeout(r, 10));
    expect(i).toBe(reads);
    expect(await new MemoryWatch(async () => null).start().finish()).toBeNull();
    expect(
      await new MemoryWatch(async () => {
        throw new Error("top went");
      })
        .start()
        .finish(),
    ).toBeNull();
  });
});

describe("the Xcode a job runs with", () => {
  const xcodes = [
    { version: "16.4", path: "/Applications/Xcode-16.4.app", selected: false },
    { version: "26.3", path: "/Applications/Xcode.app", selected: true },
  ];
  it("is the one it needs, by version prefix", () => {
    expect(xcodeFor(xcodes, "16")?.path).toBe("/Applications/Xcode-16.4.app");
    expect(xcodeFor(xcodes, "15")).toBeNull();
    expect(versionMatches("26.3.1", "26.3")).toBe(true);
    expect(versionMatches("26.3", "26.3.1")).toBe(false);
  });
  it("else the selected one", () => {
    expect(xcodeFor(xcodes, undefined)?.version).toBe("26.3");
  });
});

describe("what a build checks out", () => {
  it("is a commit as given, or a branch on afk's remote", () => {
    expect(refToResolve("5da6b3e")).toBe("5da6b3e^{commit}");
    expect(refToResolve("main")).toBe("refs/remotes/afk/main");
    expect(refToResolve("refs/heads/s/SHOP-1/x")).toBe("refs/remotes/afk/s/SHOP-1/x");
  });
});

describe("where a lease's companion listens (AFK-681)", () => {
  it("is a short Unix socket per lease, in afk's own directory, never a port", () => {
    const socket = companionSocket("0d2e9c4a-7b1f-4e55-9a3c-1f2e3d4c5b6a", "/var/folders/k2/m3tp7w3d7lx4y0mxwtdjg93r0000gn/T/afk-companions");
    expect(socket).toBe("/var/folders/k2/m3tp7w3d7lx4y0mxwtdjg93r0000gn/T/afk-companions/0d2e9c4a7b1f4e55.sock");
    expect(Buffer.byteLength(socket)).toBeLessThan(104);
  });

  it("is in a directory of each agent's own, short enough for its sockets", () => {
    expect(companionRoot("/Users/avery/.afk")).not.toBe(companionRoot("/tmp/scratch/home"));
    expect(Buffer.byteLength(companionSocket("0d2e9c4a-7b1f-4e55-9a3c-1f2e3d4c5b6a", companionRoot("/Users/avery/.afk")))).toBeLessThan(104);
  });

  it("is stopped at start where an earlier run left it, and nobody else's is", () => {
    const bin = "/Users/avery/.afk/tools/idb-companion-1.6.6/idb_companion";
    const root = "/var/folders/k2/x/T/afk-companions-1a2b3c4d";
    const ps = [
      `  73267 ${bin} --udid 9BEAE9E9-138D-4A9C-B402-321E05107697 --device-set-path /s --grpc-domain-sock ${root}/4ad1d46070eb4cab.sock`,
      `  73300 /tmp/scratch/tools/idb-companion-1.6.6/idb_companion --udid A --grpc-domain-sock ${root}/other.sock`,
      `  73301 ${bin} --udid B --grpc-domain-sock /var/folders/k2/x/T/afk-companions-ffffffff/b.sock`,
      `  73302 ${bin} --udid C --only simulator --grpc-port 10882`,
      `  73303 node /Users/avery/.afk/mac-agent/agent.mts`,
    ].join("\n");
    expect(strayCompanions(ps, bin, root)).toEqual([73267]);
  });
});

describe("where a picture is sent", () => {
  it("is the side port directly on afk's own Mac, through Serve's /ws mount from another", () => {
    expect(streamUrl("http://127.0.0.1:2351", true, 61234, "/mac-stream/v")).toBe("ws://127.0.0.1:61234/mac-stream/v");
    expect(streamUrl("https://m5.tailnet.ts.net", false, 61234, "/mac-stream/v")).toBe("wss://m5.tailnet.ts.net/ws/mac-stream/v");
  });
});

describe("a log's tail", () => {
  it("is cut at a line", () => {
    expect(tail("one\ntwo\nthree", 8)).toBe("three");
    expect(tail("short", 100)).toBe("short");
  });
});

describe("the devices on a Mac's network (AFK-644)", () => {
  it("takes CUPS's driverless destinations, named as Bonjour names them", () => {
    const said = [
      "HP_ENVY_4520_series_134B7B_ network none ipp://HP%20ENVY%204520%20series%20%5B134B7B%5D._ipp._tcp.local./",
      "Office permanent ipp://10.0.0.9/ipp/print ipp://10.0.0.9/ipp/print",
      "",
    ].join("\n");
    expect(parseLpstatE(said)).toEqual([
      { kind: "printer", name: "HP ENVY 4520 series [134B7B]", destination: "HP_ENVY_4520_series_134B7B_" },
      { kind: "printer", name: "Office", destination: "Office" },
    ]);
  });

  it("reads a Bonjour browse and resolve for raw printers", () => {
    const browse = [
      "Browsing for _pdl-datastream._tcp.local.",
      "Timestamp     A/R    Flags  if Domain               Service Type         Instance Name",
      " 8:42:33.319  Add        3  18 local.               _pdl-datastream._tcp. HP ENVY 4520 series [134B7B]",
      " 8:42:33.319  Add        2  15 local.               _pdl-datastream._tcp. HP ENVY 4520 series [134B7B]",
      " 8:42:34.001  Rmv        0  15 local.               _pdl-datastream._tcp. Gone",
    ].join("\n");
    expect(parseBrowse(browse, "_pdl-datastream._tcp")).toEqual(["HP ENVY 4520 series [134B7B]"]);
    const resolve =
      " 8:47:56.415  HP\\032ENVY._pdl-datastream._tcp.local. can be reached at HP48BA4E134B7B.local.:9100 (interface 15)\n txtvers=1 ty=EPSON\\ TM-m30III product=(x)";
    expect(parseResolve(resolve)).toEqual({ host: "HP48BA4E134B7B.local", port: 9100, model: "EPSON TM-m30III" });
    expect(parseResolve("nothing yet")).toBeNull();
  });

  it("reads Epson's and Star's discovery replies as printers named by model and MAC", () => {
    const reply = (length: number, mac: number, model: number, name: string) => {
      const b = Buffer.alloc(length);
      Buffer.from([0x00, 0x11, 0x22, 0xab, 0xcd, 0xef]).copy(b, mac);
      b.write(`${name}\0junk`, model, "latin1");
      return b;
    };
    // A TM-T20III's own reply to the query, captured on a Mac's network: the model from 19, and no MAC (AFK-9766).
    const tmT20iii = Buffer.from("4550534f4e7103000000000000850005630264544d2d543230494949".padEnd(294, "0"), "hex");
    const arp = parseArp("? (192.0.2.10) at 50:57:9c:d1:8c:8e on en7 ifscope [ethernet]");
    expect(parseVendorReply("epson", tmT20iii, "192.0.2.10", arp)).toEqual({
      kind: "printer",
      name: "TM-T20III [D18C8E]",
      model: "TM-T20III",
      host: "192.0.2.10",
      port: 9100,
    });
    // No MAC in the ARP table: the address stands in. Not an Epson reply, or no room for a model: no printer.
    expect(parseVendorReply("epson", tmT20iii, "192.0.2.10")?.name).toBe("TM-T20III [192.0.2.10]");
    expect(parseVendorReply("epson", Buffer.alloc(120), "192.0.2.10", arp)).toBeNull();
    expect(parseVendorReply("epson", tmT20iii.subarray(0, 19), "192.0.2.10", arp)).toBeNull();
    expect(parseVendorReply("epson", Buffer.concat([tmT20iii.subarray(0, 19), Buffer.alloc(1)]), "192.0.2.10", arp)?.name).toBe("Epson printer [D18C8E]");
    expect(parseVendorReply("star", reply(302, 78, 36, "MCP31L"), "192.0.2.11")).toMatchObject({ name: "MCP31L [ABCDEF]", host: "192.0.2.11", port: 9100 });
    // No model: the maker's name stands in. No MAC, or too short to hold one: no printer.
    expect(parseVendorReply("star", reply(302, 78, 36, ""), "192.0.2.11")?.name).toBe("Star printer [ABCDEF]");
    expect(parseVendorReply("star", Buffer.alloc(302), "192.0.2.11")).toBeNull();
    expect(parseVendorReply("star", Buffer.alloc(80), "192.0.2.11")).toBeNull();
    expect(VENDOR_DISCOVERY.epson.query).toHaveLength(14);
    expect(VENDOR_DISCOVERY.star.query.subarray(0, 9).toString()).toBe("STR_BCAST");
    // arp -n's MAC, with the zeros macOS leaves out put back.
    expect(parseArp("? (192.0.2.12) at 0:5:63:2:64:54 on en0 ifscope [ethernet]")?.toString("hex")).toBe("000563026454");
    expect(parseArp("? (192.0.2.12) -- no entry")).toBeNull();
    expect(parseArp("? (192.0.2.12) at (incomplete) on en0 ifscope [ethernet]")).toBeNull();
  });

  it("broadcasts on each IPv4 network, and not on a loopback, IPv6 or a /32", () => {
    const nic = (address: string, netmask: string, family = "IPv4", internal = false) => ({ address, netmask, family, internal, mac: "", cidr: null });
    expect(
      broadcastAddresses({
        lo0: [nic("127.0.0.1", "255.0.0.0", "IPv4", true)],
        en0: [nic("192.168.103.20", "255.255.255.0"), nic("fe80::1", "ffff:ffff:ffff:ffff::", "IPv6")],
        en1: [nic("10.1.2.3", "255.255.240.0")],
        utun4: [nic("100.64.0.9", "255.255.255.255")],
      } as never),
    ).toEqual(["255.255.255.255", "192.168.103.255", "10.1.15.255"]);
  });

  it("takes every reply to a UDP sweep, sending from any port where the printer's is taken", async () => {
    const printer = createSocket("udp4");
    printer.on("message", (msg, from) => {
      if (msg.subarray(0, 9).toString() === "STR_BCAST") printer.send(Buffer.from("answer"), from.port, from.address);
    });
    await new Promise<void>((r) => printer.bind(0, "127.0.0.1", () => r()));
    try {
      const got = await sweepUdp(printer.address().port, VENDOR_DISCOVERY.star.query, ["127.0.0.1"], 300);
      expect(got.map((g) => [g.msg.toString(), g.from])).toEqual([["answer", "127.0.0.1"]]);
    } finally {
      printer.close();
    }
  });

  it("adds printers that do not advertise, and makes one printer of one name", () => {
    const overrides = parsePrinterOverrides("Receipt = 192.168.1.50:9101, Kitchen=10.0.0.7,broken");
    expect(overrides).toEqual([
      { kind: "printer", name: "Receipt", host: "192.168.1.50", port: 9101 },
      { kind: "printer", name: "Kitchen", host: "10.0.0.7", port: 9100 },
    ]);
    expect(
      mergePrinters(
        [{ kind: "printer", name: "HP [1]", destination: "HP_1_" }],
        [{ kind: "printer", name: "hp [1]", host: "hp.local", port: 9100, model: "ENVY" }],
        overrides,
      ),
    ).toEqual([{ kind: "printer", name: "HP [1]", destination: "HP_1_", host: "hp.local", port: 9100, model: "ENVY" }, ...overrides]);
  });

  it("finds the iPhones and iPads paired with this Mac, and no other device", () => {
    const json = JSON.stringify({
      result: {
        devices: [
          {
            identifier: "D1",
            deviceProperties: { name: "Test iPhone" },
            hardwareProperties: { deviceType: "iPhone", marketingName: "iPhone 15" },
            connectionProperties: { pairingState: "paired", tunnelState: "connected", transportType: "localNetwork" },
          },
          {
            identifier: "D2",
            deviceProperties: { name: "Bar iPad" },
            hardwareProperties: { deviceType: "iPad", productType: "iPad14,1" },
            connectionProperties: { pairingState: "paired", tunnelState: "disconnected" },
          },
          { identifier: "D3", deviceProperties: { name: "Watch" }, hardwareProperties: { deviceType: "appleWatch" }, connectionProperties: { pairingState: "paired" } },
          { identifier: "D4", deviceProperties: { name: "Stranger" }, hardwareProperties: { deviceType: "iPhone" }, connectionProperties: { pairingState: "unpaired" } },
        ],
      },
    });
    expect(parseDevicectl(json)).toEqual([
      { kind: "till", name: "Test iPhone", model: "iPhone 15", id: "D1", state: "connected (localNetwork)" },
      { kind: "till", name: "Bar iPad", model: "iPad14,1", id: "D2", state: "paired" },
    ]);
  });

  it("reads CUPS's request id from lp", () => {
    expect(lpRequestId("request id is HP_ENVY_4520_series_134B7B_-12 (1 file(s))\n")).toBe("HP_ENVY_4520_series_134B7B_-12");
    expect(lpRequestId("lp: error")).toBeNull();
  });
});

describe("the app a build hands back (AFK-695)", () => {
  const settings = (target: string, s: Record<string, string>): TargetSettings => ({ target, buildSettings: { TARGET_BUILD_DIR: "/d/Debug-iphonesimulator", ...s } });
  const app = (target: string) => settings(target, { PRODUCT_TYPE: "com.apple.product-type.application", FULL_PRODUCT_NAME: `${target}.app`, WRAPPER_EXTENSION: "app" });

  it("is the scheme's own target's, never another scheme's app in the same folder", () => {
    expect(schemeApp([app("Shop")], "Shop")).toEqual({ dir: "/d/Debug-iphonesimulator", name: "Shop.app" });
    expect(schemeApp([app("Helper"), app("Shop")], "Shop")).toEqual({ dir: "/d/Debug-iphonesimulator", name: "Shop.app" });
  });

  it("is a UI test bundle's runner, where that is what the scheme builds", () => {
    // Xcode's own settings for one: TARGET_BUILD_DIR is inside the runner (AFK-895).
    const hand = settings("SimHand", {
      PRODUCT_TYPE: "com.apple.product-type.bundle.ui-testing",
      PRODUCT_NAME: "SimHand",
      FULL_PRODUCT_NAME: "SimHand.xctest",
      WRAPPER_EXTENSION: "xctest",
      BUILT_PRODUCTS_DIR: "/d/Debug-iphonesimulator",
      TARGET_BUILD_DIR: "/d/Debug-iphonesimulator/SimHand-Runner.app/PlugIns",
    });
    expect(schemeApp([hand], "SimHand")).toEqual({ dir: "/d/Debug-iphonesimulator", name: "SimHand-Runner.app" });
  });

  it("follows the build's own folder, a CONFIGURATION_BUILD_DIR included", () => {
    expect(schemeApp([settings("Till", { PRODUCT_TYPE: "com.apple.product-type.application", FULL_PRODUCT_NAME: "Till.app", TARGET_BUILD_DIR: "/elsewhere" })], "Till")).toEqual({
      dir: "/elsewhere",
      name: "Till.app",
    });
  });

  it("is the one app a scheme of another name builds, and none for a framework", () => {
    expect(schemeApp([app("Shop"), settings("Kit", { PRODUCT_TYPE: "com.apple.product-type.framework", WRAPPER_EXTENSION: "framework" })], "All")).toEqual({
      dir: "/d/Debug-iphonesimulator",
      name: "Shop.app",
    });
    expect(schemeApp([settings("Kit", { PRODUCT_TYPE: "com.apple.product-type.framework" })], "Kit")).toBeNull();
  });

  it("says so where a scheme builds several apps and none is its own", () => {
    expect(schemeApp([app("A"), app("B")], "All")).toEqual({ error: "scheme All builds 2 apps (A.app, B.app) and none is its own target's" });
  });

  it("asks for settings without the actions a build was given", () => {
    expect(withoutActions(["build-for-testing", "ARCHS=arm64", "-quiet", "test"])).toEqual(["ARCHS=arm64", "-quiet"]);
  });
});

describe("a test's environment (AFK-695)", () => {
  it("reaches the runner under TEST_RUNNER_, once", () => {
    expect(testRunnerEnv({ SYNC_URL: "http://x", TEST_RUNNER_A: "1" })).toEqual({ TEST_RUNNER_SYNC_URL: "http://x", TEST_RUNNER_A: "1" });
    expect(testRunnerEnv(undefined)).toEqual({});
  });
});

describe("what a lease serves (AFK-695)", () => {
  it("takes only a job's id, never a path", () => {
    expect(safeJobId("853b6702-af39-4fed-b891-ce111738154c")).toBe("853b6702-af39-4fed-b891-ce111738154c");
    expect(() => safeJobId("../../etc/passwd")).toThrow(/not a job/);
    expect(() => safeJobId("")).toThrow(/not a job/);
  });

  it("finds a device's web inspector socket on the launchd_sim that serves it", () => {
    const ps = [
      `  101 /Library/Developer/CoreSimulator/launchd_sim /Users/x/sims/s/${B}/data/var/run/launchd_bootstrap.plist`,
      `  202 /Library/Developer/CoreSimulator/launchd_sim /Users/x/sims/s/${A}/data/var/run/launchd_bootstrap.plist`,
      `  303 grep launchd_sim ${A}`,
    ].join("\n");
    expect(launchdSimOf(ps, A)).toBe(202);
    expect(launchdSimOf(ps, "00000000-0000-0000-0000-000000000000")).toBeNull();
    const lsof = "p202\nf3\nn/private/tmp/com.apple.launchd.x/com.apple.testmanagerd.unix-domain.socket\nf4\nn/private/tmp/com.apple.launchd.y/com.apple.webinspectord_sim.socket\n";
    expect(inspectorSocketIn(lsof)).toBe("/private/tmp/com.apple.launchd.y/com.apple.webinspectord_sim.socket");
    expect(inspectorSocketIn("p1\n")).toBeNull();
  });

  it("starts Appium bound to the lease's device and ports, with no Simulator.app window", () => {
    const caps = appiumCaps(A, "/sims/s", "/tools/wda.app", { wda: 8411, mjpeg: 9411 });
    expect(caps).toMatchObject({
      "appium:udid": A,
      "appium:simulatorDevicesSetPath": "/sims/s",
      "appium:usePreinstalledWDA": true,
      "appium:prebuiltWDAPath": "/tools/wda.app",
      "appium:wdaLocalPort": 8411,
      "appium:isHeadless": true,
    });
  });

  it("reaps only its own pinned Appium", () => {
    const script = "/h/.afk/tools/appium-2.13.1/node_modules/appium/index.js";
    const ps = [`  11 /opt/node ${script} --address 127.0.0.1`, `  12 /opt/node /other/appium/index.js`, `  13 node npx appium`].join("\n");
    expect(strayAppiums(ps, script)).toEqual([11]);
  });
});

/** A test's outcome, read on its Mac, for a session with none (AFK-695). */
describe("what a build or test forwards (AFK-896)", () => {
  it("is a check's services, and the session's own ports keyed by the job", () => {
    const check = { id: "f-1", services: [{ name: "postgres", ports: [5432] }], port: 2352 };
    expect(forwardsOf("job-1", {})).toEqual([]);
    expect(forwardsOf("job-1", { forward: check })).toEqual([check]);
    expect(forwardsOf("job-1", { reach: [5190], reachPort: 2352 })).toEqual([{ id: "job-1", services: [{ name: "session", ports: [5190] }], port: 2352 }]);
    expect(forwardsOf("job-1", { forward: check, reach: [5190] })).toHaveLength(2);
    expect(forwardEnv([{ service: "session", port: 5190, localPort: 50001 }])).toMatchObject({ SESSION_HOST: "127.0.0.1", SESSION_PORT_5190: "50001" });
  });
});

describe("a test's summary", () => {
  it("keeps the result, the counts and the first failures, cut short", () => {
    const said = JSON.stringify({
      result: "Failed",
      totalTestCount: 3,
      passedTests: 1,
      failedTests: 2,
      skippedTests: 0,
      devicesAndConfigurations: [{ device: { deviceName: "iPhone 17 Pro" } }],
      testFailures: [
        { testName: "testSignIn()", targetName: "TillUITests", failureText: "x".repeat(900) },
        { testIdentifierString: "TillUITests/testGrid()", failureText: "not found" },
      ],
    });
    expect(testSummary(said)).toEqual({
      result: "Failed",
      totalTestCount: 3,
      passedTests: 1,
      failedTests: 2,
      skippedTests: 0,
      failures: [
        { test: "testSignIn()", target: "TillUITests", failure: "x".repeat(500) },
        { test: "TillUITests/testGrid()", target: null, failure: "not found" },
      ],
    });
  });

  it("says nothing where xcresulttool did not", () => {
    expect(testSummary("")).toBeNull();
    expect(testSummary("{}")).toBeNull();
  });
});

describe("parseTurn", () => {
  const line = (message: string, timestamp = "2026-10-11 02:21:46.390469+0100") =>
    JSON.stringify({ timestamp, eventMessage: message, processImagePath: "/…/SpringBoard" });

  it("reads SpringBoard's turn of the screen and its time (AFK-677)", () => {
    expect(
      parseTurn(line("Active interface orientation changing from portrait (1) to landscapeRight (3)  (message: 'SBTraitArbiterPipelineManager')."))
    ).toEqual({ orientation: 3, at: Date.parse("2026-10-11T01:21:46.390Z") });
  });

  it("answers null for anything else", () => {
    expect(parseTurn("Filtering the log data using …")).toBeNull();
    expect(parseTurn('{"count":4,"finished":1}')).toBeNull();
    expect(parseTurn(line("Active interface orientation changing", "not a time"))).toBeNull();
  });
});

describe("a hello naming jobs afk has ended (AFK-798)", () => {
  it("stops each, so its companion exits and it leaves the map, and then updates", async () => {
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("./agent.mts", import.meta.url)));
    // A lease afk swept while it was down, its companion still serving.
    const companion = spawn("sleep", ["60"], { stdio: "ignore" });
    const exited = once(companion, "exit");
    agent.jobs.set("swept", {
      kind: "simulator",
      slot: 0,
      stop: async () => {
        agent.jobs.delete("swept");
        companion.kill("SIGTERM");
      },
    });
    // One afk still holds stays up.
    agent.jobs.set("kept", { kind: "simulator", slot: 1, stop: async () => {} });
    agent.inventory = async () => ({}) as MacHello;
    agent.api = async () => ({ macId: "m", agentVersion: "newer", ended: ["swept", "unknown"] });
    const updates: string[] = [];
    agent.update = async (want: string) => void updates.push(`${want} with ${agent.jobs.size} running`);

    await agent.hello();
    await exited;
    expect(companion.exitCode ?? companion.signalCode).toBe("SIGTERM");
    expect([...agent.jobs.keys()]).toEqual(["kept"]);
    expect(updates).toEqual(["newer with 1 running"]);

    // Only jobs afk no longer knows: the same hello leaves it idle, and it updates.
    agent.jobs.delete("kept");
    agent.jobs.set("pruned", { kind: "build", slot: 0, stop: async () => {} });
    agent.api = async () => ({ macId: "m", agentVersion: "newer", ended: ["pruned"] });
    await agent.hello();
    expect(agent.jobs.size).toBe(0);
    expect(updates.at(-1)).toBe("newer with 0 running");
  });
});

describe("signing and tills (AFK-645)", async () => {
  const a = await import("./agent.mts");

  it("takes signing material only in the shape it uses", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\n";
    expect(a.readSigningMaterial({ key, certificate: "MIIB", profiles: ["cHJvZmlsZQ=="] })).toEqual({ key, certificate: "MIIB", profiles: ["cHJvZmlsZQ=="] });
    expect(() => a.readSigningMaterial({ key: "not a key", certificate: "x" })).toThrow(/not a PEM private key/);
    expect(() => a.readSigningMaterial({ key, certificate: "x", files: { "../x": "eA==" } })).toThrow(/not a variable's name/);
    expect(a.readSigningMaterial({ key, certificate: "x", ascKey: { keyId: "ABC123DEF4", issuerId: "i", p8: "p" } }).ascKey?.keyId).toBe("ABC123DEF4");
  });

  it("writes a DER certificate as PEM, and leaves PEM as it is", () => {
    const pem = a.pemCertificate("A".repeat(70));
    expect(pem).toBe(`-----BEGIN CERTIFICATE-----\n${"A".repeat(64)}\n${"A".repeat(6)}\n-----END CERTIFICATE-----\n`);
    expect(a.pemCertificate(pem)).toBe(pem);
  });

  it("reads find-identity's and list-keychains' answers", () => {
    const said = '\nPolicy: Code Signing\n  Matching identities\n  1) 0A1B2C3D4E5F60718293A4B5C6D7E8F901234567 "Apple Distribution: Acme Limited (TEAM123456)"\n     1 identities found\n';
    expect(a.parseIdentities(said)).toEqual([{ hash: "0A1B2C3D4E5F60718293A4B5C6D7E8F901234567", name: "Apple Distribution: Acme Limited (TEAM123456)" }]);
    expect(a.parseKeychainList('    "/Users/l/Library/Keychains/login.keychain-db"\n    "/x/signing.keychain-db"\n')).toEqual(["/Users/l/Library/Keychains/login.keychain-db", "/x/signing.keychain-db"]);
  });

  it("exports for App Store Connect by hand, with each profile by bundle id", () => {
    const plist = a.exportOptionsPlist({ teamId: "TEAM123456", identity: "0A1B", profiles: { "com.acme.shop.till": "UUID-1" } });
    expect(plist).toContain("<string>app-store-connect</string>");
    expect(plist).toContain("<key>com.acme.shop.till</key>\n\t\t<string>UUID-1</string>");
    expect(plist).toContain("<string>manual</string>");
    expect(a.profileBundleId("TEAM123456.com.acme.shop.till", "TEAM123456")).toBe("com.acme.shop.till");
  });

  it("reads altool's answer: its success, or each error", () => {
    expect(a.altoolOutcome('{"success-message":"No errors validating archive at x.ipa","os-version":"26"}')).toEqual({ ok: true, said: "No errors validating archive at x.ipa" });
    const failed = a.altoolOutcome('note\n{"product-errors":[{"message":"Validation failed","userInfo":{"NSLocalizedFailureReason":"Invalid Provisioning Profile."}}]}');
    expect(failed).toEqual({ ok: false, said: "Validation failed: Invalid Provisioning Profile." });
    expect(a.altoolOutcome("not json").ok).toBe(false);
  });

  it("finds a paired till by its identifier, with the udid pymobiledevice3 takes, and an app's processes", () => {
    const list = JSON.stringify({
      result: {
        devices: [
          { identifier: "E145B21B-ECED-564E-8707-0DA09DC5FC8A", deviceProperties: { name: "Shop spare" }, hardwareProperties: { udid: "00008030-000604212EC3802E" }, connectionProperties: { pairingState: "paired" } },
          { identifier: "AAAA", deviceProperties: { name: "Stranger" }, hardwareProperties: { udid: "1" }, connectionProperties: { pairingState: "unpaired" } },
        ],
      },
    });
    expect(a.tillOf(list, "E145B21B-ECED-564E-8707-0DA09DC5FC8A")).toEqual({ identifier: "E145B21B-ECED-564E-8707-0DA09DC5FC8A", udid: "00008030-000604212EC3802E", name: "Shop spare" });
    expect(a.tillOf(list, "AAAA")).toBeNull();
    const ps = JSON.stringify({
      result: {
        runningProcesses: [
          { executable: "file:///sbin/launchd", processIdentifier: 1 },
          { executable: "file:///private/var/containers/Bundle/Application/5184/Shop.app/Shop", processIdentifier: 942 },
        ],
      },
    });
    expect(a.appPids(ps, "file:///private/var/containers/Bundle/Application/5184/Shop.app/")).toEqual([942]);
  });
});

/**
 * A lease's recording across afk restarting (AFK-928), driven through the
 * agent's own record(): `xcrun` is a stand-in script that "records" until
 * SIGINT and then writes its file, and afk's side port is a socket server
 * here, which drops the agent's socket as a restarting afk does.
 */
describe("a recording across afk restarting (AFK-928)", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, existsSync, readdirSync, rmSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { WebSocketServer } = await import("ws");
  const { TAKE_KEPT_MS } = await import("./agent.mts");

  const bin = mkdtempSync(path.join(tmpdir(), "afk-928-bin-"));
  writeFileSync(
    path.join(bin, "xcrun"),
    [
      "#!/bin/sh",
      'for a; do last="$a"; done',
      'case "$*" in',
      // One device records once at a time, as simctl refuses a second (AFK-956).
      '  *recordVideo*) if [ -e "$3.rec" ]; then echo "Host recording is already in progress" >&2; exit 1; fi; touch "$3.rec"; echo "Recording started" >&2; trap \'printf clip-bytes > "$last"; rm -f "$3.rec"; exit 0\' INT; while :; do sleep 0.05; done ;;',
      "  *\"log stream\"*) echo Filtering >&2; trap 'exit 0' INT; while :; do sleep 0.05; done ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(path.join(bin, "xcrun"), 0o755);

  type Conn = { ws: import("ws").WebSocket; frames: string[]; bytes: Buffer[]; closed: Promise<number> };
  async function world() {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-928-rec-"));
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(wss, "listening");
    const port = (wss.address() as { port: number }).port;
    const conns = new Map<string, Conn>();
    const arrived = new Map<string, (c: Conn) => void>();
    wss.on("connection", (ws, req) => {
      const c: Conn = { ws, frames: [], bytes: [], closed: new Promise((resolve) => ws.on("close", (code) => resolve(code))) };
      ws.on("message", (d: Buffer, binary: boolean) => (binary ? c.bytes.push(Buffer.from(d)) : c.frames.push(d.toString())));
      conns.set(req.url!, c);
      arrived.get(req.url!)?.(c);
    });
    const conn = (p: string) => (conns.get(p) ? Promise.resolve(conns.get(p)!) : new Promise<Conn>((resolve) => arrived.set(p, resolve)));
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("./agent.mts", import.meta.url)));
    agent.local = true;
    agent.recordingsDir = dir;
    agent.jobs.set("lease-0001", { kind: "simulator", slot: 0, stop: async () => {}, socket: "x", udid: "UDID", set: path.join(dir, "set") });
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
      expect(ok()).toBe(true);
    };
    const done = () => {
      wss.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { agent, dir, port, conn, until, done };
  }

  const PATH = process.env.PATH;
  const withXcrun = async (f: () => Promise<void>) => {
    process.env.PATH = `${bin}:${PATH}`;
    try {
      await f();
    } finally {
      process.env.PATH = PATH;
    }
  };

  it("sends a build's whole log, past the tail a report carries, and says when it has none (AFK-8995)", async () => {
    const w = await world();
    const work = mkdtempSync(path.join(tmpdir(), "afk-8995-log-"));
    try {
      w.agent.work = work;
      const id = "0b5e1a6c-0000-4000-8000-000000008995";
      const whole = Array.from({ length: 5000 }, (_, i) => `line ${i} of a long build`).join("\n");
      mkdirSync(path.join(work, "logs"), { recursive: true });
      writeFileSync(path.join(work, "logs", `${id}.log`), whole);
      expect(tail(whole).length).toBeLessThan(whole.length);
      expect(await w.agent.send({ jobId: id, what: "log", path: "/mac-stream/log", port: w.port })).toEqual({ sending: `${id}.log`, tar: false });
      const c = await w.conn("/mac-stream/log");
      expect(await c.closed).toBe(1000);
      expect(Buffer.concat(c.bytes).toString()).toBe(whole);
      await expect(w.agent.send({ jobId: "0b5e1a6c-0000-4000-8000-000000000000", what: "log", path: "/mac-stream/none", port: w.port })).rejects.toThrow(/has no log on this Mac \(kept two days\)/);
    } finally {
      rmSync(work, { recursive: true, force: true });
      w.done();
    }
  });

  it("keeps recording while afk is away, and hands the whole clip to afk's next process", () =>
    withXcrun(async () => {
      const w = await world();
      try {
        await w.agent.record({ jobId: "lease-0001", recording: "rec-00000001", path: "/mac-stream/a", port: w.port });
        const a = await w.conn("/mac-stream/a");
        await w.until(() => a.frames.some((f) => f.includes("started")));
        // afk restarts: its socket drops with no close frame.
        a.ws.terminate();
        await w.until(() => w.agent.takes.get("rec-00000001")?.ws === null);
        expect(w.agent.takes.get("rec-00000001")?.stopping).toBe(false);
        // A take no other lease's.
        await expect(w.agent.task("recording", { jobId: "lease-0002", recording: "rec-00000001", path: "/mac-stream/x", port: w.port })).rejects.toThrow(/no recording rec-00000001 of lease lease-0002 is kept/);
        // afk's next process asks for it, and it stops and comes back whole.
        expect(await w.agent.task("recording", { jobId: "lease-0001", recording: "rec-00000001", path: "/mac-stream/b", port: w.port })).toMatchObject({ recording: true });
        const b = await w.conn("/mac-stream/b");
        expect(await b.closed).toBe(1000);
        expect(b.frames.map((f) => JSON.parse(f))).toEqual([{ turns: [] }]);
        expect(Buffer.concat(b.bytes).toString()).toBe("clip-bytes");
        // Sent, it is gone from the Mac.
        expect(w.agent.takes.size).toBe(0);
        expect(readdirSync(w.dir).filter((f) => f.endsWith(".mp4"))).toEqual([]);
      } finally {
        w.done();
      }
    }));

  it("keeps one whose stop afk restarted in the middle of, for afk to fetch again", () =>
    withXcrun(async () => {
      const w = await world();
      try {
        await w.agent.record({ jobId: "lease-0001", recording: "rec-00000002", path: "/mac-stream/a", port: w.port });
        const a = await w.conn("/mac-stream/a");
        await w.until(() => a.frames.some((f) => f.includes("started")));
        a.ws.send(JSON.stringify({ stop: true }));
        a.ws.terminate();
        const take = () => w.agent.takes.get("rec-00000002");
        await w.until(() => take()?.keptUntil !== undefined);
        expect(existsSync(take()!.file)).toBe(true);
        await w.agent.task("recording", { jobId: "lease-0001", recording: "rec-00000002", path: "/mac-stream/b", port: w.port });
        const b = await w.conn("/mac-stream/b");
        expect(await b.closed).toBe(1000);
        expect(Buffer.concat(b.bytes).toString()).toBe("clip-bytes");
        expect(w.agent.takes.size).toBe(0);
      } finally {
        w.done();
      }
    }));

  it("replaces a recording of the lease nobody stopped with a new one, rather than simctl refusing it (AFK-956)", () =>
    withXcrun(async () => {
      const w = await world();
      try {
        await w.agent.record({ jobId: "lease-0001", recording: "rec-00000005", path: "/mac-stream/a", port: w.port });
        const a = await w.conn("/mac-stream/a");
        await w.until(() => a.frames.some((f) => f.includes("started")));
        // Its recorder went without a stop, and afk still holds its socket: a new start on the lease.
        await w.agent.record({ jobId: "lease-0001", recording: "rec-00000006", path: "/mac-stream/b", port: w.port });
        const b = await w.conn("/mac-stream/b");
        await w.until(() => b.frames.some((f) => f.includes("started")));
        expect(w.agent.takes.get("rec-00000005")?.ended).toBe(true);
        // The new one records, and stops whole.
        b.ws.send(JSON.stringify({ stop: true }));
        expect(await b.closed).toBe(1000);
        expect(Buffer.concat(b.bytes).toString()).toBe("clip-bytes");
        // afk throws the old one away (recordings.ts closes it 4000), and it goes.
        a.ws.close(4000, "replaced by a new recording");
        await w.until(() => w.agent.takes.size === 0);
      } finally {
        w.done();
      }
    }));

  it("throws away one afk closes 4000, as it does one recorded too long", () =>
    withXcrun(async () => {
      const w = await world();
      try {
        await w.agent.record({ jobId: "lease-0001", recording: "rec-00000003", path: "/mac-stream/a", port: w.port });
        const a = await w.conn("/mac-stream/a");
        await w.until(() => a.frames.some((f) => f.includes("started")));
        a.ws.close(4000, "recorded too long");
        await w.until(() => w.agent.takes.size === 0);
        await w.until(() => readdirSync(w.dir).filter((f) => f.endsWith(".mp4")).length === 0);
      } finally {
        w.done();
      }
    }));

  it("bounds what it keeps: an hour's recording with afk away, half an hour kept, whatever their size, and strays", () =>
    withXcrun(async () => {
      const w = await world();
      try {
        await w.agent.record({ jobId: "lease-0001", recording: "rec-00000004", path: "/mac-stream/a", port: w.port });
        const a = await w.conn("/mac-stream/a");
        await w.until(() => a.frames.some((f) => f.includes("started")));
        a.ws.terminate();
        const take = () => w.agent.takes.get("rec-00000004");
        await w.until(() => take()?.ws === null);
        // Still recording with afk away an hour on: stopped, and kept.
        w.agent.sweepTakes(Date.now() + 61 * 60_000);
        await w.until(() => take()?.keptUntil !== undefined);
        expect(existsSync(take()!.file)).toBe(true);
        // Not fetched in half an hour: deleted.
        const file = take()!.file;
        w.agent.sweepTakes(take()!.keptUntil! + 1);
        expect(take()).toBeUndefined();
        expect(existsSync(file)).toBe(false);
        // afk asking for it again is told why it went (AFK-8995).
        await expect(w.agent.fetchTake({ jobId: "lease-0001", recording: "rec-00000004", path: "/mac-stream/b", port: w.port })).rejects.toThrow(/is kept on this Mac: one afk hasn't fetched is kept 30 minutes after it ends/);

        // However many bytes are kept, none goes before its half hour (AFK-8995); a file that is no take's goes once it is as old.
        const kept = (id: string, at: number) => {
          const f = path.join(w.dir, `${id}.mp4`);
          writeFileSync(f, "x".repeat(100));
          w.agent.takes.set(id, { id, leaseId: "lease-0001", file: f, ws: null, stopping: true, sending: false, finished: Promise.resolve([]), stop: () => {}, startedAt: at, keptUntil: at + TAKE_KEPT_MS });
          return f;
        };
        const now = Date.now();
        const older = kept("old-00000001", now - 1000);
        const newer = kept("new-00000001", now);
        const stray = path.join(w.dir, "left-by-an-agent-that-exited.mp4");
        writeFileSync(stray, "x");
        // Made at the sweeps' now, which a moved Date is ahead of the kernel's mtime by (AFK-11248).
        utimesSync(stray, now / 1000, now / 1000);
        w.agent.sweepTakes(now);
        expect([existsSync(older), existsSync(newer)]).toEqual([true, true]);
        expect(existsSync(stray)).toBe(true);
        w.agent.sweepTakes(now + TAKE_KEPT_MS + 60_000);
        expect(existsSync(stray)).toBe(false);
        expect([existsSync(older), existsSync(newer)]).toEqual([false, false]);
      } finally {
        w.done();
      }
    }));
});

/**
 * A stand-in xcrun in `dir`, as lease-run's `simctl` runs it (AFK-2687): its
 * recording writes its file only on SIGINT, trapping before it says it
 * started, as simctl is ready for its SIGINT once it says so, and leaves its
 * pid beside the file for a test to end it by. Its log stream ends on SIGINT.
 */
function standInXcrun(dir: string): string {
  const xcrun = path.join(dir, "xcrun");
  writeFileSync(
    xcrun,
    [
      "#!/bin/sh",
      'for a; do last="$a"; done',
      'case "$*" in',
      '  *recordVideo*) trap \'printf clip-bytes > "$last"; exit 0\' INT; echo $$ > "$last.pid"; echo "Recording started" >&2; while :; do sleep 0.05; done ;;',
      "  *\"log stream\"*) echo Filtering >&2; trap 'exit 0' INT; while :; do sleep 0.05; done ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return xcrun;
}

/**
 * lease-run held between spawning xcrun and the line after, and sent the
 * stop there (AFK-14823): its relay must already listen, or it dies and
 * leaves xcrun recording, holding the agent's pipe, so the stop never ends.
 */
describe("lease-run's simctl (AFK-14823)", () => {
  it("relays a stop that comes the moment xcrun is up, so the clip is written whole", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-14823-"));
    const xcrun = standInXcrun(root);
    const clip = path.join(root, "held.mp4");
    const held = path.join(root, "held-lease-run.mjs");
    writeFileSync(
      held,
      `import { createRequire, syncBuiltinESMExports } from "node:module";
import { existsSync } from "node:fs";
const cp = createRequire(import.meta.url)("node:child_process");
const real = cp.spawn;
cp.spawn = (...a) => {
  const child = real(...a);
  const tick = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 500 && !existsSync(${JSON.stringify(clip + ".pid")}); i++) Atomics.wait(tick, 0, 0, 10);
  process.kill(process.pid, "SIGTERM");
  return child;
};
syncBuiltinESMExports();
const { simctl } = await import(${JSON.stringify(new URL("./lease-run.mts", import.meta.url).href)});
simctl(["io", "UDID", "recordVideo", ${JSON.stringify(clip)}], ${JSON.stringify(xcrun)});
`,
    );
    const child = spawn(process.execPath, [held], { stdio: "ignore" });
    try {
      // On exit, not close: a lease-run that died leaves xcrun holding what it inherited.
      const ended = await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(() => r("still running"), 5000))]);
      expect(ended).toEqual([0, null]);
      expect(readFileSync(clip, "utf8")).toBe("clip-bytes");
    } finally {
      child.kill("SIGKILL");
      try {
        process.kill(Number(readFileSync(clip + ".pid", "utf8")), "SIGKILL");
      } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * A lease user's recording stopping whole (AFK-2687). The stand-in sudo
 * drops a SIGINT and relays a SIGTERM to its command, as sudo with no pty
 * does on a Mac with the root helper, and runs lease-run's own `simctl` verb
 * over the stand-in xcrun, which writes its file only on SIGINT.
 */
describe("a lease user's recording (AFK-2687)", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { WebSocketServer } = await import("ws");
  const { buildTools } = await import("./agent.mts");

  const root = mkdtempSync(path.join(tmpdir(), "afk-2687-"));
  const xcrun = standInXcrun(root);
  const leaseRun = path.join(root, "lease-run.mjs");
  writeFileSync(leaseRun, `const { simctl } = await import(${JSON.stringify(new URL("./lease-run.mts", import.meta.url).href)});\nconst [verb, ...rest] = process.argv.slice(2);\nif (verb !== "simctl") process.exit(64);\nsimctl(rest, ${JSON.stringify(xcrun)});\n`);
  const log = path.join(root, "sudo.log");
  const sudo = path.join(root, "sudo.mjs");
  writeFileSync(
    sudo,
    `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const [n, u, user, h, file, ...args] = process.argv.slice(2);
if (n !== "-n" || u !== "-u" || h !== "-H") process.exit(64);
appendFileSync(${JSON.stringify(log)}, user + " " + [file, ...args].join(" ") + "\\n");
// sudo with no pty relays no SIGINT to its command, but relays SIGTERM, from before its command starts.
let child;
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child?.kill("SIGTERM"));
child = file === ${JSON.stringify(leaseRun)} ? spawn(process.execPath, [file, ...args], { stdio: "inherit" }) : spawn(file === "/usr/bin/xcrun" ? ${JSON.stringify(xcrun)} : file, args, { stdio: "inherit" });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
`,
  );
  chmodSync(sudo, 0o755);

  it("stops through lease-run's simctl, and its clip and turns come back whole", async () => {
    const saved = { ...buildTools };
    buildTools.sudo = sudo;
    buildTools.leaseRun = () => leaseRun;
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    try {
      await once(wss, "listening");
      const port = (wss.address() as { port: number }).port;
      const frames: string[] = [];
      const bytes: Buffer[] = [];
      const conn = new Promise<{ ws: import("ws").WebSocket; closed: Promise<number> }>((resolve) =>
        wss.on("connection", (ws) => {
          ws.on("message", (d: Buffer, binary: boolean) => (binary ? bytes.push(Buffer.from(d)) : frames.push(d.toString())));
          resolve({ ws, closed: new Promise((r) => ws.on("close", (code) => r(code))) });
        }),
      );
      const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("./agent.mts", import.meta.url)));
      agent.local = true;
      agent.recordingsDir = root;
      agent.jobs.set("lease-0001", { kind: "simulator", slot: 0, stop: async () => {}, socket: "x", udid: "UDID", set: path.join(root, "set"), user: "afk-lease-600" });
      await agent.record({ jobId: "lease-0001", recording: "rec-00002687", path: "/mac-stream/a", port });
      const a = await conn;
      for (let i = 0; i < 200 && !frames.some((f) => f.includes("started")); i++) await new Promise((r) => setTimeout(r, 25));
      const at = Date.now();
      a.ws.send(JSON.stringify({ stop: true }));
      expect(await a.closed).toBe(1000);
      expect(Date.now() - at).toBeLessThan(5000);
      expect(frames.map((f) => JSON.parse(f)).filter((f) => "turns" in f)).toEqual([{ turns: [] }]);
      expect(Buffer.concat(bytes).toString()).toBe("clip-bytes");
      expect(agent.takes.size).toBe(0);
      // Both streams went through lease-run as the lease user, never xcrun straight from sudo.
      const ran = readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(ran.filter((l) => / (recordVideo|stream) /.test(l)).every((l) => l.startsWith(`afk-lease-600 ${leaseRun} simctl `))).toBe(true);
      expect(ran.some((l) => l.includes("recordVideo"))).toBe(true);
    } finally {
      wss.close();
      Object.assign(buildTools, saved);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the Mac service's disk (AFK-872)", () => {
  const GB = 2 ** 30;
  const now = Date.parse("2026-10-14T06:00:00Z");
  const day = 24 * 3_600_000;

  it("takes the repo built longest ago first, until the slot fits, and never the one just built", () => {
    const repos = [
      { key: "acme-shop", bytes: 4 * GB, usedAt: now - 60_000 },
      { key: "shop-shop-589", bytes: 3.6 * GB, usedAt: now - 4 * day },
      { key: "shop", bytes: 3.5 * GB, usedAt: now - 3 * day },
      { key: "afk-afk", bytes: 0.1 * GB, usedAt: now - 2 * day },
    ];
    expect(slotEvictions(repos, "acme-shop", now, 8 * GB)).toEqual(["shop-shop-589"]);
    expect(slotEvictions(repos, "acme-shop", now, 7 * GB)).toEqual(["shop-shop-589", "shop"]);
    expect(slotEvictions(repos, "acme-shop", now, 12 * GB)).toEqual([]);
    // Over on its own: it stays, and so does anything built within the hour.
    expect(slotEvictions([{ key: "big", bytes: 9 * GB, usedAt: now }, { key: "busy", bytes: GB, usedAt: now - SLOT_IN_USE_MS + 1 }], "big", now, 8 * GB)).toEqual([]);
  });

  it("removes a slot's least recently built repo, DerivedData and checkout both", async () => {
    const slot = mkdtempSync(path.join(tmpdir(), "afk-slot-"));
    const make = (rel: string, bytes: number, at: number) => {
      mkdirSync(path.join(slot, rel), { recursive: true });
      writeFileSync(path.join(slot, rel, "blob"), Buffer.alloc(bytes, 1));
      utimesSync(path.join(slot, rel), new Date(at), new Date(at));
    };
    make("src/old/repo", 300_000, now - 3 * day);
    make("DerivedData/old-repo", 300_000, now - 3 * day);
    make("DerivedData/orphan", 300_000, now - 5 * day);
    make("src/new/repo", 300_000, now);
    make("DerivedData/new-repo", 300_000, now);
    try {
      expect((await holdSlot(slot, "new-repo", now, 700_000)).sort()).toEqual(["old-repo", "orphan"]);
      expect(existsSync(path.join(slot, "src/old"))).toBe(false);
      expect(existsSync(path.join(slot, "DerivedData/old-repo"))).toBe(false);
      expect(existsSync(path.join(slot, "DerivedData/new-repo/blob"))).toBe(true);
      expect(existsSync(path.join(slot, "src/new/repo/blob"))).toBe(true);
    } finally {
      rmSync(slot, { recursive: true, force: true });
    }
  });

  it("reports the builds and tests it keeps, and removes only those afk names", async () => {
    const work = mkdtempSync(path.join(tmpdir(), "afk-mac-"));
    const ids = { named: "0b5e1a6c-0000-4000-8000-000000000001", theirs: "0b5e1a6c-0000-4000-8000-000000000002", tested: "0b5e1a6c-0000-4000-8000-000000000003", running: "0b5e1a6c-0000-4000-8000-000000000004" };
    for (const id of [ids.named, ids.theirs, ids.running]) mkdirSync(path.join(work, "builds", id, "A.app"), { recursive: true });
    mkdirSync(path.join(work, "results", `${ids.tested}.xcresult`), { recursive: true });
    // A journey run's report and composed recording go with it (AFK-1864, AFK-3651).
    writeFileSync(path.join(work, "results", `${ids.tested}.report`), "<testsuites/>");
    mkdirSync(path.join(work, "results", `${ids.tested}.composed`), { recursive: true });
    mkdirSync(path.join(work, "logs"), { recursive: true });
    writeFileSync(path.join(work, "logs", `${ids.named}.log`), "log");
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("./agent.mts", import.meta.url)));
    agent.work = work;
    agent.jobs.set(ids.running, { kind: "build", slot: 0, stop: async () => {} });
    try {
      expect(agent.keptJobs().sort()).toEqual([ids.named, ids.theirs, ids.tested].sort());
      agent.inventory = async () => ({}) as MacHello;
      // A running job is never removed, even named; "../x" is not a job.
      agent.api = async () => ({ macId: "m", agentVersion: agent.version, ended: [], unnamed: [ids.named, ids.tested, ids.running, "../x"] });
      await agent.hello();
      expect(readdirSync(path.join(work, "builds")).sort()).toEqual([ids.theirs, ids.running].sort());
      expect(readdirSync(path.join(work, "results"))).toEqual([]);
      expect(readdirSync(path.join(work, "logs"))).toEqual([]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("withFetchCredential", () => {
  it("hands the fetch the token in a mode-600 file it removes after, and its environment only the file's path (AFK-859)", async () => {
    const token = "mac-token-secret-0123456789";
    let file = "";
    const childEnv = await withFetchCredential("http://afk.test:2350/", token, async (env) => {
      const n = Number(env.GIT_CONFIG_COUNT) - 1;
      expect(env[`GIT_CONFIG_KEY_${n}`]).toBe("include.path");
      file = env[`GIT_CONFIG_VALUE_${n}`]!;
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(readFileSync(file, "utf8")).toBe(`[http "http://afk.test:2350/git/"]\n\textraHeader = Authorization: Bearer ${token}\n`);
      const child = spawn("env", [], { env });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      await once(child, "exit");
      return out;
    });
    expect(childEnv).not.toContain(token);
    expect(childEnv).not.toContain("Bearer");
    expect(existsSync(path.dirname(file))).toBe(false);
  });

  it("removes the file when the fetch fails", async () => {
    let file = "";
    await expect(
      withFetchCredential("http://afk.test:2350", "t", async (env) => {
        file = env[`GIT_CONFIG_VALUE_${Number(env.GIT_CONFIG_COUNT) - 1}`]!;
        throw new Error("fetch failed");
      }),
    ).rejects.toThrow("fetch failed");
    expect(existsSync(file)).toBe(false);
  });
});

describe("the door's certificate (AFK-1931)", () => {
  const openssl = (() => {
    try {
      execFileSync("openssl", ["version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!openssl)("writes a request openssl reads, signed by its key, for the Mac's own name", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-mac-csr-"));
    try {
      const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
      writeFileSync(path.join(dir, "req.csr"), certificateRequest(key, macCommonName("m-1")));
      const out = execFileSync("openssl", ["req", "-in", path.join(dir, "req.csr"), "-noout", "-verify", "-subject"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(out).toMatch(/CN\s*=\s*afk-mac:m-1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renews once a third of its life is left, and says when it has lapsed", () => {
    const from = "2026-10-23T00:00:00.000Z";
    const to = "2026-10-25T00:00:00.000Z";
    expect(renewDue(from, to, Date.parse("2026-10-24T07:59:00Z"))).toBe("ok");
    expect(renewDue(from, to, Date.parse("2026-10-24T08:01:00Z"))).toBe("renew");
    expect(renewDue(from, to, Date.parse("2026-10-25T00:00:00Z"))).toBe("lapsed");
  });

  // The Mac agent may only take afk's types, so the door's code is a copy of
  // the cell agent's (AFK-1931). Each agent's test holds its copy to the
  // answers in door.fixture.ts (AFK-2549), as cell-agent/agent.test.ts does.
  it("writes the door's request as the cell agent does, for one key and name", () => {
    expect(requestInfo(certificateRequest(doorKey(), DOOR_CN))).toBe(DOOR_REQUEST_INFO);
  });

  it("names itself as the hub signs it, and renews when a cell does", () => {
    expect(macCommonName("m-1")).toBe(hubMacCommonName("m-1"));
    expect(DOOR_CN).toBe(macCommonName("m-1"));
    expect(renewAnswers(renewDue)).toEqual(RENEW_ANSWERS);
  });

  it("sends a renewal and a join the hub's tables keep whole (AFK-2549)", () => {
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const csr = certificateRequest(key, macCommonName("m-1"));
    expect(readFields(MAC_RENEWAL, { csr })).toEqual({ csr });
    // As setup-mac.sh sends it: on a hub with a request, off one without.
    expect(readFields(MAC_JOIN, { code: "m-1.secret", csr })).toEqual({ code: "m-1.secret", csr });
    expect(readFields(MAC_JOIN, { code: "m-1.secret" })).toEqual({ code: "m-1.secret" });
    expect(readFields(MAC_JOIN, { code: "m-1.secret", csr: "" })).toEqual({ code: "m-1.secret", csr: null });
    expect(readFields(MAC_JOIN, { code: 7 })).toEqual({});
  });

  it("names the certificate to git for the remote's fetch, beside the token", async () => {
    const door = doorFiles("/tmp/afk-door-x");
    await withFetchCredential("https://machines.afk.test", "t", async (env) => {
      const file = env[`GIT_CONFIG_VALUE_${Number(env.GIT_CONFIG_COUNT) - 1}`]!;
      expect(readFileSync(file, "utf8")).toBe(
        `[http "https://machines.afk.test/git/"]\n\textraHeader = Authorization: Bearer t\n\tsslCert = ${door.pem}\n\tsslKey = ${door.pem}\n`,
      );
    }, door);
  });
});

describe("a signing job's .p12 and its identity's issuer (AFK-859, AFK-11379)", () => {
  const openssl = (() => {
    try {
      execFileSync("openssl", ["version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!openssl)("makes the .p12 with its password read from a file, never on openssl's argv or in its environment (AFK-859)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-p12-"));
    try {
      const key = path.join(dir, "key.pem");
      const cert = path.join(dir, "cert.pem");
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=afk-test"], { stdio: "ignore" });
      const password = "p12-password-0123456789abcdef";
      const pass = path.join(dir, "p12-pass");
      writeFileSync(pass, password, { mode: 0o600 });
      const args = p12ExportArgs({ key, cert, p12: path.join(dir, "id.p12"), pass });
      expect(args.join(" ")).not.toContain(password);
      execFileSync("openssl", args, { stdio: "ignore" });
      // The password it was made with opens it.
      execFileSync("openssl", ["pkcs12", "-in", path.join(dir, "id.p12"), "-passin", `file:${pass}`, "-noout"], { stdio: "ignore" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A CA, a leaf it issued naming `aia` as its issuer's address, and a CA of the same name that issued nothing. */
  function chain(dir: string, aia: string) {
    const ext = path.join(dir, "ext.cnf");
    writeFileSync(ext, `[ca]\nbasicConstraints=critical,CA:true\nkeyUsage=keyCertSign\n[leaf]\nbasicConstraints=CA:false\nauthorityInfoAccess=caIssuers;URI:${aia}\n`);
    const ca = (name: string) => {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, `${name}.key`), "-out", path.join(dir, `${name}.pem`), "-days", "1", "-subj", "/CN=Fixture WWDR CA", "-extensions", "ca", "-config", ext, "-set_serial", "1"], { stdio: "ignore", env: { ...process.env, OPENSSL_CONF: ext } });
    };
    ca("ca");
    ca("impostor");
    execFileSync("openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, "leaf.key"), "-out", path.join(dir, "leaf.csr"), "-subj", "/CN=Apple Development: Fixture (ABCDE12345)"], { stdio: "ignore", env: { ...process.env, OPENSSL_CONF: ext } });
    execFileSync("openssl", ["x509", "-req", "-in", path.join(dir, "leaf.csr"), "-CA", path.join(dir, "ca.pem"), "-CAkey", path.join(dir, "ca.key"), "-set_serial", "2", "-days", "1", "-extfile", ext, "-extensions", "leaf", "-out", path.join(dir, "leaf.pem")], { stdio: "ignore" });
    const read = (name: string) => new X509Certificate(readFileSync(path.join(dir, `${name}.pem`)));
    return { ca: read("ca"), impostor: read("impostor"), leaf: read("leaf") };
  }

  function serving(cert: X509Certificate, asked: string[]): typeof fetch {
    return (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response(new Uint8Array(cert.raw));
    }) as typeof fetch;
  }

  it.skipIf(!openssl)("is fetched from the address the certificate names, and taken where it signed the certificate", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-issuer-"));
    try {
      const { ca, leaf } = chain(dir, "http://certs.apple.com/wwdrg3.der");
      expect(issuerUrl(leaf)).toBe("http://certs.apple.com/wwdrg3.der");
      const asked: string[] = [];
      const issuer = await fetchIssuer(leaf, serving(ca, asked));
      expect(asked).toEqual(["http://certs.apple.com/wwdrg3.der"]);
      expect(issuer?.fingerprint256).toBe(ca.fingerprint256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!openssl)("is refused where what was fetched has the issuer's name but didn't sign the certificate", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-issuer-"));
    try {
      const { impostor, leaf } = chain(dir, "http://certs.apple.com/wwdrg3.der");
      await expect(fetchIssuer(leaf, serving(impostor, []))).rejects.toThrow(/is not the certificate that issued/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!openssl)("is never fetched from an address off apple.com, nor for a self-signed identity", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-issuer-"));
    try {
      const { ca, leaf } = chain(dir, "http://certs.apple.com.example.net/wwdrg3.der");
      expect(issuerUrl(leaf)).toBeNull();
      const asked: string[] = [];
      await expect(fetchIssuer(leaf, serving(ca, asked))).rejects.toThrow(/no apple\.com address/);
      expect(await fetchIssuer(ca, serving(ca, asked))).toBeNull();
      expect(asked).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** The certificates a .p12 made by makeP12 holds, read with the password it handed back. */
  function certsIn(dir: string, p12: string, password: string): string {
    const pass = path.join(dir, "read-pass");
    writeFileSync(pass, password, { mode: 0o600 });
    return execFileSync("openssl", ["pkcs12", "-in", p12, "-passin", `file:${pass}`, "-nokeys"], { encoding: "utf8" });
  }

  it.skipIf(!openssl)("is made into the job's .p12 by makeP12, its key and password files gone after", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-issuer-"));
    try {
      const { ca } = chain(dir, "http://certs.apple.com/wwdrg3.der");
      const work = path.join(dir, "work");
      mkdirSync(work);
      const said: string[] = [];
      const m = { key: readFileSync(path.join(dir, "leaf.key"), "utf8"), certificate: readFileSync(path.join(dir, "leaf.pem"), "utf8"), profiles: [] };
      const password = await makeP12(work, m, path.join(work, "id.p12"), { say: (s) => said.push(s), get: serving(ca, []) });
      expect(certsIn(dir, path.join(work, "id.p12"), password).match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
      expect(readdirSync(work).sort()).toEqual(["cert.pem", "id.p12", "issuer.pem"]);
      expect(said).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!openssl)("left out where it can't be had, which the job's log says, and the .p12 still holds the identity", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-issuer-"));
    try {
      const { impostor } = chain(dir, "http://certs.apple.com/wwdrg3.der");
      const m = { key: readFileSync(path.join(dir, "leaf.key"), "utf8"), certificate: readFileSync(path.join(dir, "leaf.pem"), "utf8"), profiles: [] };
      const refusing = (async () => new Response("no", { status: 404 })) as typeof fetch;
      const failing = (async () => {
        throw new Error("getaddrinfo ENOTFOUND certs.apple.com");
      }) as typeof fetch;
      for (const [get, why] of [
        [refusing, /http:\/\/certs\.apple\.com\/wwdrg3\.der answered 404/],
        [failing, /ENOTFOUND/],
        [serving(impostor, []), /is not the certificate that issued/],
      ] as const) {
        const work = mkdtempSync(path.join(dir, "work-"));
        const said: string[] = [];
        const password = await makeP12(work, m, path.join(work, "id.p12"), { say: (s) => said.push(s), get });
        const certs = certsIn(dir, path.join(work, "id.p12"), password);
        // The identity alone, and the key and password files gone.
        expect({ certs: certs.match(/BEGIN CERTIFICATE/g)?.length, identity: certs.includes("Apple Development: Fixture"), files: readdirSync(work).sort() }).toEqual({
          certs: 1,
          identity: true,
          files: ["cert.pem", "id.p12"],
        });
        expect(said).toEqual([expect.stringMatching(why)]);
        expect(said[0]).toContain("codesign builds its chain from this Mac's own keychains");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!openssl)("goes into the .p12 beside the identity, so the job's keychain imports it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-issuer-"));
    try {
      chain(dir, "http://certs.apple.com/wwdrg3.der");
      const pass = path.join(dir, "p12-pass");
      writeFileSync(pass, "p12-password-0123456789abcdef", { mode: 0o600 });
      const p12 = path.join(dir, "id.p12");
      execFileSync("openssl", p12ExportArgs({ key: path.join(dir, "leaf.key"), cert: path.join(dir, "leaf.pem"), p12, pass, issuer: path.join(dir, "ca.pem") }), { stdio: "ignore" });
      const certs = execFileSync("openssl", ["pkcs12", "-in", p12, "-passin", `file:${pass}`, "-nokeys"], { encoding: "utf8" });
      expect(certs.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
      expect(certs).toContain("Fixture WWDR CA");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an operation on a lease's own device (AFK-996)", () => {
  const lease = { set: "/Users/x/.afk/mac/sims/s1", udid: "AE3A57C0-5DD6-4706-840B-38B9CD0E0B1C" };

  it("adds a root certificate to that lease's set and device alone, never the Mac's own keychain", () => {
    const [call] = simOpCalls(lease, "add-root-cert", {}, "/tmp/afk-simop-1/root.crt");
    expect(call.argv).toEqual(["--set", lease.set, "keychain", lease.udid, "add-root-cert", "/tmp/afk-simop-1/root.crt"]);
    expect(() => simOpCalls({ set: "", udid: lease.udid }, "add-root-cert", {}, "/tmp/x")).toThrow(/no device up/);
  });

  it("takes no set, udid or device from what afk sent", () => {
    const argv = simOpCalls(lease, "openurl", { url: "https://example.com", set: "/elsewhere", udid: "booted" }).flatMap((c) => c.argv);
    expect(argv).toEqual(["--set", lease.set, "openurl", lease.udid, "https://example.com"]);
  });

  it("boots and waits until it is up", () => {
    expect(simOpCalls(lease, "boot", {}).map((c) => c.argv.slice(2, 3)[0])).toEqual(["boot", "bootstatus"]);
  });

  it("writes the clipboard through stdin, never argv", () => {
    const [call] = simOpCalls(lease, "pbcopy", { text: "a secret-looking value" });
    expect(call.argv).toEqual(["--set", lease.set, "pbcopy", lease.udid]);
    expect(call.input).toBe("a secret-looking value");
  });

  it("asks the root helper for a lease user's clipboard, and runs everything else through xcrun (AFK-2688)", () => {
    expect(pasteboardRequest("afk-lease-601", "pbcopy", lease.udid, { text: "x" })).toEqual({ verb: "pasteboard", name: "afk-lease-601", op: "copy", udid: lease.udid, text: "x" });
    expect(pasteboardRequest("afk-lease-601", "pbpaste", lease.udid, {})).toEqual({ verb: "pasteboard", name: "afk-lease-601", op: "paste", udid: lease.udid });
    expect(pasteboardRequest("afk-lease-601", "openurl", lease.udid, { url: "https://example.com" })).toBeNull();
    // As this agent, on a Mac with no helper, simctl as ever.
    expect(pasteboardRequest(null, "pbcopy", lease.udid, { text: "x" })).toBeNull();
  });

  it("says why simctl failed: its stderr, or how it ended where it said nothing (AFK-2688)", async () => {
    const fail = (script: string, timeout = 10_000) =>
      new Promise<string>((resolve) =>
        execFile("/bin/sh", ["-c", script], { timeout, encoding: "utf8" }, (err, _out, stderr) => resolve(err ? failureOf("simctl pbcopy", err, stderr, timeout) : "passed")),
      );
    expect(await fail("echo 'Unable to connect to device pasteboard.' >&2; exit 1")).toBe("simctl pbcopy: Unable to connect to device pasteboard.");
    // simctl with no pboard in reach, as a lease user once was: a crash, and nothing on stderr.
    expect(await fail("kill -SEGV $$")).toBe("simctl pbcopy was killed by SIGSEGV, saying nothing on stderr");
    expect(await fail("exit 139")).toBe("simctl pbcopy exited 139 (SIGSEGV), saying nothing on stderr");
    expect(await fail("exit 3")).toBe("simctl pbcopy exited 3, saying nothing on stderr");
    expect(await fail("sleep 5", 200)).toBe("simctl pbcopy timed out after 0 s, saying nothing on stderr");
  });

  it("grants, revokes or resets a privacy service for an app", () => {
    expect(simOpCalls(lease, "privacy", { action: "grant", service: "photos", bundleId: "com.example.app" })[0].argv).toEqual([
      "--set", lease.set, "privacy", lease.udid, "grant", "photos", "com.example.app",
    ]);
    expect(simOpCalls(lease, "privacy", { action: "reset", service: "all" })[0].argv).toEqual(["--set", lease.set, "privacy", lease.udid, "reset", "all"]);
    expect(() => simOpCalls(lease, "privacy", { action: "erase", service: "photos", bundleId: "a.b" })).toThrow(/grant, revoke or reset/);
    expect(() => simOpCalls(lease, "privacy", { action: "grant", service: "photos" })).toThrow(/bundle id/);
    expect(() => simOpCalls(lease, "privacy", { action: "grant", service: "--set", bundleId: "a.b" })).toThrow(/service/);
  });

  it("refuses an op it does not know, and a URL with no scheme", () => {
    expect(() => simOpCalls(lease, "erase", {})).toThrow(/does not erase/);
    expect(() => simOpCalls(lease, "openurl", { url: "-h" })).toThrow(/url/);
  });
});

describe("readProfilePlist (AFK-1252)", () => {
  // A decoded .mobileprovision as `security cms -D` writes it: dates and data,
  // which plutil's JSON conversion refuses, beside the keys a job reads.
  const profile = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>AppIDName</key><string>Acme Till</string>
  <key>CreationDate</key><date>2026-10-01T09:00:00Z</date>
  <key>DER-Encoded-Profile</key><data>MIIBAgMEBQY=</data>
  <key>DeveloperCertificates</key><array><data>MIIBAgMEBQY=</data></array>
  <key>Entitlements</key>
  <dict>
    <key>application-identifier</key><string>TEAM123456.com.acme.till</string>
    <key>get-task-allow</key><true/>
  </dict>
  <key>ExpirationDate</key><date>2027-10-01T09:00:00Z</date>
  <key>Name</key><string>Acme Till Development</string>
  <key>TeamIdentifier</key><array><string>TEAM123456</string></array>
  <key>UUID</key><string>ec832fa3-92e4-4b3d-af6a-3a394b3531fc</string>
  <key>Version</key><integer>1</integer>
</dict>
</plist>
`;
  const plutil = existsSync("/usr/bin/plutil");

  it.skipIf(!plutil)("reads a profile holding dates and data", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-profile-"));
    try {
      const plist = path.join(dir, "profile.mobileprovision.plist");
      writeFileSync(plist, profile);
      expect(() => execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { stdio: "pipe" })).toThrow();
      expect(await readProfilePlist(plist)).toEqual({
        uuid: "ec832fa3-92e4-4b3d-af6a-3a394b3531fc",
        name: "Acme Till Development",
        teamId: "TEAM123456",
        appId: "TEAM123456.com.acme.till",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!plutil)("refuses one with no UUID", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-profile-"));
    try {
      const plist = path.join(dir, "profile.mobileprovision.plist");
      writeFileSync(plist, profile.replace(/<key>UUID<\/key><string>[^<]*<\/string>/, ""));
      await expect(readProfilePlist(plist)).rejects.toThrow("no UUID or name");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolving the printers a Mac finds (AFK-8995)", () => {
  it("resolves every one, past the 20 it once took, never more at once than it is given", async () => {
    const found = Array.from({ length: 45 }, (_, i) => `Printer ${i}`);
    const resolved: string[] = [];
    let now = 0;
    let most = 0;
    await inTurns(found, 8, async (p) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 1));
      resolved.push(p);
      now--;
    });
    expect(resolved.sort()).toEqual([...found].sort());
    expect(most).toBe(8);
  });
});
