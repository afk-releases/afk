import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { readConfig, sessionSandbox, type SandboxArgs } from "../../../cell-agent/agent.mts";
import { POD, podLaunch } from "./pod-boot";

/**
 * A cell session's `$AFK_SCRATCH` (AFK-8121) as its boot names it and its pod
 * mounts it: on the Sandbox's own disk claim, which a revive into a new pod
 * keeps, and never on the pod's `/tmp`, an emptyDir a new pod starts empty.
 */
const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
};
const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const args: SandboxArgs = {
  clientId: "c1",
  session,
  name: `s-${session}`.slice(0, 42),
  job: "do",
  product: "afk",
  runnerImage: "afk/runner:689cdc740d75",
  toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
  resources: { requests: { cpu: "250m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "4608Mi" } },
  memoryBytes: 4608 * 1024 ** 2,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
  mise: true,
};

const within = (dir: string, p: string) => p === dir || p.startsWith(`${dir}/`);

describe("a cell session's scratch directory (AFK-8121)", () => {
  it("is on the session's own disk claim, which outlasts its pod, and not on the pod's /tmp", async () => {
    const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const scratch = (await podLaunch(account, session, {}, "/usr/bin", { token: "afkgw1.tok", route: { kind: "model", header: "authorization", value: "Bearer real" } })).env.AFK_SCRATCH;
    expect(scratch).toBe(POD.scratch);

    const sandbox = sessionSandbox(readConfig(env), { id: "c1", slug: "personal", name: "Personal" }, args, null, "10.0.0.53");
    const pod = sandbox.spec.podTemplate.spec;
    const mounts: { name: string; mountPath: string; subPath?: string }[] = pod.containers.find((c: { name: string }) => c.name === "session").volumeMounts;
    // The deepest mount holding it is the one it is written to.
    const holder = mounts.filter((m) => !m.subPath && within(m.mountPath, scratch)).sort((a, b) => b.mountPath.length - a.mountPath.length)[0];
    expect(holder).toEqual({ name: "disk", mountPath: "/afk-disk" });
    // "disk" is the Sandbox's claim, kept across its pods, never a volume of the pod's own.
    expect(sandbox.spec.volumeClaimTemplates.map((c: { metadata: { name: string } }) => c.metadata.name)).toContain("disk");
    expect(pod.volumes.map((v: { name: string }) => v.name)).not.toContain("disk");
    expect(within("/tmp", scratch)).toBe(false);
  });
});

describe("a cell session's /tmp (AFK-8992)", () => {
  const sandbox = () => sessionSandbox(readConfig(env), { id: "c1", slug: "personal", name: "Personal" }, args, null, "10.0.0.53");

  it("is on its own disk, so filling it fails a write there rather than evicting the pod", () => {
    const pod = sandbox().spec.podTemplate.spec;
    const mounts: { name: string; mountPath: string; subPath?: string }[] = pod.containers.find((c: { name: string }) => c.name === "session").volumeMounts;
    expect(mounts.filter((m) => m.mountPath === "/tmp")).toEqual([{ name: "disk", mountPath: "/tmp", subPath: "tmp" }]);
    // No emptyDir of the pod's own holds it, so nothing caps it but the disk.
    expect(pod.volumes.some((v: { name: string }) => v.name === "tmp")).toBe(false);
  });

  it("starts empty in every new pod, emptied by an init container as the session's user, never by the session's PID 1", () => {
    const pod = sandbox().spec.podTemplate.spec;
    const first = pod.initContainers[0];
    expect(first).toMatchObject({
      name: "afk-tmp",
      command: ["sh", "-c", "rm -rf /mnt/disk/tmp && mkdir -m 1777 /mnt/disk/tmp"],
      securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true },
      volumeMounts: [{ name: "disk", mountPath: "/mnt/disk" }],
    });
    const session = pod.containers.find((c: { name: string }) => c.name === "session");
    expect(session.command.join(" ")).not.toContain("/tmp");
  });

  it("tells its runner its disk is a claim of its own, which it reports, and never where the disk is an emptyDir on its node (AFK-9717)", () => {
    const envOf = (sessions: Record<string, unknown>) => {
      const pod = sessionSandbox(readConfig({ ...env, CELL_SESSIONS: JSON.stringify(sessions) }), { id: "c1", slug: "personal", name: "Personal" }, args, null, "10.0.0.53").spec.podTemplate.spec;
      return pod.containers.find((c: { name: string }) => c.name === "session").env as { name: string; value: string }[];
    };
    const sessions = { memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" };
    expect(envOf(sessions)).toContainEqual({ name: "AFK_DISK_CLAIM", value: "1" });
    expect(envOf({ ...sessions, local: true }).some((e) => e.name === "AFK_DISK_CLAIM")).toBe(false);
  });

  it("empties what an earlier pod left there, and leaves the rest of the disk as it was", () => {
    const disk = mkdtempSync(`${tmpdir()}/afk-8992-`);
    try {
      mkdirSync(`${disk}/tmp/deep`, { recursive: true });
      writeFileSync(`${disk}/tmp/deep/left.db`, "x");
      writeFileSync(`${disk}/tmp/.hidden`, "x");
      mkdirSync(`${disk}/scratch`);
      writeFileSync(`${disk}/scratch/kept`, "x");
      const script = sandbox().spec.podTemplate.spec.initContainers[0].command[2].replaceAll("/mnt/disk", disk);
      execFileSync("sh", ["-c", script], { cwd: disk });
      expect(readdirSync(`${disk}/tmp`)).toEqual([]);
      // Sticky and open to all, as a /tmp is; the setgid bit an fsGroup disk gives its directories may sit beside it.
      expect((statSync(`${disk}/tmp`).mode & 0o1777).toString(8)).toBe("1777");
      expect(readdirSync(`${disk}/scratch`)).toEqual(["kept"]);
    } finally {
      rmSync(disk, { recursive: true, force: true });
    }
  });
});
