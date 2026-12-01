import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { machineTokens, stillJoined } from "./identity";

const words = { whose: "this hub's", join: "join token", makeWith: "Add a thing…" };

describe("a dial-in machine's tokens (AFK-1095)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-identity-"));

  it("signs the formats the agents already hold, with a key made on first use, readable only by afk", () => {
    const file = path.join(dir, "fresh", "a.key");
    const things = machineTokens("afkthing", file, "afkjoin", words);
    const token = things.token("t1");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
    const sign = (what: string) => createHmac("sha256", key).update(what).digest("base64url");
    expect(token).toBe(`afkthing.t1.${sign("token:t1")}`);
    const join = things.mintJoin(1_000);
    expect(join.token).toBe(`afkjoin.${join.id}.${1_000 + 3_600_000}.${sign(`join:${join.id}:${1_000 + 3_600_000}`)}`);
  });

  it("reads back its own tokens and refuses another kind's, another key's and a tampered one", () => {
    const a = machineTokens("afka", path.join(dir, "a.key"), null, words);
    const b = machineTokens("afkb", path.join(dir, "b.key"), null, words);
    expect(a.idOf(a.token("m1"))).toBe("m1");
    expect(a.idOf(b.token("m1"))).toBeNull();
    expect(a.idOf(`afka.m1.${b.token("m1").split(".")[2]}`)).toBeNull();
    expect(a.idOf(a.token("m1").replace("m1", "m2"))).toBeNull();
  });

  it("reads a join token with or without a prefix, refusing an expired one or one signed elsewhere", () => {
    const plain = machineTokens("afka", path.join(dir, "a.key"), null, { ...words, join: "join code" });
    const code = plain.mintJoin(0);
    expect(code.token.split(".")).toHaveLength(3);
    expect(plain.readJoin(code.token, 1)).toEqual({ id: code.id });
    expect(plain.readJoin(code.token, 2 * 3_600_000)).toEqual({ refused: "that join code has expired: make a new one with Add a thing…" });

    const prefixed = machineTokens("afkb", path.join(dir, "b.key"), "afkjoin", words);
    const join = prefixed.mintJoin(0);
    expect(prefixed.readJoin(join.token, 1)).toEqual({ id: join.id });
    expect(prefixed.readJoin(join.token.replace(/^afkjoin\./, ""), 1)).toEqual({ refused: "that join token is not this hub's" });
    expect(prefixed.readJoin(`afkjoin.${code.token}`, 1)).toEqual({ refused: "that join token is not this hub's" });
  });

  it("refuses a forgotten machine's token from beside its key, for every holder of that key (AFK-2540)", () => {
    const file = path.join(dir, "forgets", "a.key");
    const here = machineTokens("afka", file, null, words);
    const token = here.token("gone");
    here.forget("gone");
    here.forget("gone");
    expect(here.idOf(token)).toBeNull();
    expect(here.idOf(here.token("kept"))).toBe("kept");
    // Another process, or a server booted over a restored store, reads the same file.
    const there = machineTokens("afka", file, null, words);
    expect(there.idOf(token)).toBeNull();
    there.forget("later");
    expect(here.idOf(here.token("later"))).toBeNull();
    const list = path.join(path.dirname(file), "afka.forgotten");
    expect(readFileSync(list, "utf8")).toBe("gone\nlater\n");
    expect(statSync(list).mode & 0o777).toBe(0o600);
    // Another kind keeps its own list.
    expect(machineTokens("afkb", file, null, words).idOf(machineTokens("afkb", file, null, words).token("gone"))).toBe("gone");
  });

  it("is still joined unless its row is forgotten, a lost row included", () => {
    expect(stillJoined({ forgottenAt: null })).toBe(true);
    expect(stillJoined(null)).toBe(true);
    expect(stillJoined(undefined)).toBe(true);
    expect(stillJoined({ forgottenAt: "2026-10-25T00:00:00.000Z" })).toBe(false);
  });
});
