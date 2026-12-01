import { describe, expect, it } from "vitest";
import { factsOf, probeDockerfile } from "./probe";

/** What a toolchain's probe stage reads from the image, and what it refuses (AFK-1202). */

const files = (f: Record<string, string>) => (name: string) => f[name] ?? "";
const debian = { uid: "1000", gid: "1000", path: "/usr/local/bin:/usr/bin:/bin", ca: "1", shell: "/usr/bin/bash" };

describe("an image's facts", () => {
  it("read its user, PATH, CA bundle, musl loader and shell", () => {
    expect(factsOf(files({ ...debian, musl: "1" }), null)).toEqual({ uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin", caCertificates: true, musl: true, shell: "/usr/bin/bash" });
  });

  it("take zsh where it has no bash", () => {
    expect(factsOf(files({ ...debian, shell: "/bin/zsh" }), null).shell).toBe("/bin/zsh");
  });

  it("refuse an image with neither bash nor zsh, saying how to give it one", () => {
    expect(() => factsOf(files({ ...debian, shell: "" }), null)).toThrow(/neither bash nor zsh.*apk add --no-cache bash/);
  });

  it("refuse an image whose user can't be read, naming it", () => {
    expect(() => factsOf(files({ ...debian, uid: "" }), "dev")).toThrow(`the image's user "dev" could not be read`);
  });
});

describe("the probe stage", () => {
  it("looks for bash, then zsh, on the image's own PATH", () => {
    const df = probeDockerfile("zot/products/x/toolchain@sha256:abc", "dev");
    expect(df).toContain("FROM zot/products/x/toolchain@sha256:abc AS image");
    expect(df).toContain(`id -u "dev"`);
    expect(df).toContain("{ command -v bash || command -v zsh; } > /tmp/afk-probe/shell");
  });
});
