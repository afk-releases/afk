import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * kiro-cli in the runner image (AFK-6739): the musl build at a pin, fetched
 * through images/fetch.sh with a sha256 for each architecture, its v3 engine
 * unpacked at build time under kiro/, and bin/kiro-cli giving every kiro-cli
 * process its defaults. The wrapper runs here against a stand-in kiro-cli
 * that prints what it was given.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const RUNNER = path.join(ROOT, "images/runner");
const dockerfile = readFileSync(path.join(RUNNER, "Dockerfile"), "utf8");
const arg = (name: string) => dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A tree shaped as /opt/afk, with the wrapper in bin/ and a stand-in kiro-cli in kiro/. */
function tree() {
  const root = mkdtempSync(path.join(tmpdir(), "kiro-"));
  dirs.push(root);
  mkdirSync(path.join(root, "bin"));
  mkdirSync(path.join(root, "kiro"));
  copyFileSync(path.join(RUNNER, "bin/kiro-cli"), path.join(root, "bin/kiro-cli"));
  chmodSync(path.join(root, "bin/kiro-cli"), 0o755);
  writeFileSync(path.join(root, "kiro/kiro-cli"), '#!/bin/sh\nenv\necho "ARGS=$*"\n', { mode: 0o755 });
  return root;
}

function run(root: string, env: Record<string, string> = {}, args: string[] = ["acp"]) {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(base)) if (/^(KIRO_|TOKIO_|RAYON_|AFK_SCRATCH$)/.test(k)) delete base[k];
  const out = execFileSync(path.join(root, "bin/kiro-cli"), args, { cwd: root, env: { ...base, ...env }, encoding: "utf8" });
  return Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

describe("kiro-cli in the hub's image (AFK-7009)", () => {
  const hub = readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8");
  const hubArg = (name: string) => hub.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];

  // To the next stage, whatever it is: the hub's build stage names the builder's platform (AFK-12417).
  const stage = (file: string, from: string) => {
    const start = file.indexOf(`FROM \${${from}} AS kiro\n`);
    return file.slice(start, file.indexOf("\nFROM ", start)).replace(/^FROM \S+/, "FROM");
  };

  it("is the runner image's release, at the same pin and sums", () => {
    for (const name of ["KIRO_VERSION", "KIRO_SHA256_ARM64", "KIRO_SHA256_AMD64"]) {
      expect(arg(name), name).toBeTruthy();
      expect(hubArg(name), name).toBe(arg(name));
    }
  });

  it("is the runner's kiro stage line for line, on the runner's base image, so a fenced build takes its layer", () => {
    expect(stage(hub, "KIRO_NODE_IMAGE").length).toBeGreaterThan(500);
    expect(stage(hub, "KIRO_NODE_IMAGE")).toBe(stage(dockerfile, "NODE_IMAGE"));
    expect(hubArg("KIRO_NODE_IMAGE")).toBe(arg("NODE_IMAGE"));
  });

  it("is started through the runner image's own wrapper, at the path afk's server starts it from", () => {
    expect(hub).toMatch(/^COPY --from=kiro \/kiro \/opt\/afk\/kiro$/m);
    expect(hub).toMatch(/^COPY images\/runner\/bin\/kiro-cli \/opt\/afk\/bin\/kiro-cli$/m);
    expect(readFileSync(path.join(ROOT, "src/lib/one-turn.ts"), "utf8")).toContain('const HUB_KIRO_CLI = "/opt/afk/bin/kiro-cli";');
  });
});

describe.skipIf(process.platform !== "linux")("bin/kiro-cli", () => {
  it("points kiro-cli at the engine unpacked beside it, and passes its arguments through", () => {
    const root = tree();
    const env = run(root, {}, ["acp", "--agent-engine", "v3"]);
    expect(env.KIRO_KAS_NODE_PATH).toBe(path.join(root, "kiro/node"));
    expect(env.KIRO_KAS_SERVER_PATH).toBe(path.join(root, "kiro/kas/node_modules/@kiro/agent/dist/server/acp-server.js"));
    expect(env.ARGS).toBe("acp --agent-engine v3");
  });

  it("gives each process the four defaults: its pools sized, its log in the session's scratch, afk as the client", () => {
    const root = tree();
    const scratch = path.join(root, "scratch");
    const env = run(root, { AFK_SCRATCH: scratch });
    expect(Number(env.TOKIO_WORKER_THREADS)).toBeGreaterThanOrEqual(2);
    expect(env.RAYON_NUM_THREADS).toBe(env.TOKIO_WORKER_THREADS);
    expect(env.KIRO_CHAT_LOG_FILE).toMatch(new RegExp(`^${scratch}/kiro-cli/chat-\\d+\\.log$`));
    expect(env.KIRO_CLI_CLIENT_APPLICATION).toBe("afk");
    expect(execFileSync("ls", [path.join(scratch, "kiro-cli")], { cwd: scratch }).toString()).toBe("");
  });

  it("keeps a value the environment already sets", () => {
    const root = tree();
    const env = run(root, { TOKIO_WORKER_THREADS: "1", RAYON_NUM_THREADS: "3", KIRO_CHAT_LOG_FILE: "/dev/null", KIRO_CLI_CLIENT_APPLICATION: "x", KIRO_KAS_NODE_PATH: "/n" });
    expect([env.TOKIO_WORKER_THREADS, env.RAYON_NUM_THREADS, env.KIRO_CHAT_LOG_FILE, env.KIRO_CLI_CLIENT_APPLICATION, env.KIRO_KAS_NODE_PATH]).toEqual(["1", "3", "/dev/null", "x", "/n"]);
  });
});

describe("the runner image's kiro-cli", () => {
  it("is the musl build at a pinned version, fetched through fetch.sh with a sha256 for each architecture", () => {
    expect(arg("KIRO_VERSION")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(arg("KIRO_SHA256_ARM64")).toMatch(/^[0-9a-f]{64}$/);
    expect(arg("KIRO_SHA256_AMD64")).toMatch(/^[0-9a-f]{64}$/);
    expect(dockerfile).toContain('sh /tmp/fetch.sh "https://prod.download.cli.kiro.dev/stable/$KIRO_VERSION/kirocli-$a-linux-musl.tar.gz" /tmp/kiro.tgz "$sum"');
    expect(dockerfile).not.toMatch(/curl[^\n]*kiro\.dev/);
  });

  it("carries its engine unpacked under kiro/, and is left unrelocated as a static binary", () => {
    expect(dockerfile).toContain("COPY --from=kiro /kiro /opt/afk/kiro");
    expect(dockerfile).toMatch(/images\/runner\/bin\/kiro-cli [^\n]*\/own\/bin\//);
    // And afk's scripted ACP agent, which runs in its place where Kiro is the stand-in (AFK-6741).
    expect(dockerfile).toMatch(/images\/runner\/bin\/kiro-scripted [^\n]*\/own\/bin\//);
    expect(readFileSync(path.join(RUNNER, "relocate.sh"), "utf8")).toContain('"$ROOT"/kiro/kiro-cli');
  });
});
