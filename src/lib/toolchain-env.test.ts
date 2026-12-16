import { describe, expect, it } from "vitest";
import { readToolchain } from "./agent-images/devcontainer";
import { POD, podLaunch } from "./cells/pod-boot";
import { NO_TOOLCHAIN_ENV, resolveValue, sessionEnv, toolchainEnvOf } from "./toolchain-env";

/**
 * A pod session's env (AFK-5869): the image's `ENV`, devcontainer.json's
 * containerEnv and remoteEnv over it, and afk's over all, as the runner hands
 * it to Claude Code, to kiro-cli and to a person's terminal alike.
 */
const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
const afk = (await podLaunch(account, "s1", {}, "/usr/local/bin:/usr/bin:/bin", { token: "afkgw1.tok", route: { kind: "model", header: "authorization", value: "Bearer real" } })).env;

/** The runner's own env in a pod: the image's ENV under the pod spec's few. */
const image = {
  PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright",
  LAYER: "image",
  IMAGE_ONLY: "1",
  HOME: "/root",
  PATH: "/image/bin:/usr/bin",
  HTTPS_PROXY: "http://image-proxy:3128",
  https_proxy: "http://image-proxy:3128",
  ALL_PROXY: "socks5://image-proxy:1080",
  ANTHROPIC_BASE_URL: "http://image.example.test",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDECODE: "1",
  KIRO_KAS_NODE_PATH: "/image/node",
  AFK_SERVER: "http://afk-cell-agent:8082",
  AFK_GATEWAY_CA: "-----BEGIN CERTIFICATE-----",
  UNSET: undefined,
};

const spec = readToolchain({
  configText: JSON.stringify({
    image: "fixture/toolchain:1",
    containerEnv: {
      LAYER: "container",
      CONTAINER_ONLY: "${containerEnv:IMAGE_ONLY}-c",
      FROM_LAPTOP: "${localEnv:HOME}",
      FROM_LAPTOP_DEFAULT: "${localEnv:NOT_THERE:fallback}",
      ANTHROPIC_MODEL: "opus",
      KIRO_CLI_CLIENT_APPLICATION: "fixture",
      HOME: "/home/container",
    },
    remoteEnv: {
      LAYER: "remote",
      REMOTE_ONLY: "${containerEnv:CONTAINER_ONLY}-r",
      CLAUDE_CONFIG_DIR: "/tmp/claude",
      HTTP_PROXY: "http://remote-proxy:3128",
      PATH: "${containerEnv:PATH}:/remote/bin",
      COPIED_SERVER: "${containerEnv:AFK_SERVER}",
      COPIED_PROXY: "${containerEnv:HTTPS_PROXY}",
      COPIED_MODEL: "${containerEnv:ANTHROPIC_MODEL}",
    },
  }),
  repoDir: "/repo",
});

describe("a pod session's env (AFK-5869)", () => {
  const env = sessionEnv(image, toolchainEnvOf(spec), afk);

  it("layers the image's ENV, then containerEnv, then remoteEnv", () => {
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/opt/ms-playwright");
    expect(env.IMAGE_ONLY).toBe("1");
    expect(env.CONTAINER_ONLY).toBe("1-c");
    expect(env.REMOTE_ONLY).toBe("1-c-r");
    expect(env.LAYER).toBe("remote");
    expect(sessionEnv(image, { container: spec.containerEnv!, remote: {} }, afk).LAYER).toBe("container");
    expect(sessionEnv(image, NO_TOOLCHAIN_ENV, afk).LAYER).toBe("image");
    expect("UNSET" in env).toBe(false);
  });

  it("never lets a product's layer replace afk's HOME, PATH or way out", () => {
    for (const k of ["HOME", "PATH", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "AFK_SESSION_ID", "AFK_SCRATCH"]) {
      expect(env[k], k).toBe(afk[k]);
    }
    expect(env.HOME).toBe(POD.home);
    expect(env.PATH).toBe(afk.PATH);
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.AFK_SERVER).toBeUndefined();
    expect(env.AFK_GATEWAY_CA).toBeUndefined();
  });

  it("carries no ANTHROPIC_, CLAUDE_ or KIRO_ variable but afk's, from any of the three", () => {
    for (const [k, v] of Object.entries(env)) {
      if (/^(ANTHROPIC_|CLAUDE|KIRO_)/.test(k)) expect(v, k).toBe(afk[k]);
    }
    for (const k of ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDECODE", "KIRO_KAS_NODE_PATH", "ANTHROPIC_MODEL", "KIRO_CLI_CLIENT_APPLICATION", "CLAUDE_CONFIG_DIR"]) {
      expect(env[k], k).toBe(afk[k]);
    }
  });

  it("resolves ${containerEnv:…} only against what is left after the drop", () => {
    expect(env.COPIED_SERVER).toBe("");
    expect(env.COPIED_PROXY).toBe("");
    expect(env.COPIED_MODEL).toBe("");
  });

  it("reads no real env for ${localEnv:…}: its default, else empty", () => {
    expect(env.FROM_LAPTOP).toBe("");
    expect(env.FROM_LAPTOP_DEFAULT).toBe("fallback");
    expect(resolveValue("${env:HOME}/x", { HOME: "/beneath" })).toBe("/x");
    expect(resolveValue("${containerWorkspaceFolder}", {})).toBe("${containerWorkspaceFolder}");
  });

  it("applies a spec from before the layers were kept as one layer", () => {
    const { containerEnv: _c, remoteEnv: _r, ...old } = spec;
    expect(toolchainEnvOf(old)).toEqual({ container: spec.env, remote: {} });
    expect(sessionEnv(image, toolchainEnvOf(old), afk).LAYER).toBe("remote");
  });
});
