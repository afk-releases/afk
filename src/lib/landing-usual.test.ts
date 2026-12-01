import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * AFK-4952: the usual times' keep through a failed refresh, as rule 2.14 of
 * the Verification standard asks of a keep whose read fails.
 */

const checksIn = vi.hoisted(() => vi.fn());
vi.mock("./line-speed", () => ({ checksIn }));

import { forgetUsualTimes, USUAL_KEEP_MS, usualTimes } from "./landing-usual";

const week = (ms: number, kinds: { selected: number | null; whole: number | null } = { selected: null, whole: ms }) => [
  {
    checks: [
      {
        productId: "p",
        repo: "app",
        name: "suite",
        medianMs: ms,
        kinds: { selected: kinds.selected === null ? null : { runs: 1, passed: 1, medianMs: kinds.selected }, whole: kinds.whole === null ? null : { runs: 1, passed: 1, medianMs: kinds.whole } },
      },
    ],
  },
];

beforeEach(() => {
  forgetUsualTimes();
  checksIn.mockReset();
});

describe("usualTimes", () => {
  it("keeps each check's median as its runs ran beside its selected and its whole runs' (AFK-11880)", async () => {
    checksIn.mockResolvedValueOnce(week(5000, { selected: 2000, whole: 8000 }));
    expect((await usualTimes("p", "app", 0)).get("suite")).toEqual({ ms: 5000, selected: 2000, whole: 8000 });
  });

  it("reads once a minute, and a look past the minute answers the kept reading while the refresh runs", async () => {
    checksIn.mockResolvedValueOnce(week(1000));
    expect((await usualTimes("p", "app", 0)).get("suite")?.ms).toBe(1000);
    expect((await usualTimes("p", "app", USUAL_KEEP_MS - 1)).get("suite")?.ms).toBe(1000);
    expect(checksIn).toHaveBeenCalledTimes(1);
    let answer!: (v: unknown) => void;
    checksIn.mockReturnValueOnce(new Promise((r) => (answer = r)));
    expect((await usualTimes("p", "app", USUAL_KEEP_MS + 1)).get("suite")?.ms).toBe(1000);
    expect(checksIn).toHaveBeenCalledTimes(2);
    answer(week(2000));
    await vi.waitFor(async () => expect((await usualTimes("p", "app", USUAL_KEEP_MS + 2)).get("suite")?.ms).toBe(2000));
  });

  it("answers a good reading three minutes old at once while a held refresh runs", async () => {
    checksIn.mockResolvedValueOnce(week(1000));
    await usualTimes("p", "app", 0);
    let answer!: (v: unknown) => void;
    checksIn.mockReturnValueOnce(new Promise((r) => (answer = r)));
    expect((await usualTimes("p", "app", 3 * USUAL_KEEP_MS)).get("suite")?.ms).toBe(1000);
    expect(checksIn).toHaveBeenCalledTimes(2);
    answer(week(2000));
    await vi.waitFor(async () => expect((await usualTimes("p", "app", 3 * USUAL_KEEP_MS + 1)).get("suite")?.ms).toBe(2000));
  });

  it("answers the last good reading when a refresh after it fails, until that reading is two minutes old", async () => {
    checksIn.mockResolvedValueOnce(week(1000));
    await usualTimes("p", "app", 0);
    checksIn.mockRejectedValueOnce(new Error("replica gone"));
    expect((await usualTimes("p", "app", USUAL_KEEP_MS + 1)).get("suite")?.ms).toBe(1000);
    await new Promise((r) => setTimeout(r, 0));
    // The failure stands a minute: no read starts again, and the good reading answers.
    expect((await usualTimes("p", "app", USUAL_KEEP_MS + 1000)).get("suite")?.ms).toBe(1000);
    expect(checksIn).toHaveBeenCalledTimes(2);
    // Two minutes on, with the failure's minute up too, the next look waits on a read of its own.
    checksIn.mockRejectedValueOnce(new Error("still gone"));
    await expect(usualTimes("p", "app", 2 * USUAL_KEEP_MS + 2)).rejects.toThrow("still gone");
  });

  it("keeps a failure a minute where nothing good is kept, so two looks within it start one read", async () => {
    checksIn.mockRejectedValue(new Error("replica gone"));
    await expect(usualTimes("p", "app", 0)).rejects.toThrow("replica gone");
    await expect(usualTimes("p", "app", 1000)).rejects.toThrow("replica gone");
    await expect(usualTimes("p", "app", USUAL_KEEP_MS - 1)).rejects.toThrow("replica gone");
    expect(checksIn).toHaveBeenCalledTimes(1);
    checksIn.mockResolvedValueOnce(week(3000));
    expect((await usualTimes("p", "app", USUAL_KEEP_MS + 1)).get("suite")?.ms).toBe(3000);
    expect(checksIn).toHaveBeenCalledTimes(2);
  });
});
