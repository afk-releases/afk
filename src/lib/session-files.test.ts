import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { podBoot } from "./cells/pod-boot";
import { writePodFile } from "./pod-files";
import { POD_FILES_DIR, type RunnerBoot, type RunnerFileReply } from "./runner-protocol";
import { putSessionFile, sessionFilesDir, setSessionFileDeps, withdrawSessionFile } from "./session-files";
import { endSessionSecrets, sessionSecretsDir } from "./session-secrets";

/**
 * A file a tool mints for a session while it runs (AFK-3581): kept on the
 * hub at mode 600, handed to a pod's runner on its inbox, answered with the
 * path alone, refused for a session this server isn't serving, and gone
 * when the session is.
 */

let n = 0;
const ids: string[] = [];
const roots: string[] = [];
function sessionId(): string {
  const id = `00000000-0000-4000-8000-${String(Date.now() % 1e9).padStart(9, "0")}${String(++n).padStart(3, "0")}`;
  ids.push(id);
  return id;
}

/** A pod's runner as the inbox reaches it: what it was handed, written into a dir standing in for its pod's. */
function pod(answer?: (name: string, content: string | null) => Promise<RunnerFileReply>) {
  const root = mkdtempSync(path.join(tmpdir(), "afk-pod-"));
  roots.push(root);
  const handed: { name: string; content: string | null }[] = [];
  const putFile = async (name: string, content: string | null): Promise<RunnerFileReply> => {
    handed.push({ name, content });
    if (answer) return answer(name, content);
    const wrote = writePodFile(path.join(root, "files"), { name, content });
    return wrote.path ? { path: path.join(POD_FILES_DIR, name) } : wrote;
  };
  return { link: { pull: true, putFile }, handed, at: (name: string) => path.join(root, "files", name), root };
}

afterEach(async () => {
  setSessionFileDeps(null);
  for (const id of ids.splice(0)) await endSessionSecrets(id);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("a session's file, on afk's own machine", () => {
  it("is written under its secrets dir at mode 600, and the answer is the path alone", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: (s) => (s === id ? { pull: false, putFile: async () => ({ error: "never asked" }) } : undefined) });
    const put = await putSessionFile(id, "kubeconfig", "token: abc123secretvalue\n");
    expect(put).toEqual({ path: path.join(sessionFilesDir(id), "kubeconfig") });
    expect(JSON.stringify(put)).not.toContain("abc123secretvalue");
    expect(readFileSync(path.join(sessionFilesDir(id), "kubeconfig"), "utf8")).toBe("token: abc123secretvalue\n");
    expect(statSync(path.join(sessionFilesDir(id), "kubeconfig")).mode & 0o777).toBe(0o600);
    expect(statSync(sessionFilesDir(id)).mode & 0o777).toBe(0o700);
  });

  it("is replaced by a second put, and removed by a withdraw", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => ({ pull: false, putFile: async () => ({}) }) });
    await putSessionFile(id, "k", "one");
    await putSessionFile(id, "k", "two");
    expect(readFileSync(path.join(sessionFilesDir(id), "k"), "utf8")).toBe("two");
    expect(await withdrawSessionFile(id, "k")).toBe(true);
    expect(existsSync(path.join(sessionFilesDir(id), "k"))).toBe(false);
  });
});

