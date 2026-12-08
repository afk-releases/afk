import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "../environments/full-copies";
import * as moves from "../environments/copy-moves";
import * as products from "../store/bound/products";
import * as verifications from "../store/bound/verifications";
import { besideOnlyWithKind, deliverOnlyWithFull, fullCopyCall, kindSizeOnlyWithKind } from "./land";

// pinned_copy's full path (AFK-3161): a ready copy's answer names the board's
// sign-in, written for its holder on each call; one still being made has none.
const product = { id: "p", slug: "afk" } as never;
const holder = "session:s1" as const;
const report = (state: fc.FullCopyReport["state"]): fc.FullCopyReport => ({ group: "afk-tw-afk-1-copy", state, step: state, sha: "1".repeat(40), output: "", next: "" });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function stub(state: fc.FullCopyReport["state"]) {
  vi.spyOn(fc, "groupFor").mockResolvedValue("afk-tw-afk-1-copy");
  vi.spyOn(fc, "fullCopies").mockResolvedValue([]);
  const commitFor = vi.spyOn(fc, "commitFor").mockResolvedValue({ sha: "1".repeat(40) });
  vi.spyOn(fc, "startFullCopy").mockResolvedValue(report(state));
  vi.spyOn(fc, "readFullCopy").mockResolvedValue(report(state));
  const owed = vi.spyOn(fc, "handOwedKubeconfigs").mockImplementation(async (_g, _h, r) => r);
  return Object.assign(vi.spyOn(fc, "handBoardSignIn").mockResolvedValue("board sign-in: admin@afk.localhost, with the password in /afk-secrets/files/afk-tw-afk-1-copy-board.password"), { commitFor, owed });
}

describe("pinned_copy's answer for a full copy (AFK-3161)", () => {
  it("names the board's sign-in once the copy is ready, written again on each call", async () => {
    const signIn = stub("ready");
    for (let i = 0; i < 2; i++) {
      const answer = (await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false })) as Record<string, unknown>;
      expect(answer.signIn).toBe("board sign-in: admin@afk.localhost, with the password in /afk-secrets/files/afk-tw-afk-1-copy-board.password");
    }
    expect(signIn.mock.calls).toEqual([0, 1].map(() => ["afk-tw-afk-1-copy", holder]));
  });

  it("names none, and writes none, while the copy is still being made", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const signIn = stub("installing");
    const answer = fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false });
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(await answer).not.toHaveProperty("signIn");
    expect(signIn).not.toHaveBeenCalled();
  });

  it("asks the copy to put again any kubeconfig its holder was refused, and answers the copy as it then reads (AFK-11364)", async () => {
    const { owed } = stub("ready");
    expect(((await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false })) as Record<string, unknown>).kubeconfig).toBeUndefined();
    owed.mockResolvedValue({ ...report("ready"), kubeconfig: ["kubeconfig for copy: /afk-secrets/files/afk-tw-afk-1-copy-copy.kubeconfig"] });
    const answer = (await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, kind: {} })) as Record<string, unknown>;
    expect(answer.kubeconfig).toEqual(["kubeconfig for copy: /afk-secrets/files/afk-tw-afk-1-copy-copy.kubeconfig"]);
  });

  it("hands commitFor the copy the holder has, and says when a call at main kept it (AFK-9986)", async () => {
    const signIn = stub("ready");
    const held = { group: "afk-tw-afk-1-copy", holder } as unknown as fc.FullCopy;
    vi.spyOn(fc, "fullCopies").mockResolvedValue([{ group: "afk-tw-afk-1-copy", holder: "session:other" } as unknown as fc.FullCopy, held]);
    signIn.commitFor.mockResolvedValue({ sha: "1".repeat(40), main: "2".repeat(40) });
    const answer = (await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false })) as Record<string, unknown>;
    expect(signIn.commitFor).toHaveBeenCalledWith(product, "main", "AFK-1", held);
    expect(answer.kept).toBe(`main is at ${"2".repeat(12)} now; your copy at ${"1".repeat(12)} is on main, so it is kept. Name ${"2".repeat(12)} to have it made again there.`);
    signIn.commitFor.mockResolvedValue({ sha: "1".repeat(40) });
    expect(await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false })).not.toHaveProperty("kept");
  });
});

