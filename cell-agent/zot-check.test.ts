import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const DIR = path.join(__dirname, "../deploy/cell");

/**
 * deploy/cell/check.sh's `zot` (AFK-6837), as a fence delivery's verify step
 * runs it after `routes`, against a kubectl standing in for the cluster. Each
 * pull's error comes from what the fake Zot would say to that repository
 * from that namespace: FAKE_LET_IN's "not found", anything else "403
 * Forbidden", and the first pulls a 401 where FAKE_UNSIGNED counts them.
 */
describe("the Zot readers check (AFK-6837)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zot-check-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cell = path.join(dir, "cells/fixture");
  execFileSync("mkdir", ["-p", cell, path.join(dir, "bin"), path.join(dir, "fake")], { cwd: dir });
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cluster\nCELL_ZOT_HOST=zot.fixture.example.test\n");
  const F = path.join(dir, "fake");
  writeFileSync(
    path.join(dir, "bin/kubectl"),
    `#!/usr/bin/env bash
F="${F}"
echo "$*" >> "$F/calls"
N=; while [ "$1" = --context ] || [ "$1" = -n ]; do [ "$1" = -n ] && N=$2; shift 2; done
case "$*" in
  "get configmap zot-config "*)
    if [ -n "$FAKE_OPEN" ]; then echo '{"http":{"accessControl":{"repositories":{"products/**":{"anonymousPolicy":["read"],"policies":[]}}}}}'
    else echo '{"http":{"accessControl":{"repositories":{"products/**":{"policies":[]}}}}}'; fi ;;
  "get ns -l "*"purpose=workloads "*) printf '%b' "$FAKE_CLIENTS" ;;
  "get ns -l "*"purpose=environment "*) printf '%b' "$FAKE_PRODUCTS" ;;
  "rollout status deploy/zot "*) [ -z "$FAKE_NO_ROLLOUT" ] ;;
  "get deploy afk-cell-agent -o json") printf '{"spec":{"template":{"spec":{"containers":[{"env":%s}]}}}}\\n' "$FAKE_AGENT_ENV" ;;
  "run "*)
    echo x >> "$F/asks"
    if [ "$(wc -l < "$F/asks")" -le "\${FAKE_UNANSWERED:-0}" ]; then echo "Error from server (InternalError): Internal error occurred: failed calling webhook \\"place.fixture.cells.afk.dev-squad.com\\": failed to call webhook: Post \\"https://afk-cell-agent.afk-cell-fixture.svc:8443/place?timeout=10s\\": EOF" >&2; exit 1; fi
    echo "$2 \${4#--image=} $N" >> "$F/pods"; echo "$*" >> "$F/runs"
    for a in "$@"; do if [[ "$a" == --overrides=* ]]; then echo "\${a#--overrides=}" >> "$F/overrides"; fi; done ;;
  "wait "*) ;;
  "logs "*) echo "  (its log)" ;;
  "get pod "*"imageID"*) echo "sha256:abc" ;;
  "get events "*)
    pod=$(sed 's/.*involvedObject.name=\\([^,]*\\),.*/\\1/' <<< "$*")
    ref=$(awk -v p="$pod" '$1 == p { print $2 }' "$F/pods")
    n=$(wc -l < "$F/pods")
    if [ -n "$FAKE_ODD" ] && [[ "$ref" == *"$FAKE_ODD"* ]]; then echo "Failed to pull image \\"$ref\\": failed to pull and unpack image \\"$ref\\": dial tcp 10.0.0.9:443: connect: connection refused"
    elif [ "$n" -le "\${FAKE_UNSIGNED:-0}" ]; then echo "Failed to pull image \\"$ref\\": failed to resolve image: pull access denied, repository does not exist or may require authorization: authorization failed: no basic auth credentials"
    elif [[ "$N:$ref" == "\${FAKE_LET_IN%%:*}":*/products/"\${FAKE_LET_IN#*:}"/* ]]; then echo "Failed to pull image \\"$ref\\": rpc error: code = NotFound desc = failed to resolve image: $ref: not found"
    else echo "Failed to pull image \\"$ref\\": failed to resolve reference \\"$ref\\": unexpected status from HEAD request to https://x/v2/y/manifests/z: 403 Forbidden"; fi
    echo "Error: ErrImagePull" ;;
  "get pod "*" -o jsonpath={.status.phase}") echo Pending ;;
  "delete pod "*) echo "$3" >> "$F/deleted" ;;
  "get pod "*" --ignore-not-found -o name") grep -qx "$3" "$F/deleted" || echo "pod/$3" ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  // The agent's env, as the cell chart renders it from `pool` (agent.yaml).
  const agentEnv = (selector: unknown, toleration: unknown) =>
    JSON.stringify([
      { name: "CELL_NODE_SELECTOR", value: JSON.stringify(selector) },
      { name: "CELL_TOLERATION", value: JSON.stringify(toleration) },
    ]);
  const ownPool = agentEnv({ "afk.dev-squad.com/cell": "fixture" }, { key: "afk.dev-squad.com/cell", value: "fixture" });
  const check = (args: string[], env: Record<string, string>) => {
    for (const f of ["calls", "pods", "runs", "deleted", "overrides", "asks"]) rmSync(path.join(F, f), { force: true });
    writeFileSync(path.join(F, "pods"), "");
    writeFileSync(path.join(F, "deleted"), "");
    try {
      const out = execFileSync("bash", [path.join(DIR, "check.sh"), cell, ...args], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: `${dir}/bin:${process.env.PATH}`, NODE_ENV: "test", ZOT_CHECK_WAIT: "0", ZOT_CHECK_SIGN_IN: "60", CHECK_WEBHOOK_WAIT: "0", FAKE_AGENT_ENV: ownPool, ...env },
      });
      return { code: 0, out };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { code: err.status, out: err.stdout + err.stderr };
    }
  };
  const zot = (env: Record<string, string>) => check(["zot"], env);
  const specs = () =>
    readFileSync(path.join(F, "overrides"), "utf8").trim().split("\n").map((l) => JSON.parse(l).spec as Record<string, unknown>);
  const runs = () => readFileSync(path.join(F, "runs"), "utf8").trim().split("\n");
  const allGone = () => {
    const made = readFileSync(path.join(F, "pods"), "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")[0]);
    const deleted = new Set(readFileSync(path.join(F, "deleted"), "utf8").trim().split("\n"));
    return made.length > 0 && made.every((p) => deleted.has(p));
  };
  const two = { FAKE_CLIENTS: "fixture-acme c-1\\nfixture-bolt c-2\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n" };

  it("lets a client into its own product and refuses it an unowned slug and another client's product, deleting every pod", () => {
    const r = zot({ FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n", FAKE_LET_IN: "fixture-acme:shop" });
    expect(r.out).toContain("From fixture-acme, with its zot-pull:");
    expect(r.out).toContain("  refused: a products/ slug no client owns");
    expect(r.out).toContain("  let in: its own products/shop/");
    expect(r.out).toContain("  refused: another client's product");
    expect(r.out).not.toContain("blog");
    expect(r.out).not.toContain("403 Forbidden");
    expect(r.out).toContain("✓ each client's reader on fixture's Zot reads only what it owns, and the check's pods are gone");
    expect(r.code).toBe(0);
    expect(runs()).toHaveLength(3);
    for (const run of runs()) {
      expect(run).toContain("--image-pull-policy=Always");
      expect(run).toMatch(/--image=zot\.fixture\.example\.test\/products\/[a-z0-9-]+\/zot-check:absent/);
    }
    for (const spec of specs()) {
      expect(spec).toMatchObject({ automountServiceAccountToken: false, imagePullSecrets: [{ name: "zot-pull" }], nodeSelector: { "afk.dev-squad.com/cell": "fixture" } });
    }
    expect(allGone()).toBe(true);
    expect(readFileSync(path.join(F, "calls"), "utf8")).toMatch(/rollout status deploy\/zot/);
    expect(readFileSync(path.join(F, "calls"), "utf8")).not.toMatch(/ get secrets?\b/);
  });

  it("asks again for a pod while the cell's webhook goes unanswered, and fails once that outlasts the bound (AFK-8516)", () => {
    const r = zot({ FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n", FAKE_LET_IN: "fixture-acme:shop", FAKE_UNANSWERED: "2" });
    expect(r.code).toBe(0);
    const asks = r.out.split("\n").filter((l) => l.includes("went unanswered; asking again"));
    expect(asks).toHaveLength(2);
    expect(asks[0]).toMatch(/^  the check's pod zot-check-\d+: the cell's webhook place\.fixture\.cells\.afk\.dev-squad\.com went unanswered; asking again in 0 s$/);
    expect(r.out).toContain("  refused: a products/ slug no client owns\n  let in: its own products/shop/");
    expect(runs()).toHaveLength(3);
    expect(allGone()).toBe(true);
    const past = zot({ FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\n", FAKE_UNANSWERED: "99", CHECK_WEBHOOK_WAIT: "1", CHECK_WEBHOOK_BOUND: "1" });
    expect(past.code).toBe(1);
    expect(past.out).toMatch(/✗ the check's pod zot-check-\d+ wasn't made: the cell's webhook place\.fixture\.cells\.afk\.dev-squad\.com went unanswered for 1 s/);
  });

  it("fails where a reader is let into a product it doesn't own", () => {
    const r = zot({ FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n", FAKE_LET_IN: "fixture-acme:blog" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ its own products/shop/: from fixture-acme, the reader was refused its own product");
    expect(allGone()).toBe(true);
  });

  it("names a client whose let-in went untried, and passes on its refusals", () => {
    const r = zot({ ...two, FAKE_CLIENTS: "fixture-acme c-1\\nfixture-bolt c-3\\n", FAKE_LET_IN: "fixture-acme:shop" });
    expect(r.out).toContain("From fixture-bolt, with its zot-pull:\n  refused: a products/ slug no client owns\n  its let-in went untried: no environment of its client names a product");
    expect(r.code).toBe(0);
  });

  it("waits out a 401 while Zot's sidecar takes the readers up, and fails once it outlasts the wait", () => {
    const r = zot({ FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n", FAKE_LET_IN: "fixture-acme:shop", FAKE_UNSIGNED: "2" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("  refused: a products/ slug no client owns\n  let in: its own products/shop/");
    expect(runs()).toHaveLength(5);
    const never = zot({ ...two, FAKE_UNSIGNED: "999", ZOT_CHECK_SIGN_IN: "0" });
    expect(never.code).toBe(1);
    expect(never.out).toContain("✗ a products/ slug no client owns: from fixture-acme, the reader never signed in (401)");
    expect(allGone()).toBe(true);
  });

  it("fails naming a pull error that is none of not found, 403 or 401", () => {
    const r = zot({ ...two, FAKE_ODD: "/products/" });
    expect(r.code).toBe(1);
    expect(r.out).toContain('failed as none of not found, 403 or 401: failed to pull and unpack image "<image>": dial tcp 10.0.0.9:443: connect: connection refused');
    expect(allGone()).toBe(true);
    // On another client's product, the output names neither its slug nor its image.
    const other = zot({ FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n", FAKE_LET_IN: "fixture-acme:shop", FAKE_ODD: "/products/blog/" });
    expect(other.code).toBe(1);
    expect(other.out).toContain("✗ another client's product: from fixture-acme, the pull failed as none of not found, 403 or 401");
    expect(other.out).not.toContain("blog");
    expect(allGone()).toBe(true);
  });

  it("passes a one-client cell still read anonymously, and fails a cell of more, citing the cache rule, trying no reader", () => {
    const one = zot({ FAKE_OPEN: "1", FAKE_CLIENTS: "fixture-acme c-1\\n" });
    expect(one.code).toBe(0);
    expect(one.out).toContain("✓ fixture's Zot still reads products/ anonymously (zot.anonymousProducts), which its one client may keep");
    const more = zot({ ...two, FAKE_OPEN: "1" });
    expect(more.code).toBe(1);
    expect(more.out).toContain("the cell serves 2 clients: the Security standard's cache rule (The fence › Pods, Sandboxes and cells' fences)");
    expect(readFileSync(path.join(F, "calls"), "utf8")).not.toMatch(/ run /);
  });

  it("fails on a cell that serves no client, and where Zot's rollout doesn't finish", () => {
    expect(zot({ FAKE_CLIENTS: "" }).out).toContain("✗ fixture serves no client yet, so no reader was tried");
    const r = zot({ ...two, FAKE_NO_ROLLOUT: "1" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ Zot's rollout in afk-cell-fixture didn't finish in 10 minutes");
  });

  // Each check's pods go where the agent places a session's pod, read from its
  // own env, so a cell whose pool carries no afk.dev-squad.com/cell label
  // (staging's system node, Dev Squad's checks pool) places them too.
  describe("places its pods on the cell's own pool, as the agent places a session's", () => {
    const pools: [string, string, Record<string, unknown>][] = [
      [
        "a pool of the cell's own",
        ownPool,
        { nodeSelector: { "afk.dev-squad.com/cell": "fixture" }, tolerations: [{ key: "afk.dev-squad.com/cell", operator: "Equal", value: "fixture", effect: "NoSchedule" }] },
      ],
      ["the system node alone, with no label of afk's (staging's)", agentEnv({ "kubernetes.azure.com/mode": "system" }, null), { nodeSelector: { "kubernetes.azure.com/mode": "system" } }],
      [
        "a pool shared with the checks (Dev Squad's)",
        agentEnv({ "afk.dev-squad.com/checks": "fixture" }, { key: "afk.dev-squad.com/checks", value: "fixture" }),
        { nodeSelector: { "afk.dev-squad.com/checks": "fixture" }, tolerations: [{ key: "afk.dev-squad.com/checks", operator: "Equal", value: "fixture", effect: "NoSchedule" }] },
      ],
      [
        "a Spot pool",
        agentEnv({ "afk.dev-squad.com/cell": "fixture" }, { key: "afk.dev-squad.com/cell", value: "fixture", spot: true }),
        {
          nodeSelector: { "afk.dev-squad.com/cell": "fixture" },
          tolerations: [
            { key: "afk.dev-squad.com/cell", operator: "Equal", value: "fixture", effect: "NoSchedule" },
            { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" },
          ],
        },
      ],
      ["no pool named at all", agentEnv({}, null), {}],
    ];
    const placed = (spec: Record<string, unknown>) => ({
      ...(spec.nodeSelector ? { nodeSelector: spec.nodeSelector } : {}),
      ...(spec.tolerations ? { tolerations: spec.tolerations } : {}),
    });
    it.each(pools)("zot, pull and delivery-refused, on %s", (_, env, want) => {
      const z = zot({ FAKE_AGENT_ENV: env, FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\nc-2 blog\\n", FAKE_LET_IN: "fixture-acme:shop" });
      expect(z.code).toBe(0);
      expect(specs()).toHaveLength(3);
      for (const spec of specs()) expect(placed(spec)).toEqual(want);
      const pull = check(["pull", "afk/runner:abc"], { FAKE_AGENT_ENV: env, FAKE_CLIENTS: "fixture-acme c-1\\n" });
      expect(pull.out).toContain("✓ a pod on fixture's pool ran afk/runner:abc");
      expect(specs().map(placed)).toEqual([want]);
      const refused = check(["delivery-refused", "acme", "c-2"], { FAKE_AGENT_ENV: env });
      expect(refused.code).toBe(0);
      expect(specs()).toHaveLength(2);
      for (const spec of specs()) {
        expect(placed(spec)).toEqual(want);
        expect(spec.automountServiceAccountToken).toBe(false);
      }
    });

    it("fails, naming the agent, where its Deployment can't be read", () => {
      const r = zot({ FAKE_AGENT_ENV: "not json", FAKE_CLIENTS: "fixture-acme c-1\\n", FAKE_PRODUCTS: "c-1 shop\\n" });
      expect(r.code).toBe(1);
      expect(r.out).toContain("✗ the fixture agent's Deployment wasn't read, so its pool isn't known");
      expect(readFileSync(path.join(F, "calls"), "utf8")).not.toMatch(/ run /);
    });
  });
});
