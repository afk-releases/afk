import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The hub's server runs under tini, so the orphans the kernel hands to the
// container's pid 1 are reaped rather than left zombies (AFK-6670).
const ROOT = path.join(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** The `hub` stage of the hub's Dockerfile, from its FROM to the end. */
const hubStage = () => read("images/hub/Dockerfile").split(/^(?=FROM )/m).find((s) => /^FROM .* AS hub$/m.test(s)) ?? "";

/** The server's `afk` container in a chart's server template: its own lines, up to the pod's volumes. */
function serverContainer(file: string): string {
  const lines = read(file).split("\n");
  const start = lines.indexOf("        - name: afk");
  expect(start).toBeGreaterThan(-1);
  const end = lines.findIndex((l, i) => i > start && /^ {0,9}\S/.test(l));
  return lines.slice(start + 1, end).join("\n");
}

describe("the hub's server runs under an init that reaps what it inherits (AFK-6670)", () => {
  it("installs tini and makes it the image's entrypoint, ahead of the server's command", () => {
    const hub = hubStage();
    expect(hub).toMatch(/apt-get install -y --no-install-recommends [^\n]*\btini\b/);
    const entrypoints = hub.match(/^ENTRYPOINT .*$/gm);
    expect(entrypoints).toEqual(['ENTRYPOINT ["/usr/bin/tini", "--"]']);
    expect(hub).toMatch(/^CMD \["node", "--import", "\.\/console-json\.mjs", "server\.js"\]$/m);
  });

  it.each(["deploy/hub/chart/templates/server.yaml", "deploy/integration/chart/templates/server.yaml"])(
    "leaves the entrypoint to the server's container in %s, which names no command of its own",
    (file) => {
      const container = serverContainer(file);
      expect(container).toMatch(/^ {10}image: /m);
      // A `command:` there would replace the ENTRYPOINT, and node would be pid 1 again.
      expect(container).not.toMatch(/^ {10}command:/m);
    },
  );
});
