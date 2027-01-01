import { expect, it } from "vitest";
import { isRuntime } from "./agent.mts";
import { runtimeMatches } from "../src/lib/mac-service/placement.ts";

/**
 * The hub places a lease by the iOS it names and the agent makes the device
 * on it, each with its own reading of the words, since the agent is served as
 * one file: both read every spelling alike (AFK-15312).
 */
it("reads the iOS a lease names as its Mac's agent does", () => {
  const haves = [["iOS", "26.5"], ["iOS", "27.0"], ["iOS", "27.2"], ["iOS", "27.2.1"], ["watchOS", "27.2"]];
  const wants = ["iOS 27", "27", "ios 27.0", "27.2", " iOS  27.2 ", "27.2.0", "2", "watchOS 27", "iOS", "27 beta", "iOS 27 beta", "27.", "", "  "];
  const read = (is: (platform: string, version: string, want: string) => boolean) =>
    Object.fromEntries(wants.map((want) => [want, haves.filter(([platform, version]) => is(platform, version, want)).map((h) => h.join(" "))]));
  const hub = read((platform, version, want) => runtimeMatches({ platform, version }, want));
  expect(read((platform, version, want) => isRuntime(`${platform} ${version}`, want))).toEqual(hub);
  expect(hub).toMatchObject({ "iOS 27": ["iOS 27.0", "iOS 27.2", "iOS 27.2.1"], "watchOS 27": ["watchOS 27.2"], iOS: [], "  ": [] });
});
