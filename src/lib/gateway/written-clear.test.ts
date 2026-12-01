import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * AFK-9290: `clearWritten`, the one way an ended slot leaves, writes its path
 * empty before its record goes, judged by the record its caller read.
 */
const { writes, writable } = vi.hoisted(() => ({ writes: vi.fn(async (..._args: unknown[]) => {}), writable: { on: true } }));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => writable.on, writeForClient: writes }));

import { log } from "../log";
import { clearWritten, recordWritten, writtenCredentials, type Written } from "./written";

const n = () => Math.random().toString(36).slice(2, 8);

/** Records for one client, each at a path of its own unless `path` names one. */
async function slots(count: number, path?: string): Promise<{ client: string; judged: [string, Written][] }> {
  const client = `c-${n()}`;
  const judged: [string, Written][] = [];
  for (let i = 0; i < count; i++) {
    const key = `k-${n()}`;
    const w: Written = { client, remoteKey: path ?? `board/clients/${client}/slots/${key}`, property: "value", session: `s-${n()}` };
    await recordWritten(key, w);
    judged.push([key, w]);
  }
  return { client, judged };
}

const empty = (w: Written, key: string) => [w.client, [{ path: w.remoteKey, key, data: { value: "" } }]];

afterEach(() => {
  writes.mockReset();
  writes.mockImplementation(async () => {});
  writable.on = true;
  vi.restoreAllMocks();
});

describe("clearWritten (AFK-9290)", () => {
  it("writes each slot empty, then forgets its record, and says so in one line", async () => {
    const said = vi.spyOn(log, "info");
    const { judged } = await slots(2);
    expect(await clearWritten(judged, "test slots")).toEqual(judged.map(([k]) => k));
    expect(writes.mock.calls).toEqual(judged.map(([k, w]) => empty(w, k)));
    const left = await writtenCredentials();
    for (const [k] of judged) expect(left[k]).toBeUndefined();
    expect(said).toHaveBeenCalledWith("gateway", `wrote empty and forgot test slots: ${judged.map(([k]) => k).join(", ")}`);
  });

  it("keeps the refused slot and those after it, forgets those before, and throws naming its key", async () => {
    const warned = vi.spyOn(log, "warn");
    const { judged } = await slots(3);
    writes.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {
      throw new Error("the hub's OpenBao refused POST gateway/data: 503");
    });
    await expect(clearWritten(judged, "test slots")).rejects.toThrow(`${judged[1][0]} wasn't written empty`);
    const left = await writtenCredentials();
    expect(left[judged[0][0]]).toBeUndefined();
    expect(left[judged[1][0]]).toEqual(judged[1][1]);
    expect(left[judged[2][0]]).toEqual(judged[2][1]);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(warned.mock.calls.some(([, line]) => String(line).startsWith(`${judged[1][0]} wasn't written empty`))).toBe(true);
  });

  it("forgets alone where the hub has nowhere to write", async () => {
    const said = vi.spyOn(log, "info");
    writable.on = false;
    const { judged } = await slots(1);
    expect(await clearWritten(judged, "test slots")).toEqual([judged[0][0]]);
    expect(writes).not.toHaveBeenCalled();
    expect((await writtenCredentials())[judged[0][0]]).toBeUndefined();
    expect(said).toHaveBeenCalledWith("gateway", `forgot test slots: ${judged[0][0]}`);
  });

  it("neither writes nor forgets a slot renewed under its key before its write", async () => {
    const { judged } = await slots(1);
    const [[key, w]] = judged;
    const renewed = { ...w, leasedAt: 2 };
    await recordWritten(key, renewed);
    expect(await clearWritten(judged, "test slots")).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
    expect((await writtenCredentials())[key]).toEqual(renewed);
  });

  it("keeps a slot renewed under its key between its write and its forget", async () => {
    const { judged } = await slots(1);
    const [[key, w]] = judged;
    const renewed = { ...w, leasedAt: 3 };
    writes.mockImplementationOnce(async () => {
      await recordWritten(key, renewed);
    });
    expect(await clearWritten(judged, "test slots")).toEqual([]);
    expect((await writtenCredentials())[key]).toEqual(renewed);
  });

  it("forgets without writing a slot whose path a record it keeps still names", async () => {
    const client = `c-${n()}`;
    const path = `board/clients/${client}/products/p/proofs/s1`;
    const old: Written = { client, remoteKey: path, property: "value", session: "s1", proof: "stg", leasedAt: 1 };
    const current: Written = { ...old, leasedAt: 2 };
    const oldKey = `old-${n()}`;
    await recordWritten(oldKey, old);
    const currentKey = `cur-${n()}`;
    await recordWritten(currentKey, current);
    expect(await clearWritten([[oldKey, old]], "test slots")).toEqual([oldKey]);
    expect(writes).not.toHaveBeenCalled();
    expect((await writtenCredentials())[currentKey]).toEqual(current);
  });
});