describe("pinned_copy's second copy and an installation's move (AFK-10068)", () => {
  it("names a Do's second copy apart from its first", async () => {
    stub("ready");
    vi.mocked(fc.groupFor).mockRestore();
    vi.spyOn(fc.fullCopyDeps, "sandboxOf").mockResolvedValue({ config: { prefix: "afk-tw-", slots: {} } } as never);
    vi.spyOn(fc, "startFullCopy").mockImplementation(async (_p, o) => ({ ...report("ready"), group: `afk-tw-afk-1-${fc.copyNameFor(o.verify, o.second)}` }));
    const second = (await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, second: true })) as Record<string, unknown>;
    expect(second.group).toBe("afk-tw-afk-1-copy2");
    const first = (await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false })) as Record<string, unknown>;
    expect(first.group).toBe("afk-tw-afk-1-copy");
  });

  it("refuses a second copy, and a move, to a Verify", async () => {
    stub("ready");
    vi.spyOn(verifications, "runningVerifications").mockResolvedValue([{ sessionId: "v1", todoId: "t1" }] as never);
    vi.spyOn(products, "getTodo").mockResolvedValue({ ref: "AFK-1" } as never);
    await expect(fullCopyCall(product, { holder, sessionId: "v1", isDo: false, ref: null, commit: "main", end: false, second: true })).rejects.toThrow(/only a Do holds a second full copy/);
    await expect(fullCopyCall(product, { holder, sessionId: "v1", isDo: false, ref: null, end: false, move: "keys" })).rejects.toThrow(/only a Do/);
  });

  it("runs a move step and waits while it runs, reading it rather than starting it again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const run = { copy: "afk-tw-afk-1-copy", run: "export" as const, state: "running" as const, output: "", next: "" };
    vi.spyOn(moves, "startMove").mockResolvedValueOnce(run).mockResolvedValueOnce({ ...run, state: "succeeded" });
    const answer = fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", end: false, move: "export", again: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answer).toMatchObject({ state: "succeeded" });
  });
});

