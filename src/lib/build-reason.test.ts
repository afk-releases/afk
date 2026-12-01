import { describe, expect, it } from "vitest";
import { buildFailure, buildReason } from "./build-reason";

// A failed image build's line starts with its reason (AFK-12688), read from
// output whose head the cell cut mid-line.

const ERROR = '#14 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 139';
const SOLVE = 'error: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 139';

describe("a failed build's reason (AFK-12688)", () => {
  it("is the emulator's message, then BuildKit's ERROR: line, then buildctl's error: line", () => {
    expect(buildReason(["ed 12 static pages", "#14 451.3 qemu: uncaught target signal 11 (Segmentation fault) - core dumped", ERROR, SOLVE].join("\n"))).toBe(
      "qemu: uncaught target signal 11 (Segmentation fault) - core dumped",
    );
    expect(buildReason(["#14 12.0 > next build", ERROR, SOLVE].join("\n"))).toBe('ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 139');
    expect(buildReason(`buildctl build: ${SOLVE}`)).toBeNull();
    expect(buildReason(["some output", SOLVE].join("\n"))).toBe(SOLVE);
    expect(buildReason("no reason here")).toBeNull();
  });

  it("leads the error, with what failed and the output after, and a one-line error is its own reason", () => {
    expect(buildFailure("the image check-web failed to build in the cell", ["ed pages", ERROR].join("\n"))).toBe(
      `ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 139 — the image check-web failed to build in the cell\ned pages\n${ERROR}`,
    );
    expect(buildFailure("the image check-web failed to build in the cell", "the cell refused it")).toBe("the cell refused it — the image check-web failed to build in the cell");
    expect(buildFailure("the image check-web failed to build in the cell", "a\nb")).toBe("the image check-web failed to build in the cell\na\nb");
  });
});
