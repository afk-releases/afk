import { describe, expect, it } from "vitest";
import type { DoorReading, RouteReading } from "./domain/delivery-chains";
import { BUCKETS, bucketOf, judge } from "./route-judge";

// Q5 reads the front door's 5xx beside the server's (AFK-4641).

const HOUR = "2026-11-03T07:00:00.000Z";

function server(route: string, requests: number, errors: number, method = "POST"): RouteReading {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(120)] = requests;
  return { version: "v", method, route, hour: HOUR, warm: false, requests, errors, timed: requests, histogram, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0 };
}

function door(route: string, status: number, requests: number, automated = false, method = "POST"): DoorReading {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[bucketOf(status === 504 ? 15_000 : 120)] = requests;
  return { hour: HOUR, method, route, status, automated, requests, histogram };
}

const q5 = (day: RouteReading[], doorRows?: DoorReading[]) =>
  judge({ version: "v", day, life: day, before: null, door: doorRows }).filter((c) => c.quality === "Q5");

describe("a route's Q5 with the front door's figures (AFK-4641)", () => {
  it("counts a 5xx the door gave that the server never answered as one", () => {
    // The 504 of 3 Nov: the door gave up at 15 s, and the server answered 202 later.
    const [c] = q5([server("/api/release", 40, 0)], [door("/api/release", 202, 39), door("/api/release", 504, 1)]);
    expect(c).toMatchObject({ method: "POST", route: "/api/release", kind: "target", reading: { requests: 40, errors: 1, door: { errors: 1, server: 0 } } });
  });

  it("never counts a 5xx twice: the door's log holds the server's own 5xx too", () => {
    const [c] = q5([server("/api/release", 100, 2)], [door("/api/release", 200, 97), door("/api/release", 500, 2), door("/api/release", 504, 1)]);
    expect(c.reading).toMatchObject({ requests: 100, errors: 3, door: { errors: 3, server: 2 } });
    const [d] = q5([server("/api/release", 100, 5)], [door("/api/release", 200, 97), door("/api/release", 500, 3)]);
    expect(d.reading).toMatchObject({ requests: 100, errors: 5, door: { errors: 3, server: 5 } });
  });

  it("judges a route the door alone saw, and leaves software's requests out", () => {
    expect(q5([], [door("/api/inbox", 503, 4, false, "GET")])).toEqual([
      expect.objectContaining({ method: "GET", route: "/api/inbox", reading: expect.objectContaining({ requests: 4, errors: 4, p95: null }) }),
    ]);
    expect(q5([server("/api/release", 40, 0)], [door("/api/release", 504, 5, true)])).toEqual([]);
  });

  it("reads as before where the door's log never reached afk", () => {
    const [c] = q5([server("/api/release", 100, 2)]);
    expect(c.reading).toEqual({ p95: expect.any(Number), beforeP95: null, beforeVersion: null, requests: 100, errors: 2, target: 0.001 });
    expect(q5([server("/api/release", 100, 0)], [door("/api/release", 200, 100)])).toEqual([]);
  });
});
