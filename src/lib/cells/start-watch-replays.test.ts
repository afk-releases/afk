// AFK-9122: the cell-start alert replayed against the record. From 3 to 22 Nov
// 2026 it pushed 16 times, and in most of them the cell was starting nearly
// every session. Each replay below is a cell's starts as session_events
// recorded them, by the time each was asked for after the replay began, its
// job, and how it went: `u<s>` its first turn <s> seconds after the ask,
// `f<s>` a failure then, `n` neither. A failure 20 minutes or more after the
// ask is a hello timeout, any sooner one the cell's refusal. Fixtures name no
// client or cell (afk is public): a busy cell or a quiet one, times and counts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ nudge: vi.fn() }));
vi.mock("../live", () => live);

import { cellStartAlerts, cellStartReading, resetStartWatchForTests, startAsked, startDropped, startFailed, startFirstTurn, startHelloed, watchCellStarts } from "./start-watch";

const CELL = { id: "cell-a", name: "a busy cell", pause: null };

interface Replayed {
  /** Each time the alert went up, and the title it showed then. */
  ups: { at: number; title: string }[];
  /** When it was up at a tick, by the tick's time. */
  upAt: (t: number) => boolean;
}

/**
 * Drive the watch through `starts` from `t0`, ticking every 30 s as the
 * clock does until `until`. The watch has run for two hours before, so
 * "since afk's server started watching" plays no part.
 */
function replay(starts: string, t0: number, until: number): Replayed {
  resetStartWatchForTests(t0 - 2 * 3600_000);
  const events: { at: number; run: () => void }[] = [];
  starts
    .split(",")
    .filter(Boolean)
    .forEach((start, i) => {
      const [off, job, how] = start.split(" ");
      const asked = t0 + Number(off) * 1000;
      const id = `s${i}`;
      events.push({ at: asked, run: () => startAsked(CELL.id, CELL.name, id, asked, job) });
      const after = Number(how.slice(1)) * 1000;
      if (how[0] === "u") {
        events.push({
          at: asked + after,
          run: () => {
            // As `watchFirstTurn` hears it: the hello, then the first turn, which ends the watch on the start.
            startHelloed(id, asked + after);
            startDropped(id);
            startFirstTurn(CELL.id, asked + after, job);
          },
        });
      } else if (how[0] === "f") {
        events.push({ at: asked + after, run: () => startFailed(CELL.id, CELL.name, id, after >= 20 * 60_000 ? "hello" : "pod", null, asked + after) });
      }
    });
  events.sort((a, b) => a.at - b.at);
  const ups: Replayed["ups"] = [];
  const up = new Set<number>();
  let next = 0;
  let was = false;
  for (let t = t0; t <= until; t += 30_000) {
    while (next < events.length && events[next].at <= t) events[next++].run();
    watchCellStarts([CELL], t);
    const failing = cellStartReading(CELL.id, t).failing;
    if (failing) up.add(t);
    if (failing && !was) ups.push({ at: t, title: cellStartAlerts(t)[0].title });
    was = failing;
  }
  return { ups, upAt: (t) => up.has(t - ((t - t0) % 30_000)) };
}

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;

beforeEach(() => live.nudge.mockClear());

