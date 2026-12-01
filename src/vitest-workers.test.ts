import { describe, expect, it } from "vitest";
import { namedWorkers, runWorkers, workersFor } from "../vitest.config.mts";

const GiB = 2 ** 30;

describe("vitest's workers where a run names none (AFK-8989)", () => {
  it("takes what memory.max leaves past the session, at a ninth of the suite's 8.50 GiB a worker", () => {
    // A Do's 4.5 GiB pod: 3.5 GiB past the session holds three workers, and two CPUs hold two.
    expect(workersFor(String(4.5 * GiB), "max", 16)).toBe(3);
    expect(workersFor(String(4.5 * GiB), "200000 100000", 16)).toBe(2);
    expect(workersFor(String(57 * GiB), "200000 100000", 16)).toBe(2);
    expect(workersFor(String(57 * GiB), "max", 16)).toBe(15);
  });

  it("starts at least one, so a run past the pod's room waits for it rather than failing", () => {
    expect(workersFor(String(GiB), "max", 16)).toBe(1);
    expect(workersFor(String(1.5 * GiB), "50000 100000", 1)).toBe(1);
  });

  it("reads the machine's own memory where memory.max reads max or can't be read", () => {
    expect(workersFor("max", null, 8, 16 * GiB)).toBe(7);
    expect(workersFor(null, null, 8, 4 * GiB)).toBe(3);
  });
});

describe("the command's own --maxWorkers (AFK-11239)", () => {
  const quick = () => workersFor(String(6.25 * GiB), "125000 100000", 1);

  it("is the run's count in pod quick's 1250m cpu.max, where workersFor reads one", () => {
    expect(workersFor(String(6.25 * GiB), "125000 100000", 1)).toBe(1);
    expect(runWorkers(["node", "vitest.mjs", "run", "--maxWorkers=2", "--project", "charts"], quick)).toBe("2");
    expect(runWorkers(["node", "vitest.mjs", "run", "--maxWorkers", "2"], quick)).toBe("2");
    expect(runWorkers(["node", "vitest.mjs", "run", "--max-workers=2"], quick)).toBe("2");
  });

  it("leaves workersFor's count where the command names none, and hands a percentage on as written", () => {
    expect(runWorkers(["node", "vitest.mjs", "run", "--project", "charts"], quick)).toBe(1);
    expect(namedWorkers(["run", "--maxWorkers=50%"])).toBe("50%");
    // -w is vitest's --watch, and nothing after a bare -- is vitest's.
    expect(namedWorkers(["run", "-w", "2"])).toBeNull();
    expect(namedWorkers(["run", "--", "--maxWorkers=4"])).toBeNull();
    expect(namedWorkers(["run", "--maxworkers=4"])).toBeNull();
  });
});