describe("pinned_copy's delivery into a full copy (AFK-13415)", () => {
  it("resolves the commit as a copy's own is resolved, and runs the delivery on the copy `second` names", async () => {
    const { commitFor } = stub("ready");
    commitFor.mockResolvedValue({ sha: "d".repeat(40) });
    const asked: unknown[] = [];
    vi.spyOn(moves, "startMove").mockImplementation(async (_p, o) => (asked.push(o), { copy: "afk-tw-afk-1-copy2", run: "deliver", commit: o.commit, state: "succeeded", output: "", next: "" }));
    const answer = await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", end: false, second: true, deliver: "s/AFK-1/branch" });
    expect(answer).toMatchObject({ run: "deliver", commit: "d".repeat(40) });
    expect(asked).toEqual([{ holder, ref: "AFK-1", second: true, run: "deliver", spoil: undefined, times: undefined, commit: "d".repeat(40), again: undefined }]);
  });

  it("refuses a delivery to a Verify, into a kind copy, and beside a move's step", async () => {
    stub("ready");
    vi.spyOn(verifications, "runningVerifications").mockResolvedValue([{ sessionId: "v1", todoId: "t1" }] as never);
    vi.spyOn(products, "getTodo").mockResolvedValue({ ref: "AFK-1" } as never);
    await expect(fullCopyCall(product, { holder, sessionId: "v1", isDo: false, ref: null, end: false, deliver: "main" })).rejects.toThrow(/only a Do holds a second full copy, or has afk run an installation's move or a delivery/);
    await expect(fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", end: false, deliver: "main", kind: {} })).rejects.toThrow(/takes no delivery/);
  });

  it("asks for a move's step or a delivery, never both", () => {
    expect(() => moves.runAsked({ move: "rejoin", deliver: "main" })).toThrow(/a move's step or a delivery, not both/);
    expect([moves.runAsked({ deliver: "main" }), moves.runAsked({ move: "keys" }), moves.runAsked({})]).toEqual(["deliver", "keys", undefined]);
  });

  it("takes deliver with full alone, refusing it beside a pinned copy", () => {
    expect(() => deliverOnlyWithFull({ deliver: "main" })).toThrow(/deliver delivers into a full copy: add full: true/);
    expect(() => deliverOnlyWithFull({ full: true, deliver: "main" })).not.toThrow();
  });
});

describe("pinned_copy's answer for a kind copy (AFK-6948)", () => {
  it("asks for the holder's size at the kind copy's group, and names no board sign-in once it is ready", async () => {
    const signIn = stub("ready");
    const group = vi.spyOn(fc, "groupFor").mockResolvedValue("afk-tw-afk-1-kind");
    const start = vi.spyOn(fc, "startFullCopy").mockResolvedValue(report("ready"));
    const answer = (await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, kind: { memoryGiB: 22, cpus: 8 } })) as Record<string, unknown>;
    expect(group).toHaveBeenCalledWith(product, "AFK-1", false, undefined, true);
    expect(start.mock.calls[0][1]).toMatchObject({ kind: { memoryGiB: 22, cpus: 8 }, verify: false });
    expect(answer).not.toHaveProperty("signIn");
    expect(signIn).not.toHaveBeenCalled();
  });

  it("sizes one 16 GiB and 6 CPUs where the holder names none, and refuses a size the node can't hold before asking", async () => {
    stub("ready");
    const start = vi.spyOn(fc, "startFullCopy").mockResolvedValue(report("ready"));
    await fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, kind: {} });
    expect(start.mock.calls[0][1]).toMatchObject({ kind: { memoryGiB: 16, cpus: 6 } });
    await expect(fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, kind: { memoryGiB: 64 } })).rejects.toThrow(/4 to 24 GiB/);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("refuses a kind copy asked for as a second copy or through a move, and starts nothing", async () => {
    stub("ready");
    const start = vi.spyOn(fc, "startFullCopy").mockResolvedValue(report("ready"));
    const group = vi.spyOn(fc, "groupFor").mockResolvedValue("afk-tw-afk-1-kind");
    await expect(fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, second: true, kind: {} })).rejects.toThrow(/has no second, runs no move/);
    await expect(fullCopyCall(product, { holder, sessionId: "s1", isDo: true, ref: "AFK-1", commit: "main", end: false, move: "export", kind: {} } as never)).rejects.toThrow(/has no second, runs no move/);
    expect(start).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled();
  });

  it("takes memory_gib and cpus with kind alone, refusing them beside a full or a pinned copy", () => {
    expect(() => kindSizeOnlyWithKind({ memory_gib: 22 })).toThrow(/size a kind copy alone/);
    expect(() => kindSizeOnlyWithKind({ cpus: 8 })).toThrow(/size a kind copy alone/);
    expect(() => kindSizeOnlyWithKind({ kind: false, memory_gib: 22, cpus: 8 })).toThrow(/size a kind copy alone/);
    expect(() => kindSizeOnlyWithKind({ kind: true, memory_gib: 22, cpus: 8 })).not.toThrow();
    expect(() => kindSizeOnlyWithKind({})).not.toThrow();
  });

  it("takes beside with kind alone (AFK-11586)", () => {
    expect(() => besideOnlyWithKind({ beside: "main" })).toThrow(/a kind copy's second commit alone/);
    expect(() => besideOnlyWithKind({ kind: true, beside: "main" })).not.toThrow();
  });
});
