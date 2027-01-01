import { describe, expect, it } from "vitest";
import { leaseDevice, xcodeOfRuntime, type SimRuntime } from "./agent.mts";

/**
 * Which device a lease gets, and on which iOS (AFK-15312), with simctl stood
 * in by its own JSON: a Mac with iOS 27 beside iOS 26 and Xcode 26.5 selected.
 */
const id = (v: string) => `com.apple.CoreSimulator.SimRuntime.iOS-${v.replace(".", "-")}`;
const runtime = (version: string, ...types: string[]): SimRuntime => ({ platform: "iOS", version, identifier: id(version), isAvailable: true, supportedDeviceTypes: types.map((name) => ({ name })) });
const RUNTIMES = [runtime("26.5", "iPhone 17", "iPhone 11"), runtime("27.0", "iPhone 17", "iPhone 18"), runtime("27.2", "iPhone 17", "iPhone 18")];
const KEPT = { udid: "KEPT", name: "iPhone 17", state: "Shutdown" };
const TILL = { udid: "TILL", name: "Till", state: "Shutdown", deviceTypeIdentifier: "type.iPhone-17" };

function aMac(asUser = true, runtimes = RUNTIMES) {
  const ran: string[][] = [];
  const answer = (args: string[]) => {
    if (args.includes("runtimes")) return JSON.stringify({ runtimes });
    if (args.includes("devices")) return JSON.stringify({ devices: args.includes("--set") ? { [id("26.5")]: [KEPT] } : { [id("27.2")]: [TILL] } });
    ran.push(args);
    return "MADE\n";
  };
  return { ran, maker: { set: "/set", asUser, sim: async (a: string[]) => answer(a), simctl: async (a: string[]) => answer(a), own: "26.5" } };
}

describe("a lease's device (AFK-15312)", () => {
  it("is on the default Xcode's iOS where none is named, and on the newest of the one named", async () => {
    const m = aMac();
    expect(await leaseDevice({ deviceType: "iPhone 17" }, m.maker)).toEqual({ udid: "MADE", name: "iPhone 17", runtime: "iOS 26.5", note: null });
    expect((await leaseDevice({ deviceType: "iPhone 17", runtime: "iOS 27" }, m.maker)).runtime).toBe("iOS 27.2");
    expect((await leaseDevice({ deviceType: "iphone 17", runtime: "27.0" }, m.maker)).runtime).toBe("iOS 27.0");
    expect(m.ran.map((a) => a.at(-1))).toEqual([id("26.5"), id("27.2"), id("27.0")]);
  });

  it("is on the newest iOS that runs its type where the default can't, and refused where the one named can't", async () => {
    const m = aMac();
    expect((await leaseDevice({ deviceType: "iPhone 18" }, m.maker)).runtime).toBe("iOS 27.2");
    await expect(leaseDevice({ deviceType: "iPhone 18", runtime: "iOS 26" }, m.maker)).rejects.toThrow("iOS 26.5 can't run an iPhone 18: this Mac has iOS 26.5, iOS 27.2, iOS 27.0");
    await expect(leaseDevice({ deviceType: "iPhone 17", runtime: "iOS 28" }, m.maker)).rejects.toThrow("this Mac has no iOS 28 runtime: it has iOS 26.5, iOS 27.2, iOS 27.0");
    await expect(leaseDevice({ deviceType: "iPhone 17", runtime: "watchOS 27" }, m.maker)).rejects.toThrow("no watchOS 27 runtime");
    await expect(leaseDevice({ deviceType: "iPhone 17" }, aMac(true, [{ ...RUNTIMES[0], isAvailable: false }]).maker)).rejects.toThrow("this Mac has no iOS runtime: it has none");
    expect(m.ran).toHaveLength(1);
  });

  it("says the iOS of a kept device or a `from`, and refuses either on another than the one named, making nothing", async () => {
    const m = aMac();
    expect(await leaseDevice({ resume: "KEPT" }, m.maker)).toMatchObject({ udid: "KEPT", runtime: "iOS 26.5" });
    expect(await leaseDevice({ resume: "KEPT", runtime: "iOS 26" }, m.maker)).toMatchObject({ udid: "KEPT" });
    await expect(leaseDevice({ resume: "KEPT", runtime: "iOS 27" }, m.maker)).rejects.toThrow("iPhone 17 is on iOS 26.5, not iOS 27");
    await expect(leaseDevice({ from: "Till", runtime: "iOS 26" }, m.maker)).rejects.toThrow("Till is on iOS 27.2, not iOS 26");
    expect(m.ran).toEqual([]);
    const fresh = await leaseDevice({ from: "Till" }, m.maker);
    expect(fresh).toMatchObject({ udid: "MADE", name: "Till", runtime: "iOS 27.2", note: expect.stringContaining("made fresh, not cloned") });
    expect(m.ran).toEqual([["--set", "/set", "create", "Till", "type.iPhone-17", id("27.2")]]);
    const own = aMac(false);
    expect(await leaseDevice({ from: "Till" }, own.maker)).toMatchObject({ udid: "MADE", runtime: "iOS 27.2", note: null });
    expect(own.ran).toEqual([["clone", "TILL", "Till", "/set"]]);
  });

  it("takes its Xcode's files from the Xcode of its iOS, else from the default one", () => {
    const xcodes = ["27", "26.5", "27.2"].map((version) => ({ version, path: `/Applications/Xcode-${version}.app`, selected: version === "26.5" }));
    const of = (version: string | null) => xcodeOfRuntime(xcodes, version)?.version;
    expect([of("26.5"), of("27.2"), of("18.6"), of(null)]).toEqual(["26.5", "27.2", "26.5", "26.5"]);
    expect(xcodeOfRuntime([], "27.2")).toBeNull();
  });
});
