import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setSettingQuietly } from "../store/bound/settings";
import { createProduct } from "../store/bound/products";
import { throwawayConfig } from "../afk-tools/throwaway";
import { setSessionFileDeps } from "../session-files";
import { endSessionSecrets } from "../session-secrets";
import { POD_FILES_DIR } from "../runner-protocol";
import { fullCopies, fullCopyDeps, handOwedKubeconfigs, makeCopy, reportOf, type FullCopy, type FullCopyReport } from "./full-copies";

// The Do waits in a cell, so its kubeconfig goes through its session's file and its gateway (AFK-3162).
vi.mock("../guardrails/approval", async (orig) => ({ ...(await orig<typeof import("../guardrails/approval")>()), sessionsInCells: () => true }));
vi.mock("../gateway/throwaway-routes", async (orig) => ({ ...(await orig<typeof import("../gateway/throwaway-routes")>()), openThrowawayRoutes: async () => {} }));

/**
 * A copy made while its Do is parked on it (AFK-11364): the Do has no
 * runner then, so its session refuses the kubeconfig, and the copy keeps it
 * owed until a pinned_copy call once the Do is revived puts it again.
 */

const config = throwawayConfig.parse({
  namespace: "afk-sandbox",
  serviceAccount: "sandbox-runner",
  subscription: "00000000-0000-0000-0000-000000000000",
  location: "uksouth",
  stateAccount: "state",
  stateContainer: "tfstate",
  keep: ["afk-sandbox-rg"],
  ceiling: 200,
  currency: "GBP",
  proxy: "192.0.2.20:3128",
  mirror: "http://192.0.2.21:8080",
});
const sandbox = { toolName: "terraform-throwaway", step: "hub-infra", config, context: "afk-devsquad", credential: null, spec: { kind: "terraform-job", repo: "afk-deploy" } } as never;
const SESSION = "00000000-0000-4000-8000-000011364000";
const GROUP = "afk-tw-afk-90-copy";
const FILE = `${GROUP}-copy.kubeconfig`;
const HOLDER = `session:${SESSION}` as const;

const real = { ...fullCopyDeps };
afterEach(async () => {
  Object.assign(fullCopyDeps, real);
  setSessionFileDeps(null);
  await endSessionSecrets(SESSION);
  await setSettingQuietly("full_copies", "{}");
});

/** A pod's runner that writes each file it is handed, or refuses them all. */
function runner(refuse = false) {
  const put: string[] = [];
  return { put, link: { pull: true, putFile: async (name: string) => (put.push(name), refuse ? { error: "its disk is full" } : { path: `${POD_FILES_DIR}/${name}` }) } };
}

