import { afterEach, describe, expect, it, vi } from "vitest";
import { outboundEnv, readReleaseImages, scanDeps } from "./image-scan";

// The shell's environment, which the scan's process starts from, holds none of the server's proxy.
vi.mock("./exec", async (actual) => ({ ...(await actual<typeof import("./exec")>()), commandEnv: async () => ({ PATH: process.env.PATH ?? "" }) }));

const kept = { ...scanDeps };
afterEach(() => {
  Object.assign(scanDeps, kept);
  vi.unstubAllEnvs();
});

/** A process in the scan's place that answers with the spec it was handed and the environment it was started with. */
const ECHO = `let b = ""; process.stdin.on("data", (c) => { b += c; if (b.includes("\\n")) { process.stdout.write(JSON.stringify({ read: { spec: JSON.parse(b), env: process.env } }) + "\\n", () => process.exit(0)); } });`;

describe("the release-image scan's process, as the server starts it (AFK-13249)", () => {
  it("is handed no mirror to read bases from, and the server's proxy and CA to reach their registries by", async () => {
    scanDeps.command = () => ({ command: process.execPath, args: ["-e", ECHO] });
    vi.stubEnv("HTTPS_PROXY", "http://proxy.fixture.test:3128");
    vi.stubEnv("NO_PROXY", "localhost,.svc");
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("NODE_EXTRA_CA_CERTS", "/etc/afk-ca/ca.crt");
    const source = { name: "hub's hub", namespace: "afk", kube: ["--context", "hub"], env: {} };
    const got = (await readReleaseImages({ images: [{ name: "hub", repository: "release/hub", digest: `sha256:${"a".repeat(64)}` }], source, out: "/tmp/x", log: () => {} })) as unknown as { spec: object; env: Record<string, string> };
    expect(got.spec).toEqual({ images: [{ name: "hub", repository: "release/hub", digest: `sha256:${"a".repeat(64)}` }], source, out: "/tmp/x" });
    expect(got.env).toMatchObject({ HTTPS_PROXY: "http://proxy.fixture.test:3128", NO_PROXY: "localhost,.svc", NODE_USE_ENV_PROXY: "1", NODE_EXTRA_CA_CERTS: "/etc/afk-ca/ca.crt" });
  });

  it("passes on only the proxy and CA of the server's environment", () => {
    expect(outboundEnv({ HTTPS_PROXY: "http://p:1", AFK_HUB_TOKEN: "x", PATH: "/bin", https_proxy: "" })).toEqual({ HTTPS_PROXY: "http://p:1" });
  });
});