describe("a session's file, in a cell's pod", () => {
  it("is handed to its pod's runner, which writes it at mode 600, and the answer is the pod's path alone", async () => {
    const id = sessionId();
    const p = pod();
    setSessionFileDeps({ link: (s) => (s === id ? p.link : undefined) });
    const put = await putSessionFile(id, "kubeconfig-AFK-1", "token: abc123secretvalue\n");
    expect(put).toEqual({ path: `${POD_FILES_DIR}/kubeconfig-AFK-1` });
    expect(JSON.stringify(put)).not.toContain("abc123secretvalue");
    expect(p.handed).toEqual([{ name: "kubeconfig-AFK-1", content: "token: abc123secretvalue\n" }]);
    expect(statSync(p.at("kubeconfig-AFK-1")).mode & 0o777).toBe(0o600);
    // Kept here too, for a revive's boot.
    expect(statSync(path.join(sessionFilesDir(id), "kubeconfig-AFK-1")).mode & 0o777).toBe(0o600);
  });

  it("is withdrawn from the pod and from here", async () => {
    const id = sessionId();
    const p = pod();
    setSessionFileDeps({ link: () => p.link });
    await putSessionFile(id, "k", "x");
    expect(await withdrawSessionFile(id, "k")).toBe(true);
    expect(p.handed.at(-1)).toEqual({ name: "k", content: null });
    expect(existsSync(p.at("k"))).toBe(false);
    expect(existsSync(path.join(sessionFilesDir(id), "k"))).toBe(false);
  });

  it("reaches a revive's boot at the pod's files dir, where the runner writes it", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => pod().link });
    await putSessionFile(id, "kubeconfig", "token: abc123secretvalue\n");
    const boot = await podBoot(
      { protocol: 1, sessionId: id, token: "t", server: "http://hub", label: "l", options: {}, env: {}, hooks: [], canUseTool: false, mcp: [] } as RunnerBoot,
      { cwd: "/nowhere", memoryDir: null, plugin: "/nowhere/plugin", repoRoot: "/nowhere", origin: null },
    );
    expect(boot.files).toContainEqual({ path: `${POD_FILES_DIR}/kubeconfig`, content: "token: abc123secretvalue\n" });
    // The runner writes the next one where this one is.
    expect(boot.filesDir).toBe(POD_FILES_DIR);
  });

  it("is refused, and not kept, where its pod's runner refuses it or is from before this route", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => pod(async () => ({ error: "no such control: undefined" })).link });
    expect(await putSessionFile(id, "k", "x")).toEqual({ refused: expect.stringMatching(/no such control/) });
    expect(existsSync(path.join(sessionFilesDir(id), "k"))).toBe(false);
  });

  it("is refused where its pod's runner doesn't answer", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => pod(() => new Promise(() => {})).link, answerMs: 20 });
    expect(await putSessionFile(id, "k", "x")).toEqual({ refused: expect.stringMatching(/didn't answer/) });
    expect(existsSync(path.join(sessionFilesDir(id), "k"))).toBe(false);
  });

  it("is refused where its runner answers a path other than its own files dir", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => pod(async () => ({ path: "/tmp/k" })).link });
    expect(await putSessionFile(id, "k", "x")).toEqual({ refused: expect.stringMatching(/didn't write it/) });
  });
});

describe("what is refused", () => {
  it("a session this server isn't serving: nothing is written for it", async () => {
    const served = sessionId();
    const other = sessionId();
    const p = pod();
    setSessionFileDeps({ link: (s) => (s === served ? p.link : undefined) });
    expect(await putSessionFile(other, "k", "x")).toEqual({ refused: expect.stringMatching(/isn't serving that session/) });
    expect(existsSync(sessionFilesDir(other))).toBe(false);
    expect(p.handed).toEqual([]);
  });

  it("a session whose runner has gone", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => pod(async () => Promise.reject(new Error("its runner has gone"))).link });
    expect(await putSessionFile(id, "k", "x")).toEqual({ refused: expect.stringMatching(/its runner has gone/) });
  });

  it("a name that would leave the session's files dir, and a file larger than a credential", async () => {
    const id = sessionId();
    const p = pod();
    setSessionFileDeps({ link: () => p.link });
    for (const name of ["../bao-token", "a/b", ".k"]) {
      expect(await putSessionFile(id, name, "x")).toEqual({ refused: expect.stringMatching(/one plain path segment/) });
    }
    expect(await putSessionFile(id, "k", "x".repeat(256 * 1024 + 1))).toEqual({ refused: expect.stringMatching(/256 KB/) });
    expect(p.handed).toEqual([]);
    expect(existsSync(sessionSecretsDir(id))).toBe(false);
  });
});

describe("when the session ends", () => {
  it("its files go with its secrets dir", async () => {
    const id = sessionId();
    setSessionFileDeps({ link: () => ({ pull: false, putFile: async () => ({}) }) });
    await putSessionFile(id, "k", "x");
    expect(existsSync(path.join(sessionFilesDir(id), "k"))).toBe(true);
    await endSessionSecrets(id);
    expect(existsSync(sessionSecretsDir(id))).toBe(false);
  });
});