/** A copy made of afk, with its holder's session answered by `link`. */
async function made(link: ReturnType<typeof runner>["link"] | undefined): Promise<FullCopy> {
  setSessionFileDeps({ link: () => link, answerMs: 1000 });
  const seal = { publicPem: "", privateKey: {} } as never;
  fullCopyDeps.sandboxOf = async () => sandbox;
  fullCopyDeps.buildImages = async () => ({ cellId: "c", entries: [{ name: "hub", from: "release/hub", digest: "sha256:1", to: "afk/hub", tag: "t" }], output: "" });
  fullCopyDeps.apply = async () => ({
    log: 'AFK-KUBECONFIG: {"cluster":"copy","server":"https://g.hcp.example:443","ca":"Q0E=","sealed":"s","life":3600}',
    seal,
    admin: { cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", sealed: "s", life: 3600 },
  });
  fullCopyDeps.keepCredential = async () => {};
  fullCopyDeps.packInstall = async () => [];
  fullCopyDeps.copyCa = async () => ({ "ca.key": "k", "ca.crt": "c" });
  fullCopyDeps.installPhase = async () => "✓";
  fullCopyDeps.copyImages = async () => {};
  fullCopyDeps.guard = async () => true;
  fullCopyDeps.ready = async () => null;
  const unseal = await import("../delivery/throwaway-job");
  const spy = vi.spyOn(unseal, "unseal").mockReturnValue("eyJ.admin.token");
  try {
    const p = (await createProduct(`afk ${randomUUID()}`)) as { id: string };
    const product = { ...p, slug: "afk", repos: [{ name: "afk" }] } as never;
    const c: FullCopy = { group: GROUP, product: p.id, ref: "AFK-90", holder: HOLDER, sha: "90".repeat(20), name: "copy", nodes: "one", state: "queued", step: "queued", output: "", requestedAt: new Date().toISOString() };
    await setSettingQuietly("full_copies", JSON.stringify({ [GROUP]: c }));
    await makeCopy(product, GROUP);
  } finally {
    spy.mockRestore();
  }
  return (await fullCopies()).find((x) => x.group === GROUP)!;
}

/** The copy as the call read it before the re-hand: what it answers where it puts nothing. */
const AS_CALLED: FullCopyReport = { group: GROUP, state: "ready", step: "ready", sha: "90".repeat(20), output: "", next: "" };

const copyOf = async () => (await fullCopies()).find((x) => x.group === GROUP)!;

describe("a copy's kubeconfig, handed to a Do revived after it was made (AFK-11364)", () => {
  it("is owed while the Do has no runner, and put by its next pinned_copy call once it has one", async () => {
    const parked = await made(undefined);
    expect(parked.state, parked.output).toBe("ready");
    expect(parked.handed).toContain("no kubeconfig for copy: afk isn't serving that session here, so it hands it no file");
    expect(parked.owed).toEqual([{ cluster: "copy", server: "https://g.hcp.example:443", expires: expect.any(String) }]);
    expect(JSON.stringify(parked)).not.toContain("eyJ.admin.token");

    // Revived: its pod's runner takes the file at the call.
    const pod = runner();
    setSessionFileDeps({ link: () => pod.link, answerMs: 1000 });
    const read = await handOwedKubeconfigs(GROUP, HOLDER, AS_CALLED);
    expect(pod.put).toEqual([FILE]);
    const after = await copyOf();
    expect(after.owed).toEqual([]);
    const line = `kubeconfig for copy: ${POD_FILES_DIR}/${FILE} (mode 600, context ${GROUP}-copy`;
    expect(after.handed).toEqual(expect.arrayContaining([expect.stringContaining(line)]));
    expect(after.handed!.join("\n")).not.toContain("no kubeconfig for copy");
    // The minutes left by its expiry, not the apply's hour.
    expect(after.handed!.find((l) => l.startsWith("kubeconfig for copy"))).toMatch(/it lasts (59|60) min/);
    expect(reportOf(after, [after]).kubeconfig).toEqual(after.handed);
    expect(read?.kubeconfig).toEqual(after.handed);
    // The mend is on the copy's lines, as the hub's log has it.
    expect(after.output).toContain(`handed again: ${line}`);

    // Nothing owed now, so a later call puts nothing.
    expect(await handOwedKubeconfigs(GROUP, HOLDER, AS_CALLED)).toBe(AS_CALLED);
    expect(pod.put).toEqual([FILE]);
  });

  it("stays owed, with its refused line, where the revived Do's runner refuses it too", async () => {
    await made(undefined);
    const pod = runner(true);
    setSessionFileDeps({ link: () => pod.link, answerMs: 1000 });
    expect(await handOwedKubeconfigs(GROUP, HOLDER, AS_CALLED)).toBe(AS_CALLED);
    expect(pod.put).toEqual([FILE]);
    const after = await copyOf();
    expect(after.owed).toEqual([expect.objectContaining({ cluster: "copy" })]);
    expect(after.handed).toContain("no kubeconfig for copy: afk isn't serving that session here, so it hands it no file");
    expect(after.output).not.toContain("handed again");
  });

  it("owes nothing where the Do was live as it was made, and puts no file at the call", async () => {
    const pod = runner();
    const live = await made(pod.link);
    expect(pod.put).toEqual([FILE]);
    expect(live.owed).toBeUndefined();
    await handOwedKubeconfigs(GROUP, HOLDER, AS_CALLED);
    expect(pod.put).toEqual([FILE]);
  });

  it("puts nothing for a copy not yet made, failed or ending, nor for another holder", async () => {
    await made(undefined);
    const pod = runner();
    setSessionFileDeps({ link: () => pod.link, answerMs: 1000 });
    await handOwedKubeconfigs(GROUP, "session:someone-else", AS_CALLED);
    for (const state of ["queued", "making", "failed", "ending"] as const) {
      const c = await copyOf();
      await setSettingQuietly("full_copies", JSON.stringify({ [GROUP]: { ...c, state } }));
      await handOwedKubeconfigs(GROUP, HOLDER, AS_CALLED);
    }
    expect(pod.put).toEqual([]);
  });
});
