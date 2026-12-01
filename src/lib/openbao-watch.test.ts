import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ nudge: vi.fn() }));
vi.mock("./live", () => live);

import { isOpenBaoOutage, setOpenBaoFetchForTests, unreachable, type OpenBaoConfig } from "./openbao";
import { openBaoAlert, openBaoOut, readOpenBao, resetOpenBaoWatchForTests, whenOpenBaoOk } from "./openbao-watch";

const CONFIG: OpenBaoConfig = { addr: "http://127.0.0.1:8299", scope: "board", key: "/nowhere" };
const at = (s: number) => new Date(Date.parse("2026-10-19T01:00:00Z") + s * 1000);

/** OpenBao as `sys/seal-status` answers it: unsealed, sealed, or not there at all. */
let state: "ok" | "sealed" | "down" = "ok";
const fakeBao: typeof fetch = async () => {
  if (state === "down") throw new TypeError("fetch failed");
  return new Response(JSON.stringify({ initialized: true, sealed: state === "sealed" }));
};

describe("OpenBao, watched (AFK-768)", () => {
  beforeEach(() => {
    state = "ok";
    resetOpenBaoWatchForTests();
    setOpenBaoFetchForTests(fakeBao);
    live.nudge.mockClear();
  });

  afterEach(() => {
    setOpenBaoFetchForTests(null);
    resetOpenBaoWatchForTests();
  });

  it("lists nothing while OpenBao is unsealed", async () => {
    await readOpenBao(at(0), CONFIG);
    expect(openBaoOut()).toBe(false);
    expect(openBaoAlert(undefined, CONFIG)).toBeNull();
    expect(live.nudge).not.toHaveBeenCalled();
  });

  it("raises one alert once it has been sealed for over a minute, and withdraws it once unsealed", async () => {
    await readOpenBao(at(0), CONFIG);
    state = "sealed";
    await readOpenBao(at(10), CONFIG);
    expect(openBaoOut()).toBe(true);
    await readOpenBao(at(60), CONFIG);
    expect(openBaoAlert(undefined, CONFIG)).toBeNull();
    expect(live.nudge).not.toHaveBeenCalled();

    await readOpenBao(at(70), CONFIG);
    await readOpenBao(at(80), CONFIG);
    const item = openBaoAlert(undefined, CONFIG)!;
    expect(item).toMatchObject({ key: "alert:openbao", kind: "alert", title: "OpenBao is sealed", product: null, at: at(10).toISOString() });
    const body = item.alert!.body.join("\n");
    expect(body).toContain("cannot reach the key for its seal");
    expect(body).not.toContain("unsealer");
    expect(body).not.toContain("launchctl");
    expect(live.nudge).toHaveBeenCalledTimes(1);

    state = "ok";
    await readOpenBao(at(90), CONFIG);
    expect(openBaoAlert(undefined, CONFIG)).toBeNull();
    expect(openBaoOut()).toBe(false);
    expect(live.nudge).toHaveBeenCalledTimes(2);
  });

  it("words an unreachable OpenBao apart", async () => {
    state = "down";
    await readOpenBao(at(0), CONFIG);
    await readOpenBao(at(61), CONFIG);
    const item = openBaoAlert(undefined, CONFIG)!;
    expect(item.title).toBe("OpenBao is unreachable");
    const body = item.alert!.body.join("\n");
    expect(body).toContain("has been unreachable for over a minute");
    expect(body).not.toContain("cannot reach the key for its seal");
  });

  it("starts the outage afresh when sealed turns to unreachable, and nudges for the new wording", async () => {
    state = "sealed";
    await readOpenBao(at(0), CONFIG);
    await readOpenBao(at(61), CONFIG);
    expect(live.nudge).toHaveBeenCalledTimes(1);
    state = "down";
    await readOpenBao(at(71), CONFIG);
    expect(openBaoAlert(undefined, CONFIG)).toBeNull();
    expect(live.nudge).toHaveBeenCalledTimes(2);
  });

  it("runs each waiter once, at the next reading that finds OpenBao unsealed", async () => {
    const back = vi.fn();
    state = "sealed";
    await readOpenBao(at(0), CONFIG);
    whenOpenBaoOk(back);
    await readOpenBao(at(10), CONFIG);
    expect(back).not.toHaveBeenCalled();
    state = "ok";
    await readOpenBao(at(20), CONFIG);
    await readOpenBao(at(30), CONFIG);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("tells an outage apart from anything else OpenBao says", () => {
    expect(isOpenBaoOutage(unreachable(CONFIG, "sealed"))).toBe(true);
    expect(isOpenBaoOutage(unreachable(CONFIG, "sealed or unreachable, so afk's own secrets are not loaded").message)).toBe(true);
    expect(isOpenBaoOutage(new Error("POST auth/jwt-board/login: 400 role not found"))).toBe(false);
  });
});
