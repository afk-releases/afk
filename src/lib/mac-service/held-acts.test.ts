import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestNote, withRequestNote } from "../request-note";
import { countStatements, inCountedCall } from "../store/connection";
import { actReport, heldOverHttp, isActId, unknownAct } from "./held-acts";
import { HTTP_HOLD_MS } from "./session-jobs";

const post = (prefer?: string) => new Request("http://afk/api/macs/jobs/lease-1/sim", { method: "POST", headers: prefer ? { prefer } : {} });
const never = () => new Promise<never>(() => {});

/** A Mac act held over HTTP, short of the machines door's 60 s (AFK-8135). */
describe("an act held over HTTP", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("answers the act's result, or its refusal, where it ends within the hold", async () => {
    const ok = await heldOverHttp(post(), "s-1", "boot on lease-1", async () => ({ booted: true }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ booted: true });
    const no = await heldOverHttp(post(), "s-1", "boot on lease-1", async () => {
      throw new Error("no simulator lease lease-1 of yours is up");
    });
    expect(no.status).toBe(409);
    expect(await no.json()).toEqual({ error: "no simulator lease lease-1 of yours is up" });
  });

  it("answers a caller that asked 202 with the act once the hold is up, and the act runs on", async () => {
    let finish!: (v: unknown) => void;
    const answer = heldOverHttp(post("respond-async"), "s-1", "boot on lease-1", () => new Promise((r) => (finish = r)));
    await vi.advanceTimersByTimeAsync(HTTP_HOLD_MS);
    const res = await answer;
    expect(res.status).toBe(202);
    expect(res.headers.get("preference-applied")).toBe("respond-async");
    const body = await res.json();
    expect(isActId(body.act)).toBe(true);
    expect(body).toMatchObject({ state: "running", what: "boot on lease-1" });
    expect(res.headers.get("location")).toBe(`/api/macs/jobs/${body.act}`);

    expect(await actReport("s-1", body.act, false)).toMatchObject({ state: "running" });
    expect(await actReport("s-2", body.act, false)).toBeNull();
    finish({ booted: true });
    expect(await actReport("s-1", body.act, true)).toEqual({ act: body.act, what: "boot on lease-1", state: "done", result: { booted: true } });
  });

  it("refuses any other caller in words naming the act, never a 2xx it would read as the result", async () => {
    const answer = heldOverHttp(post(), "s-1", "the install of b-1 on lease-1", never);
    await vi.advanceTimersByTimeAsync(HTTP_HOLD_MS);
    const res = await answer;
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("still running");
    expect(body.error).toContain(`/api/macs/jobs/${body.act}?wait=1`);
  });

  it("holds a wait on an act up to the hold, then says it still runs; and reads a failure as failed", async () => {
    let fail!: (e: Error) => void;
    const answer = heldOverHttp(post("respond-async"), "s-1", "launch on till-1", () => new Promise((_, no) => (fail = no)));
    await vi.advanceTimersByTimeAsync(HTTP_HOLD_MS);
    const { act } = await (await answer).json();
    const waiting = actReport("s-1", act, true);
    await vi.advanceTimersByTimeAsync(HTTP_HOLD_MS);
    expect(await waiting).toMatchObject({ state: "running" });
    fail(new Error("the till is locked"));
    expect(await actReport("s-1", act, true)).toMatchObject({ state: "failed", error: "the till is locked" });
  });

  it("forgets an act it never knew, or one that ended long since, and says how it went is unknown", async () => {
    expect(await actReport("s-1", "act-nope", true)).toBeNull();
    expect(unknownAct("act-nope")).toMatch(/whether it happened is unknown/);
    const answer = heldOverHttp(post("respond-async"), "s-1", "boot on lease-1", () => new Promise((r) => setTimeout(r, HTTP_HOLD_MS + 1_000)));
    await vi.advanceTimersByTimeAsync(HTTP_HOLD_MS);
    const { act } = await (await answer).json();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await actReport("s-1", act, false)).toMatchObject({ state: "done" });
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(await actReport("s-1", act, false)).toBeNull();
  });

  it("runs the act outside the request's note and count, since it can outlive the request (2.44)", async () => {
    vi.useRealTimers();
    const seen: unknown[] = [];
    await countStatements(() =>
      withRequestNote({ id: "door-0123456789", statements: 0, bytes: null }, () =>
        heldOverHttp(post(), "s-1", "boot on lease-1", async () => {
          seen.push(requestNote(), inCountedCall());
          return {};
        }),
      ),
    );
    expect(seen).toEqual([undefined, false]);
  });
});
