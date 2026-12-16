import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  credentialEnv,
  readCredentialValues,
  readEnvVar,
  readPastedCredential,
  replaceCredential,
  writeNewCredential,
} from "./credential-files";
import type { Credential } from "./domain/credentials";

const scratch = () => mkdtempSync(path.join(tmpdir(), "afk-credentials-"));

const credential = (filePath: string, envVar = "KUBECONFIG"): Credential => ({
  id: "c",
  productId: "p",
  clientId: null,
  envVar,
  jobs: ["do"],
  todos: [],
  filePath,
  writtenAt: "2026-10-01T00:00:00.000Z",
  createdAt: "2026-10-01T00:00:00.000Z",
  retiredAt: null,
});

describe("credential files", () => {
  it("writes a new file under the product, readable by the user alone, never over another", () => {
    const dir = scratch();
    const first = writeNewCredential("shop", "KUBECONFIG", "apiVersion: v1\n", dir);
    const second = writeNewCredential("shop", "KUBECONFIG", "other\n", dir);
    expect(path.relative(dir, first)).toBe(path.join("shop", "kubeconfig"));
    expect(path.relative(dir, second)).toBe(path.join("shop", "kubeconfig-2"));
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(first)).mode & 0o777).toBe(0o700);
    expect(readFileSync(first, "utf8")).toBe("apiVersion: v1\n");
  });

  it("replaces a file in place, byte for byte, still at mode 600", () => {
    const file = writeNewCredential("shop", "KUBECONFIG", "old", scratch());
    replaceCredential(file, "  new\n\n");
    expect(readFileSync(file, "utf8")).toBe("  new\n\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("hands a spawn each variable as its file's path", async () => {
    const dir = scratch();
    const kube = path.join(dir, "kubeconfig");
    const key = path.join(dir, "asc.p8");
    writeFileSync(kube, "x");
    writeFileSync(key, "y");
    expect(
      await credentialEnv("Shop", "ops_manager", [credential(kube), credential(key, "ASC_KEY_PATH")]),
    ).toEqual({ KUBECONFIG: kube, ASC_KEY_PATH: key });
    expect(await credentialEnv("Shop", "do", [])).toEqual({});
  });

  it("fails a spawn whose file is missing or empty, naming the variable, the job and the file", async () => {
    const dir = scratch();
    const gone = path.join(dir, "kubeconfig");
    await expect(credentialEnv("Shop", "do", [credential(gone)])).rejects.toThrow(
      `Shop's KUBECONFIG credential for Do could not be read from ${gone} (ENOENT)`,
    );
    writeFileSync(gone, "");
    await expect(credentialEnv("Shop", "ops_manager", [credential(gone)])).rejects.toThrow(
      `Shop's KUBECONFIG credential for Ops manager could not be read from ${gone} (empty)`,
    );
    rmSync(dir, { recursive: true });
  });

  it("refuses a variable afk or the shell sets", () => {
    expect(readEnvVar(" KUBECONFIG ")).toEqual({ envVar: "KUBECONFIG" });
    for (const name of ["PATH", "HOME", "CLAUDE_CODE_OAUTH_TOKEN", "AFK_URL", "ANTHROPIC_API_KEY"]) {
      expect(readEnvVar(name)).toHaveProperty("error");
    }
    for (const name of ["", "1ABC", "KUBE CONFIG", "A-B"]) expect(readEnvVar(name)).toHaveProperty("error");
  });

  it("takes pasted content as it is, refusing blank and oversized", () => {
    expect(readPastedCredential("a: b\n")).toEqual({ content: "a: b\n" });
    expect(readPastedCredential("  \n")).toHaveProperty("error");
    expect(readPastedCredential(42)).toHaveProperty("error");
    expect(readPastedCredential("x".repeat(256 * 1024 + 1))).toHaveProperty("error");
  });

  it("reads a credential's contents for afk itself, trimmed, and refuses a missing or blank file", async () => {
    const dir = scratch();
    const key = writeNewCredential("platform", "UPTIMEROBOT_API_KEY", "ur123-abc\n", dir);
    const blank = writeNewCredential("platform", "HEALTHCHECKS_API_KEY", " \n", dir);
    expect(await readCredentialValues([credential(key, "UPTIMEROBOT_API_KEY")])).toEqual({ UPTIMEROBOT_API_KEY: "ur123-abc" });
    expect(await readCredentialValues([])).toEqual({});
    await expect(readCredentialValues([credential(blank, "HEALTHCHECKS_API_KEY")])).rejects.toThrow(
      "HEALTHCHECKS_API_KEY credential at",
    );
    await expect(readCredentialValues([credential(path.join(dir, "gone"), "GRAFANA_API_TOKEN")])).rejects.toThrow(
      "GRAFANA_API_TOKEN credential could not be read",
    );
  });
});

describe("a file-held credential (AFK-1933, AFK-2282)", () => {
  it("is copied into the session's own directory, and only what its job was handed", async () => {
    const { openStore } = await import("./store/index");
    const { TEST_DB } = await import("./store/test-store");
    const { BY_HUMAN } = await import("./domain/todos");
    const { sessionCredentialFiles } = await import("./credential-files");
    const { sessionSecretsDir } = await import("./session-secrets");
    const dir = scratch();
    writeFileSync(path.join(dir, "kube-do"), "apiVersion: v1\n# do\n");
    writeFileSync(path.join(dir, "kube-ops"), "apiVersion: v1\n# ops\n");
    const store = openStore(TEST_DB);
    const product = await store.createProduct(`Shop ${Math.random().toString(36).slice(2, 8)}`);
    await store.createCredential({ productId: product.id }, "KUBECONFIG", ["do"], path.join(dir, "kube-do"));
    await store.createCredential({ productId: product.id }, "KUBECONFIG", ["ops_manager"], path.join(dir, "kube-ops"));
    const todo = await store.createTodo(product.id, "a todo", BY_HUMAN);
    const session = await store.createSession("todo", todo.id, "s", "do");
    const handed = (await store.credentialsForSession(session.id))!;
    try {
      // A copy in its own directory, readable by the user alone: the do one, never ops_manager's.
      const env = await sessionCredentialFiles({ sessionId: session.id, productId: product.id, clientId: "", productName: "Shop", job: handed.job, credentials: handed.credentials });
      expect(env.KUBECONFIG).toBe(path.join(sessionSecretsDir(session.id), "credentials", "kubeconfig"));
      expect(readFileSync(env.KUBECONFIG, "utf8")).toBe("apiVersion: v1\n# do\n");
      expect(statSync(env.KUBECONFIG).mode & 0o777).toBe(0o600);
      expect(Object.values(env)).not.toContain(path.join(dir, "kube-ops"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(sessionSecretsDir(session.id), { recursive: true, force: true });
    }
  });
});