describe("the cell-start alert replayed against the record (AFK-9122)", () => {
  it("1. a busy cell where one Do's resume goes 18 minutes without a hello, twice, while 20 other starts reach their first turn within 40 s, raises nothing", () => {
    // 01:20 to 02:45 UTC on 22 Nov 2026.
    const t0 = at("2026-11-22T01:20:00Z");
    const r = replay(
      "1 verify u24,79 do u24,163 do u25,232 explore u17,415 tech_lead u23,463 ops_manager u20,541 explore u17," +
      "752 verify u18,808 verify u32,818 verify u21,1065 ops_manager u21,1122 do u41,1259 security_lead u27," +
      "1303 verify u28,1613 do u1110,1646 do u30,1659 do u38,1850 verify u29,1964 do u33,2041 explore u43," +
      "2060 verify u24,2507 do u31,3171 do u1111,3482 delivery_lead u33,3656 security_lead u18,3675 tech_lead u28," +
      "4321 tech_lead u19,",
      t0,
      at("2026-11-22T02:45:00Z"),
    );
    expect(r.ups).toEqual([]);
    expect(live.nudge).not.toHaveBeenCalled();
  });

  it("2. one failure and one overdue start among 46 starts, and among 72, raise nothing", () => {
    for (const push of ["2026-11-18T22:03:14Z", "2026-11-20T22:01:11Z"]) {
      const p = PUSHES.find((x) => x.push === push)!;
      const r = replay(p.starts, at(push) - 70 * MIN, at(push) + 5 * MIN);
      expect(r.ups, push).toEqual([]);
    }
  });

  it("3. a cell whose pod quota refuses most new pods from 10:16:44 raises it within 15 minutes, while some starts still get through", () => {
    // 09:45 to 10:40 UTC on 17 Nov 2026 (AFK-7831): from 10:16:44 every pod past the namespace quota was refused.
    const t0 = at("2026-11-17T09:45:00Z");
    const r = replay(
      "28 do u30,74 do u41,85 security_lead u61,96 verify u50,96 do u50,97 do u720,100 do u1046,101 do u374," +
      "109 do u37,122 do u83,134 do u72,348 ops_manager u30,393 delivery_lead u34,457 do u47,503 do u70," +
      "521 verify u58,527 verify u46,531 verify u42,531 do u694,533 do u51,540 do u65,543 do u349,726 do u103," +
      "863 ops_manager u26,920 do u66,953 verify u57,953 do u33,1016 do u55,1162 do u74,1163 do u168,1195 do u278," +
      "1195 verify u41,1196 do u277,1364 ops_manager u65,1444 do u81,1477 do u72,1481 do u68,1527 tech_lead u21," +
      "1549 do u33,1617 do u59,1669 do u46,1678 do u38,1688 do u57,1689 do u73,1701 do u60,1702 do u60,1751 do u32," +
      "1753 do u26,1755 do u24,1762 do u21,1763 do u58,1777 do u44,1778 do u43,1791 ops_manager u26,1793 do u30," +
      "1809 do u39,1810 do u38,1828 do u31,1837 do u91,1847 explore u82,1854 verify u75,1856 do u73,1858 do u71," +
      "1869 do u60,1869 explore u60,1873 ux_manager u56,1880 do u49,1892 explore u37,1898 do f7,1899 do f6," +
      "1901 security_lead f8,1912 do u73,1913 do f9,1929 do f11,1931 do u82,1938 security_lead f5,1939 explore f5," +
      "1969 do f26,1977 do f18,2006 do f9,2007 do f8,2012 explore f9,2033 do f17,2034 do f16,2052 do u57," +
      "2064 do f10,2065 do u80,2079 do u67,2089 do f10,2107 explore u40,2118 do f9,2119 do f8,2137 do u20," +
      "2139 do f12,2149 do f7,2153 do f10,2168 do f10,2174 ops_manager f8,2175 do f8,2215 explore u24,2228 do u80," +
      "2289 verify f10,2311 explore f10,2331 verify u47,2343 do u84,2391 tech_lead f8,2447 do u98,2448 do u97," +
      "2457 verify u89,2458 do u88,2459 do u87,2506 do u39,2508 do f10,2523 do u26,2528 do f7,2540 do f10," +
      "2543 do f7,2562 do f16,2564 do f14,2588 do f6,2589 do f9,2602 security_lead f11,2604 do f9,2616 explore f15," +
      "2623 do u71,2624 tech_lead f12,2627 ops_manager f9,2629 do f7,2636 do f8,2636 do f7,2637 security_lead f16," +
      "2659 ops_manager u35,2659 tech_lead f10,2666 do u47,2666 do f7,2669 architect f11,2685 explore f7," +
      "2695 do f10,2696 do f8,2715 do f9,2716 do u50,2719 architect f10,2728 do f12,2759 do u74,2768 do u65," +
      "2784 do u49,2799 do f10,2813 do f6,2816 do u88,2829 do f9,2830 do f8,2830 tech_lead f8,2869 do f11," +
      "2871 do f10,2879 do f7,2886 do f16,2896 do f16,2907 tech_lead f17,2918 do f18,2921 explore f15," +
      "2928 explore f18,2945 do f7,2957 do u363,2962 tech_lead f10,2963 explore f10,2975 verify f10,2978 do u265," +
      "2994 verify u78,2996 verify u76,3023 do u187,3143 do u35,3144 do u34,3200 do u101,3222 do u96," +
      "3229 security_lead u88,3231 explore u88,3236 explore u81,3282 do u87,3291 do u300,3291 do u203," +
      "3295 ops_manager u74,3298 do u194,",
      t0,
      at("2026-11-17T10:40:00Z"),
    );
    expect(r.ups.length).toBeGreaterThan(0);
    expect(r.ups[0].at).toBeGreaterThanOrEqual(at("2026-11-17T10:16:44Z"));
    expect(r.ups[0].at).toBeLessThanOrEqual(at("2026-11-17T10:31:44Z"));
    expect(r.upAt(at("2026-11-17T10:31:44Z"))).toBe(true);
  });

  it("3. the same refusals raise it within 15 minutes on what the whole cell shows, even with no job of its own outnumbered", () => {
    // Every start's job said as one, so only the cell-wide count can raise it.
    const t0 = at("2026-11-17T09:45:00Z");
    const r = replay(
      (
        "28 do u30,74 do u41,85 security_lead u61,96 verify u50,96 do u50,97 do u720,100 do u1046,101 do u374," +
        "109 do u37,122 do u83,134 do u72,348 ops_manager u30,393 delivery_lead u34,457 do u47,503 do u70," +
        "521 verify u58,527 verify u46,531 verify u42,531 do u694,533 do u51,540 do u65,543 do u349,726 do u103," +
        "863 ops_manager u26,920 do u66,953 verify u57,953 do u33,1016 do u55,1162 do u74,1163 do u168,1195 do u278," +
        "1195 verify u41,1196 do u277,1364 ops_manager u65,1444 do u81,1477 do u72,1481 do u68,1527 tech_lead u21," +
        "1549 do u33,1617 do u59,1669 do u46,1678 do u38,1688 do u57,1689 do u73,1701 do u60,1702 do u60,1751 do u32," +
        "1753 do u26,1755 do u24,1762 do u21,1763 do u58,1777 do u44,1778 do u43,1791 ops_manager u26,1793 do u30," +
        "1809 do u39,1810 do u38,1828 do u31,1837 do u91,1847 explore u82,1854 verify u75,1856 do u73,1858 do u71," +
        "1869 do u60,1869 explore u60,1873 ux_manager u56,1880 do u49,1892 explore u37,1898 do f7,1899 do f6," +
        "1901 security_lead f8,1912 do u73,1913 do f9,1929 do f11,1931 do u82,1938 security_lead f5,1939 explore f5," +
        "1969 do f26,1977 do f18,2006 do f9,2007 do f8,2012 explore f9,2033 do f17,2034 do f16,2052 do u57," +
        "2064 do f10,2065 do u80,2079 do u67,2089 do f10,2107 explore u40,2118 do f9,2119 do f8,2137 do u20," +
        "2139 do f12,2149 do f7,2153 do f10,2168 do f10,2174 ops_manager f8,2175 do f8,2215 explore u24,2228 do u80," +
        "2289 verify f10,2311 explore f10,2331 verify u47,2343 do u84,2391 tech_lead f8,2447 do u98,2448 do u97," +
        "2457 verify u89,2458 do u88,2459 do u87,2506 do u39,2508 do f10,2523 do u26,2528 do f7,2540 do f10," +
        "2543 do f7,2562 do f16,2564 do f14,2588 do f6,2589 do f9,2602 security_lead f11,2604 do f9,2616 explore f15," +
        "2623 do u71,2624 tech_lead f12,2627 ops_manager f9,2629 do f7,2636 do f8,2636 do f7,2637 security_lead f16," +
        "2659 ops_manager u35,2659 tech_lead f10,2666 do u47,2666 do f7,2669 architect f11,2685 explore f7," +
        "2695 do f10,2696 do f8,2715 do f9,2716 do u50,2719 architect f10,2728 do f12,2759 do u74,2768 do u65," +
        "2784 do u49,2799 do f10,2813 do f6,2816 do u88,2829 do f9,2830 do f8,2830 tech_lead f8,2869 do f11," +
        "2871 do f10,2879 do f7,2886 do f16,2896 do f16,2907 tech_lead f17,2918 do f18,2921 explore f15," +
        "2928 explore f18,2945 do f7,2957 do u363,2962 tech_lead f10,2963 explore f10,2975 verify f10,2978 do u265," +
        "2994 verify u78,2996 verify u76,3023 do u187,3143 do u35,3144 do u34,3200 do u101,3222 do u96," +
        "3229 security_lead u88,3231 explore u88,3236 explore u81,3282 do u87,3291 do u300,3291 do u203," +
        "3295 ops_manager u74,3298 do u194,"
      ).replace(/ [a-z_]+ ([ufn])/g, " do $1"),
      t0,
      at("2026-11-17T10:40:00Z"),
    );
    expect(r.ups[0].at).toBeGreaterThanOrEqual(at("2026-11-17T10:16:44Z"));
    expect(r.ups[0].at).toBeLessThanOrEqual(at("2026-11-17T10:31:44Z"));
  });

  it("4. a cell where about 50 starts from 05:43 bring 7 to a first turn and the rest never say hello raises it within 30 minutes of the first failure", () => {
    // The shape of 2 Nov 2026 from 05:43 UTC (AFK-4339): a start every 72 s for an hour, every seventh reaching its first turn in a minute.
    const t0 = at("2026-11-02T05:43:00Z");
    const starts = Array.from({ length: 50 }, (_, i) => `${i * 72} do ${i % 7 === 0 ? "u60" : "f1200"}`).join(",");
    const r = replay(starts, t0, t0 + 90 * MIN);
    const firstFailure = t0 + 72_000 + 1200_000;
    expect(r.ups.length).toBeGreaterThan(0);
    expect(r.ups[0].at).toBeLessThanOrEqual(firstFailure + 30 * MIN);
  });

  it("4. the record of 2 Nov from 04:43 UTC, where one start in 29 reached its first turn, raises it within 30 minutes of the first failure", () => {
    const t0 = at("2026-11-02T04:43:00Z");
    const r = replay(
      "589 do u25,613 do f1212,622 do f1218,1060 security_lead f1210,1919 do f1242,1934 do f1219,1949 do f1218," +
      "1956 do f1216,2724 security_lead f1730,3632 do f1212,3641 do f1215,4525 security_lead f1229,4860 do f1274," +
      "4875 do f1272,4875 do f1267,4877 do u154,4890 do f1260,4891 do f1252,5082 explore f2326," +
      "5726 ux_manager f1688,6170 do f1244,6170 do f1244,6180 do f1234,6180 do f1234,6195 do f1219,6195 do f1219," +
      "6210 do f1219,6211 do f1219,6324 security_lead f2357,",
      t0,
      at("2026-11-02T06:45:00Z"),
    );
    const firstFailure = t0 + (613 + 1212) * 1000;
    expect(r.ups[0].at).toBeLessThanOrEqual(firstFailure + 30 * MIN);
  });

  it("10. replays the 16 pushes of 3 to 22 Nov: the 70 minutes before each, and 5 after", () => {
    const raised = PUSHES.map((p) => {
      const r = replay(p.starts, at(p.push) - 70 * MIN, at(p.push) + 5 * MIN);
      // The first 20 minutes warm the watch up: no first turn is on record before them.
      const ups = r.ups.filter((u) => u.at >= at(p.push) - 50 * MIN);
      return { push: p.push, raises: ups.length > 0 ? reasonOf(ups[0].title) : null };
    });
    expect(raised).toEqual(PUSHES.map((p) => ({ push: p.push, raises: p.raises })));
  });
});

