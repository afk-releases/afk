import { describe, expect, it } from "vitest";
import { miseForArch } from "./mise-arch";

describe("a session's mise tools are kept apart by architecture (AFK-5535)", () => {
  const env = { MISE_DATA_DIR: "/opt/mise", PATH: "/opt/mise/shims:/usr/bin:/bin:/opt/afk/bin", HOME: "/afk-disk/home" };

  it("moves the data dir and its shims into a folder of the pod's architecture", () => {
    expect(miseForArch(env, "x64")).toEqual({ ...env, MISE_DATA_DIR: "/opt/mise/x64", PATH: "/opt/mise/x64/shims:/usr/bin:/bin:/opt/afk/bin" });
    expect(miseForArch(env, "arm64").MISE_DATA_DIR).toBe("/opt/mise/arm64");
  });

  it("gives a disk moved to another architecture a folder its old installs aren't in", () => {
    expect(miseForArch(env, "arm64").MISE_DATA_DIR).not.toBe(miseForArch(env, "x64").MISE_DATA_DIR);
  });

  it("leaves an env with no mise data dir as it is, and a PATH entry that only starts with the shims", () => {
    const none = { PATH: "/usr/bin" };
    expect(miseForArch(none, "x64")).toBe(none);
    expect(miseForArch({ MISE_DATA_DIR: "/opt/mise/", PATH: "/opt/mise/shims2:/opt/mise/shims" }, "x64").PATH).toBe("/opt/mise/shims2:/opt/mise/x64/shims");
  });
});
