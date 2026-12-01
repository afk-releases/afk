import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DOOR_IDLE_MS, SERVER_KEEP_ALIVE_MS } from "./door-idle";

// Each figure read where it is set, so an edit on either side of the door fails here (AFK-5409).
const ROOT = path.join(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const seconds = (ms: number) => `${ms / 1000}s`;

describe("the door closes an idle connection before any server it reaches (AFK-5409)", () => {
  it("keeps every server's idle connection well past the door's", () => {
    expect(DOOR_IDLE_MS).toBeLessThan(SERVER_KEEP_ALIVE_MS);
    // A thread held for this long still finds the door closed the connection first.
    expect(SERVER_KEEP_ALIVE_MS - DOOR_IDLE_MS).toBeGreaterThanOrEqual(10_000);
  });

  it("sets the door's idle timeout in the block every route to the server carries", () => {
    const block = read("deploy/hub/chart/templates/_fence.tpl").split('{{- define "afk-hub.toServer" -}}')[1].split("{{- end -}}")[0];
    expect(block).toContain(`http: { connectionIdleTimeout: ${seconds(DOOR_IDLE_MS)} }`);
  });

  it("gives Next's server the keep-alive, and Next's standalone server still reads it", () => {
    const env = read("images/hub/Dockerfile").match(/^ENV .*$/gm)?.join(" ") ?? "";
    expect(env).toMatch(new RegExp(`\\bKEEP_ALIVE_TIMEOUT=${SERVER_KEEP_ALIVE_MS}\\b`));
    // The standalone server.js is written from this template at build.
    const require = createRequire(import.meta.url);
    const template = readFileSync(require.resolve("next/dist/build/utils.js"), "utf8");
    expect(template).toContain("parseInt(process.env.KEEP_ALIVE_TIMEOUT, 10)");
    expect(readFileSync(require.resolve("next/dist/server/lib/start-server.js"), "utf8")).toContain("server.keepAliveTimeout = keepAliveTimeout");
  });

  it("gives the design origin's and the terminal server's own servers the keep-alive", () => {
    for (const file of ["src/lib/design-origin.ts", "src/lib/pty-server.ts"]) {
      expect(read(file), file).toContain("http.keepAliveTimeout = SERVER_KEEP_ALIVE_MS;");
    }
  });
});
