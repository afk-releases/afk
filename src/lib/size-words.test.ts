import { describe, expect, it } from "vitest";
import { asksWords, cpuWords, jobSessions } from "./size-words";
import type { CellSized } from "./domain/sessions";

const GiB = 1024 ** 3;
const asked = (over: Partial<CellSized>): CellSized => ({
  memoryBytes: 2.1 * GiB, cpuMillis: 1000, memoryLimitBytes: 12 * GiB, lives: 24, learned: true, warm: false, moved: false, job: "do", product: "afk", ...over,
});

describe("what a session's details say it asks for (AFK-2625)", () => {
  it("says where its size came from", () => {
    expect(asksWords(asked({}))).toBe("2.1 GiB and 1 CPU, learned from 24 recent Dos of afk");
    expect(asksWords(asked({ learned: false, lives: 3, memoryBytes: 4.5 * GiB }))).toBe("4.5 GiB, the default: afk has too few recent Dos");
    expect(asksWords(asked({ learned: false, product: null, memoryBytes: 1.5 * GiB, job: "explore" }))).toBe("1.5 GiB, the default");
    expect(asksWords(asked({ warm: true, memoryBytes: 1.5 * GiB, job: "explore" }))).toBe("1.5 GiB, the warm pod size");
    expect(asksWords(asked({ moved: true, memoryBytes: 5.6 * GiB }))).toBe("5.6 GiB, raised after a move");
  });

  it("names each job's sessions, and CPUs without trailing zeros", () => {
    expect(jobSessions("verify")).toBe("Verifies");
    expect(jobSessions("ops_manager")).toBe("Ops manager sessions");
    expect(cpuWords(250)).toBe("0.25 CPU");
    expect(cpuWords(800)).toBe("0.8 CPU");
  });
});
