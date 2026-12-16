import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { kubeGuardEnv, kubeGuardFile, NO_DEFAULT_CONTEXT } from "./kube-guard";

const scratch = () => mkdtempSync(path.join(tmpdir(), "kube-guard-"));

describe("kubeGuardEnv (AFK-1084)", () => {
  it("lists the guard before the shell's kubeconfig, or ~/.kube/config where it names none", async () => {
    const dir = scratch();
    const guard = path.join(dir, "no-default-context.yaml");
    expect(await kubeGuardEnv({ HOME: "/Users/u" }, {}, dir)).toEqual({ KUBECONFIG: `${guard}:/Users/u/.kube/config` });
    expect(await kubeGuardEnv({ HOME: "/Users/u", KUBECONFIG: "/a:/b" }, {}, dir)).toEqual({ KUBECONFIG: `${guard}:/a:/b` });
  });

  it("leaves a job's KUBECONFIG credential as given", async () => {
    expect(await kubeGuardEnv({ HOME: "/Users/u" }, { KUBECONFIG: "/k" }, scratch())).toEqual({});
  });

  it("writes the guard read-only, and puts it back where it was changed", async () => {
    const dir = scratch();
    const file = await kubeGuardFile(dir);
    expect(statSync(file).mode & 0o777).toBe(0o444);
    expect(readFileSync(file, "utf8")).toContain(`current-context: ${NO_DEFAULT_CONTEXT}`);
    execFileSync("chmod", ["644", file], { cwd: tmpdir() });
    writeFileSync(file, "current-context: afk-devsquad\n");
    await kubeGuardFile(dir);
    expect(readFileSync(file, "utf8")).toContain(`current-context: ${NO_DEFAULT_CONTEXT}`);
    expect(statSync(file).mode & 0o777).toBe(0o444);
  });
});
