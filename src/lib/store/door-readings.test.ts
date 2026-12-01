import { describe, expect, it } from "vitest";
import type { DoorCause, DoorReading } from "../domain/delivery-chains";
import { BUCKETS } from "../route-judge";
import { openPgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { makeRouteReadings } from "./route-readings";
import { scanGuard } from "./scan-guard";

// The front door's access log, kept as hourly counts alone (AFK-4641).

const row = (over: Partial<DoorReading> = {}): DoorReading => {
  const histogram = new Array<number>(BUCKETS).fill(0);
  histogram[50] = over.requests ?? 3;
  return { hour: "2026-11-03T07:00:00.000Z", method: "POST", route: "/api/release", status: 504, automated: false, requests: 3, histogram, ...over };
};

describe("door_readings (AFK-4641)", () => {
  it("adds a replica's tally into the hour's row, reads the hours from a moment on, and prunes with route readings", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const store = makeRouteReadings(db);
    await store.addDoorTallies([row(), row({ status: 200, requests: 40 }), row({ hour: "2026-11-02T07:00:00.000Z" })]);
    await store.addDoorTallies([row({ requests: 2 })]);
    const rows = await store.doorReadingsSince("2026-11-03T00:00:00.000Z");
    expect(rows.map(({ histogram, ...r }) => r)).toEqual([
      { hour: "2026-11-03T07:00:00.000Z", method: "POST", route: "/api/release", status: 200, automated: false, requests: 40 },
      { hour: "2026-11-03T07:00:00.000Z", method: "POST", route: "/api/release", status: 504, automated: false, requests: 5 },
    ]);
    expect(rows[1].histogram[50]).toBe(5);
    expect(rows[1].histogram).toHaveLength(BUCKETS);
    await store.pruneRouteReadings("2026-11-03T00:00:00.000Z");
    expect(await store.doorReadingsSince("2026-11-01T00:00:00.000Z")).toHaveLength(2);
  });

  it("holds no column for a path, a user agent, an address or a person", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const cols = (await db
      .prepare("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'door_readings' ORDER BY ordinal_position")
      .all()) as { column_name: string }[];
    expect(cols.map((c) => c.column_name)).toEqual(["hour", "method", "route", "status", "automated", "requests", "histogram"]);
  });
});

describe("door_causes (AFK-5335)", () => {
  const cause = (over: Partial<DoorCause> = {}): DoorCause => ({
    hour: "2026-11-03T07:00:00.000Z",
    method: "POST",
    route: "/api/terminal/ticket",
    status: 503,
    automated: false,
    cause: "UF upstream_reset_before_response_started{connection_timeout}",
    requests: 2,
    ...over,
  });

  it("adds a replica's causes into the hour's row, reads the hours from a moment on, and prunes with route readings", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const store = makeRouteReadings(db);
    await store.addDoorCauses([cause(), cause({ cause: "UH no_healthy_upstream", requests: 1 }), cause({ hour: "2026-11-02T07:00:00.000Z" })]);
    await store.addDoorCauses([cause({ requests: 3 })]);
    expect(await store.doorCausesSince("2026-11-03T00:00:00.000Z")).toEqual([
      cause({ requests: 5 }),
      cause({ cause: "UH no_healthy_upstream", requests: 1 }),
    ]);
    await store.pruneRouteReadings("2026-11-03T00:00:00.000Z");
    expect(await store.doorCausesSince("2026-11-01T00:00:00.000Z")).toHaveLength(2);
  });

  it("holds no column for a path, a user agent, an address or a person", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const cols = (await db
      .prepare("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'door_causes' ORDER BY ordinal_position")
      .all()) as { column_name: string }[];
    expect(cols.map((c) => c.column_name)).toEqual(["hour", "method", "route", "status", "automated", "cause", "requests"]);
  });
});