/** Which way the rule raised it, read from the title it went up with: a quiet cell, the whole cell, or one job. */
function reasonOf(title: string): string {
  if (title.endsWith("isn't starting sessions")) return "quiet";
  if (title.endsWith("is failing most session starts")) return "cell";
  const job = /is failing most (.+) starts$/.exec(title)?.[1] ?? title;
  return ({ Do: "do", "ops manager": "ops_manager", "security lead": "security_lead" } as Record<string, string>)[job] ?? job;
}

/**
 * The 16 pushes, each with its cell's starts from 70 minutes before it to 5
 * after, offsets from the replay's start, and how the rule raises it now:
 * null where it doesn't, `quiet` where no start there reached its first turn
 * in 15 minutes, `cell` where the cell's failed and overdue starts outnumber
 * its first turns, or the job whose do.
 */
const PUSHES: { push: string; raises: string | null; starts: string }[] = [
  {
    push: "2026-11-03T09:42:13Z",
    raises: "cell",
    starts:
      "124 do u188,139 do u268,139 do u111,154 do u279,154 do u146,177 do u197,180 verify u142,182 verify u453," +
      "184 verify u334,454 do u97,473 verify f377,474 verify u385,476 verify u486,476 do f215," +
      "771 delivery_lead u106,860 do u118,875 do u58,879 verify u142,880 verify f373,881 do u441,1144 verify f416," +
      "1265 do u536,1267 do f191,1280 do u38,1281 do u228,1282 do u114,1283 do u272,1295 do u101," +
      "1373 tech_lead f156,1413 security_lead f117,1529 do u272,1541 security_lead f240,1562 do f281,1562 do f220," +
      "1563 do f213,1572 do f224,1575 do f207,1579 do f217,1645 tech_lead f375,1781 do u137,1787 do u141," +
      "1819 do u110,1848 do u103,1852 explore f168,1890 do f136,1891 do u100,2032 do u312,2324 explore u58," +
      "2474 tech_lead u195,2507 explore u86,2655 do u102,2671 do u124,2685 do f121,2782 explore u33,2812 do u155," +
      "2858 do f192,2914 explore u68,2966 explore u71,2999 ops_manager u149,3116 explore u269," +
      "3299 security_lead u169,3308 ops_manager u77,3442 explore u89,3451 do u130,3466 do u246,3481 do u179," +
      "3496 do u1194,3511 do u1136,3641 explore u1141,3759 verify u2452,3801 explore u923,3861 verify f2140," +
      "4085 verify f1906,4274 verify u1610,4432 ux_manager f392,",
  },
  {
    push: "2026-11-07T02:58:41Z",
    raises: null,
    starts:
      "68 verify u22,307 verify u80,465 do u28,513 verify u53,524 verify u41,652 do u67,1208 do u29,1255 verify u93," +
      "1390 do u61,1440 do u42,1896 do u30,2215 delivery_lead u33,2546 do u30,2657 verify u71,2671 do u57," +
      "3153 do u46,3214 verify u67,3515 do f1213,3973 verify u64,",
  },
  {
    push: "2026-11-07T08:43:08Z",
    raises: "ops_manager",
    starts:
      "1322 verify u34,1332 do u64,1788 do u62,1866 verify u39,1989 do u86,2006 tech_lead u24," +
      "2849 delivery_lead u29,2931 do u27,3722 explore u22,3761 security_lead u39,3769 do u32,4059 tech_lead u111," +
      "4060 ops_manager f55,4064 ops_manager f20,4081 do f34,4095 do u146,4186 do u55,4260 ops_manager u20," +
      "4375 verify u23,",
  },
  {
    push: "2026-11-09T14:45:38Z",
    raises: "quiet",
    starts:
      "257 verify u100,259 verify u98,342 do u53,418 do u50,432 do u42,486 do u72,494 do u64,507 do u83," +
      "585 ops_manager u30,618 do u60,627 do u52,651 explore u59,747 do u72,762 do u57,884 verify u61,898 do u263," +
      "1111 verify u50,1147 verify u32,1148 do u25,1152 do u20,1216 verify u66,1243 do u47,1267 do u27," +
      "1268 ops_manager f11,1335 tech_lead u62,1503 verify u87,1543 do u85,1547 delivery_lead u81," +
      "1552 ops_manager u76,1618 do u89,1634 do u73,1649 do u57,1663 do u43,1740 do u32,1755 do u32,1759 do u34," +
      "1843 do u69,1879 do u32,1880 do u276,1899 do u613,1971 explore u27,2025 do u471,2092 explore u65," +
      "2216 do u280,2216 do u296,2509 verify u82,2525 ops_manager u66,2534 verify u1396,2538 explore u53," +
      "2725 security_lead u1205,2945 do u985,3184 ops_manager u746,3717 delivery_lead u214,3823 explore u107," +
      "3853 verify u76,3887 verify u106,3892 verify u101,3935 ops_manager u59,3937 verify u84," +
      "3937 delivery_lead u84,3938 security_lead u83,3941 do u80,3941 do u82,3957 do u63,4003 verify u79," +
      "4003 verify u82,4027 do u55,4056 explore u27,4107 do u62,4108 do u62,4108 tech_lead u62,4116 do u53," +
      "4116 do u54,4122 do f5,4122 do f5,4152 do u60,4189 tech_lead u27,4246 do u61,4317 explore u37," +
      "4393 verify u71,4467 do u34,",
  },
  {
    push: "2026-11-10T11:19:11Z",
    raises: null,
    starts:
      "73 do u88,170 verify u93,197 do u67,242 do u60,242 do u60,332 do u62,370 explore u22,417 do u72,428 do u92," +
      "430 do u88,433 do u86,725 verify u49,730 verify u45,817 security_lead u22,859 do u68,860 do u70," +
      "880 tech_lead u47,905 tech_lead u37,912 ops_manager u33,913 delivery_lead u88,1011 do u80,1112 do u41," +
      "1127 do u250,1234 ops_manager u34,1506 verify u61,1508 verify u58,1578 do u69,1685 verify u58," +
      "1828 ops_manager u41,1924 do u72,1991 verify u81,2059 do u77,2059 do u78,2067 security_lead u68," +
      "2175 security_lead u108,2213 do u70,2227 do u55,2236 do u69,2322 do u59,2374 do u76,2417 architect u62," +
      "2433 tech_lead u46,2645 verify u34,2844 verify u42,2899 do u51,2961 do u83,2970 do u83,2979 do u76," +
      "2987 security_lead u65,3118 do u77,3119 do u75,3119 do u74,3128 do u65,3129 do u97,3130 do u62," +
      "3343 verify u82,3348 verify u77,3358 do u67,3457 explore u16,3470 ops_manager u38,3682 do u65,3687 do u58," +
      "3696 verify f82,3710 do u483,3727 do f51,3777 do u416,3804 do u314,3809 explore u339,3909 do u236," +
      "3910 do u194,3910 tech_lead f227,3910 do u241,3911 do f226,3911 ops_manager u243,3911 do f226,3911 do u224," +
      "3911 explore f226,3912 ops_manager u232,4034 verify u95,4049 do u50,4049 do u70,4049 do u148,4052 do u73," +
      "4055 do u69,4059 do u89,4069 do f28,4137 explore u95,4203 ux_manager u38,4241 tech_lead u45," +
      "4268 explore u105,4374 verify u1122,4451 explore u25,",
  },
  {
    push: "2026-11-15T16:27:44Z",
    raises: null,
    starts:
      "95 ux_manager u48,143 do u28,167 verify u75,224 security_lead u67,321 do u1012,348 verify u50," +
      "351 ops_manager u48,375 verify u94,381 do u127,383 do u87,493 do u112,576 architect u21,577 do u183," +
      "581 explore u74,722 verify u81,738 do u83,811 do u170,848 ops_manager u76,983 verify u34,986 verify u36," +
      "1005 do u586,1235 do u27,1275 ux_manager u47,1314 do u175,1412 ops_manager u27,1422 do u115,1500 do u65," +
      "1526 do u123,1567 explore u57,1629 do u113,1640 do u253,1640 do u148,1654 tech_lead u83,1758 do f3032," +
      "1816 verify u97,1820 do u444,2224 do u133,2353 do u155,2372 do u238,2408 explore u148,2432 do u168," +
      "2527 explore u193,2542 architect u201,2727 do u251,2779 do u382,2804 do u323,2941 ux_manager u132," +
      "3101 do u118,3128 verify u143,3146 ops_manager u125,3153 do u234,3233 security_lead u92,3351 explore u66," +
      "3372 verify u89,3398 do u246,3528 explore u64,3625 do u249,3634 do u173,3635 do u171,3662 explore u34," +
      "3783 do u35,3815 do u281,3837 do u64,3872 ux_manager u69,3892 do u144,3905 do u90,3966 explore u52," +
      "4022 verify u86,4025 do u165,4038 do u162,4114 tech_lead u46,4116 explore u44,4173 do u232,4204 verify u39," +
      "4206 do u172,4226 explore u75,4314 explore u59,4345 explore u179,4345 do u369,4389 verify u122,4398 do u112," +
      "4432 do u497,4456 do u172,",
  },
  {
    push: "2026-11-17T04:22:05Z",
    raises: "do",
    starts:
      "1815 ops_manager u26,3387 do u116,3890 verify u68,4025 do f21,4110 do f10,4246 do f22,",
  },
  {
    push: "2026-11-17T10:18:10Z",
    raises: "security_lead",
    starts:
      "19 tech_lead u77,522 security_lead u58,1401 delivery_lead u21,1782 verify u23,1783 verify u22," +
      "1789 verify u21,1791 verify u85,1792 verify u83,1794 verify u82,1794 do u82,1796 do u80,1809 do u67," +
      "1815 do u271,2005 do u41,2074 do u239,2079 do u422,2237 do u30,2284 do u41,2295 security_lead u61," +
      "2305 verify u50,2305 do u50,2307 do u720,2309 do u1046,2310 do u374,2319 do u37,2332 do u83,2343 do u72," +
      "2558 ops_manager u30,2603 delivery_lead u34,2667 do u47,2713 do u70,2731 verify u58,2737 verify u46," +
      "2740 verify u42,2741 do u694,2743 do u51,2750 do u65,2753 do u349,2936 do u103,3073 ops_manager u26," +
      "3129 do u66,3162 verify u57,3162 do u33,3225 do u55,3372 do u74,3372 do u168,3405 do u278,3405 verify u41," +
      "3406 do u277,3574 ops_manager u65,3653 do u81,3687 do u72,3690 do u68,3736 tech_lead u21,3758 do u33," +
      "3827 do u59,3879 do u46,3887 do u38,3898 do u57,3899 do u73,3911 do u60,3912 do u60,3961 do u32,3962 do u26," +
      "3964 do u24,3971 do u21,3972 do u58,3987 do u44,3988 do u43,4001 ops_manager u26,4002 do u30,4018 do u39," +
      "4020 do u38,4037 do u31,4047 do u91,4057 explore u82,4063 verify u75,4065 do u73,4067 do u71,4078 do u60," +
      "4079 explore u60,4082 ux_manager u56,4089 do u49,4102 explore u37,4107 do f7,4109 do f6," +
      "4110 security_lead f8,4121 do u73,4123 do f9,4138 do f11,4140 do u82,4148 security_lead f5,4149 explore f5," +
      "4178 do f26,4186 do f18,4216 do f9,4217 do f8,4221 explore f9,4243 do f17,4244 do f16,4261 do u57," +
      "4274 do f10,4275 do u80,4289 do u67,4298 do f10,4316 explore u40,4327 do f9,4329 do f8,4347 do u20," +
      "4349 do f12,4358 do f7,4362 do f10,4378 do f10,4384 ops_manager f8,4384 do f8,4425 explore u24,4437 do u80," +
      "4499 verify f10,",
  },
  {
    push: "2026-11-18T09:33:05Z",
    raises: null,
    starts:
      "2953 tech_lead u65,3246 do u439,3288 security_lead u26,3394 do u110,3520 ops_manager u716,",
  },
  {
    push: "2026-11-18T13:43:34Z",
    raises: null,
    starts:
      "466 verify u22,694 do u20,750 ops_manager u28,762 do u29,810 security_lead u23,826 do u29,1283 do u28," +
      "1345 do u24,1950 ops_manager u72,2181 do u134,2183 do u132,2187 do u130,2191 security_lead u50," +
      "2271 verify u20,2470 do u50,2851 ops_manager u30,3107 delivery_lead u24,3697 do u21,",
  },
  {
    push: "2026-11-18T14:24:28Z",
    raises: null,
    starts:
      "16 do u50,397 ops_manager u30,653 delivery_lead u24,1244 do u21,2289 verify u25,2621 verify u34,2748 do u19," +
      "2781 do u24,2817 do u26,2956 do u27,3226 do u22,3434 do u29,3526 tech_lead f1258,3574 do u30,3575 do u29," +
      "4203 delivery_lead u21,4282 verify u30,4461 ops_manager u21,",
  },
  {
    push: "2026-11-18T22:03:14Z",
    raises: null,
    starts:
      "1998 do u20,1999 do u20,2013 do u26,2014 do u32,2059 do u32,2059 do u31,2104 do u27,2105 do u36,2133 do u25," +
      "2134 do u23,2208 ops_manager u21,2212 explore u19,2225 tech_lead u22,2226 explore u32,2604 delivery_lead u20," +
      "2837 tech_lead u22,3021 do u21,3291 verify u20,3353 do u20,3417 do u18,3429 verify u31,3430 do u31," +
      "3431 do u29,3454 do u21,3455 do u21,3468 do u20,3469 do u19,3484 do u30,3485 do u20,3499 do f1220," +
      "3514 do u139,3530 tech_lead u37,3540 explore u22,3543 explore u18,3545 ops_manager u21,3619 do u34," +
      "3645 verify u31,3666 do u41,3813 do u30,3878 do u31,3926 security_lead u27,3957 do u25,3958 do u28," +
      "4040 do u73,4178 tech_lead u34,4187 verify u26,4322 verify u34,4469 do u53,",
  },
  {
    push: "2026-11-20T22:01:11Z",
    raises: null,
    starts:
      "88 do u34,91 do u86,96 do u66,114 do u34,153 do u31,160 do u54,167 do u161,309 do u36,340 verify u28," +
      "340 do u65,410 do u332,412 do u423,433 verify u28,635 do u42,712 do u44,717 do u59,762 do u32,767 do u41," +
      "780 explore u23,878 verify u62,901 do u39,902 do u38,918 verify u89,918 do u89,919 do u89,938 verify u70," +
      "968 do u39,988 do u22,1067 explore u17,1167 do u35,1171 do u30,1216 do u17,1216 do u118,1241 do u69," +
      "1296 do u46,1313 do u48,1314 do u24,1329 do u31,1338 do u78,1361 do u47,1367 ops_manager u38," +
      "1434 tech_lead u29,1445 do u30,1450 do u52,1477 do u41,1608 delivery_lead u18,1621 do u33,1622 do u30," +
      "1673 do u28,1673 do u38,1703 do u29,1704 do u57,1733 do u144,1760 do u118,1829 ux_manager u22,1858 do u88," +
      "1868 do u87,1933 ops_manager u63,1943 do u52,1959 do u36,1976 explore u62,1989 verify u49," +
      "2081 security_lead u22,2094 do u24,2096 do u52,2145 do u64,2303 do u29,2325 tech_lead u25,2439 do u29," +
      "2440 do u29,2473 do u178,2500 do u42,2531 verify u26,2542 do u56,2565 ops_manager u54,2568 explore u51," +
      "2579 verify u39,2593 do u81,2635 explore u34,2714 explore u29,2756 do u41,2780 do u75,2780 do u37," +
      "2780 do u79,2831 do u36,2850 verify u47,2866 verify u53,2867 do u41,2893 do f1832,2893 verify u31," +
      "2905 do u30,2908 do u199,2914 do u36,3058 do u49,3094 do u48,3099 do u50,3158 do u295,3300 do u23," +
      "3357 do u24,3385 do u52,3394 do u50,3530 verify u39,3532 do u49,3555 do u35,3635 verify u36,3647 do u256," +
      "3664 verify u244,3805 verify u53,3818 do u102,3910 do u32,3911 do u20,3926 do u34,3938 do u30,3939 do u28," +
      "3956 do u27,3957 do u37,3970 do u32,4000 do u33,4002 do u35,4031 do u21,4063 do u325,4069 ux_manager u27," +
      "4082 do u101,4088 do u117,4130 do u44,4193 do u57,4196 do u28,4214 do u163,4218 do u103,4252 tech_lead u41," +
      "4362 explore u24,4366 do u29,4371 do u64,4371 do u127,4380 do u59,4381 do u112,4484 verify u30,4484 do u720," +
      "4487 do u113,4490 do u135,",
  },
  {
    push: "2026-11-21T13:49:00Z",
    raises: "quiet",
    starts:
      "3524 ops_manager u684,",
  },
  {
    push: "2026-11-21T22:30:37Z",
    raises: null,
    starts:
      "157 do u90,166 do u31,202 tech_lead u23,202 do u124,215 verify u39,215 do u111,276 explore u43,313 do u139," +
      "325 do u45,375 do u40,416 do u105,446 delivery_lead u26,520 do u47,555 security_lead u38,592 do u76," +
      "662 verify u51,693 do u20,737 do u276,737 do u167,737 do u173,739 do u310,746 do u330,1048 verify u38," +
      "1049 do u36,1063 do u40,1067 do u55,1126 do u336,1147 tech_lead u43,1177 do u226,1194 do u104,1376 do u79," +
      "1441 do u22,1445 do u98,1445 do u161,1527 verify u60,1527 verify u60,1529 do u59,1546 do u61,1609 verify u24," +
      "1611 do u267,1623 do u861,1653 do u311,1654 do u51,1874 do u38,1938 do u41,1948 tech_lead u40," +
      "1957 verify u68,1959 verify u66,1972 do u77,1978 do u71,1979 do u70,1988 do u89,2003 do u46,2053 do u69," +
      "2060 do u62,2098 do u32,2110 do u316,2334 do u51,2362 do u64,2440 verify u32,2460 do u341,2466 do u164," +
      "2546 ux_manager u19,2678 do u109,2782 do u27,2841 verify u28,2921 verify u20,2956 tech_lead u23,3005 do u24," +
      "3027 verify u29,3032 do u30,3057 do u53,3108 do u365,3113 do u61,3221 do u16,3273 do u178,3354 do u52," +
      "3450 delivery_lead u44,3482 do u899,3530 do u27,3635 do u24,3838 verify u26,3843 verify u31,3870 do u23," +
      "3956 do u35,4041 verify u33,4048 do u44,4223 verify u22,4407 verify u72,4410 do u69,4476 do u29,4493 do u27,",
  },
  {
    push: "2026-11-22T01:58:11Z",
    raises: null,
    starts:
      "561 verify u70,886 verify u34,1026 do u53,1110 security_lead u31,1125 do u23,1165 do u21,1244 do u31," +
      "1640 do u51,1720 tech_lead u21,1794 delivery_lead u30,1795 do u23,1851 do u25,1909 verify u24,1987 do u24," +
      "2072 do u25,2141 explore u17,2323 tech_lead u23,2372 ops_manager u20,2450 explore u17,2660 verify u18," +
      "2717 verify u32,2727 verify u21,2974 ops_manager u21,3030 do u41,3168 security_lead u27,3211 verify u28," +
      "3521 do u1110,3555 do u30,3568 do u38,3758 verify u29,3872 do u33,3950 explore u43,3969 verify u24," +
      "4416 do u31,",
  },
];
