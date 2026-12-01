import { format } from "date-fns/format";
import { describe, expect, it } from "vitest";
import { hotspotPast, noHotspots, trackFloor, unreadNote } from "./metrics-code-health-list-words";
import { adoptedProduct, allClients, notAdoptedProduct } from "./metrics-code-health.fixture";
import { mainDetail, refusedDetail, setAsideDetail, shareDetail, shareMoved } from "./metrics-code-health-words";

/** The words of each state of Metrics' Code health section that the design doesn't draw, as the plan's words table gives them (AFK-11279, criterion 12). */

const d = (iso: string) => format(new Date(iso), "d MMM");

describe("the tiles' words", () => {
  it("say a week before a record began is not recorded, from the day each began", () => {
    const s = adoptedProduct();
    const before = s.weeks[0];
    expect(shareDetail(s, before.landed, null).long).toBe(`Not recorded before ${d(s.began.counts!)}.`);
    expect(setAsideDetail(s, before.landed).long).toBe(`Not recorded before ${d(s.began.counts!)}.`);
    expect(refusedDetail(s, before, null).long).toBe(`Not recorded before ${d(s.began.asks!)}.`);
    expect(mainDetail(s, before, null).long).toBe(`Not recorded before ${d(s.began.readings!)}.`);
  });

  it("say a week with nothing landed, and a week whose main wasn't read", () => {
    const s = notAdoptedProduct();
    expect(shareDetail(s, s.weeks[3].landed, null).long).toBe("No new or changed function landed.");
    expect(mainDetail(s, { ...s.weeks[5], main: null }, null).long).toBe("Not read this week.");
  });

  it("say why main couldn't be read, where its last reading in the week failed", () => {
    const s = adoptedProduct();
    const week = { ...s.weeks[5], main: null, failed: { on: "2027-01-07T03:00:00.000Z", why: "the reading's pod found no room in the cell." } };
    expect(mainDetail(s, week, null).long).toBe(`Couldn't read main on ${d(week.failed.on)}: the reading's pod found no room in the cell.`);
  });

  it("count the products whose mains weren't read at All, naming one, and say all where every one was", () => {
    const s = { ...allClients(), unread: ["Globex Portal", "Acme Storefront"], expected: 5 };
    expect(mainDetail(s, s.weeks[5], 4).long).toMatch(/, in 3 of 5 products\. 2 products' mains weren't read this week\.$/);
    const every = { ...allClients(), unread: [], expected: 3 };
    expect(mainDetail(every, every.weeks[5], 4).long).toMatch(/, in all 3 products\.$/);
  });

  it("say where no product in scope refuses, and a share moved by a whole point", () => {
    expect(refusedDetail({ ...allClients(), adopted: 0 }, allClients().weeks[5], 4).long).toBe(
      "Nothing refuses a function past a limit: no product's Verification standard has a Code health section.",
    );
    expect(shareMoved(1000, 990)?.words).toEqual({ long: "Up 1 point on last week", short: "Up 1 point" });
    expect(shareMoved(975, 975)?.words.long).toBe("Level with last week");
    expect(shareMoved(970, null)).toBeNull();
  });
});

describe("the lists' words", () => {
  it("start By week's track at 90%, or lower where a share is below it", () => {
    expect(trackFloor([null, 0.976, 0.995])).toBe(0.9);
    expect(trackFloor([0.472, 0.99])).toBe(0.4);
    expect(trackFloor([0.9, null])).toBe(0.9);
  });

  it("give a hotspot's own figures in the reading's words, or count them where a reading kept no words", () => {
    expect(hotspotPast({ repo: null, path: "a.ts", functions: 18, figures: ["average complexity 7.7 (limit 3.9)"], landings: 3 })).toBe("18 functions, and average complexity 7.7 (limit 3.9)");
    expect(hotspotPast({ repo: null, path: "a.ts", functions: 1, figures: 2, landings: 3 })).toBe("1 function, and 2 of the file's own figures");
    expect(hotspotPast({ repo: null, path: "a.ts", functions: 0, figures: ["file lines 1,200 (limit 999)"], landings: 3 })).toBe("file lines 1,200 (limit 999)");
  });

  it("say why there is no hotspot, leaving the count out where a reading kept none", () => {
    expect(noHotspots({ rows: [], changed: 0, withFindings: null, past: 4 })).toBe("No file past a limit changed in the last four weeks.");
    expect(noHotspots({ rows: [], changed: 0, withFindings: 1, past: 4 })).toBe("No file past a limit changed in the last four weeks. 1 file past a limit sits untouched at main.");
  });

  it("leave the foot note out where nothing went unread, and say what did", () => {
    const none = { newOrChanged: 5, missed: 0, explained: 0, noReading: 0, filesUnread: 0, share: 1 };
    expect(unreadNote(none, true)).toBeNull();
    expect(unreadNote(null, true)).toBeNull();
    expect(unreadNote({ ...none, noReading: 1 }, false)).toBe("That week 1 landing had no reading. None of it counts as clean.");
  });
});
