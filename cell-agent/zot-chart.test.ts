import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { builtTag, heldDigestTag, heldTag, PINNED_TAG, PREPARED_TAG } from "../src/lib/cells/release.ts";
import { signatureTag } from "../src/lib/release-signing.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// The tag the release afk's integration ran was kept by, and the images it kept (AFK-5202): the chart still keeps
// them, though no hub moves the tag since AFK-10549.
const INTEGRATION_TAG = "_integration";
const INTEGRATION_RELEASE_IMAGES = ["hub", "runner"];

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's Zot (AFK-1813)", () => {
  // `held`: render as though the cluster held this zot-builder Secret, which `helm template`'s `lookup` never sees.
  const render = (values: string, held?: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-zot-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      if (held) {
        const t = path.join(dir, "c/templates/zot.yaml");
        writeFileSync(t, readFileSync(t, "utf8").replace('lookup "v1" "Secret" .Release.Namespace "zot-builder"', held));
      }
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]);
      return out.split(/\n---\n/).map((d) => parseYaml(d)).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
`;
  const zotConfig = (docs: any[]) => JSON.parse(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "zot-config").data["config.json"]);

  it("mirrors public.ecr.aws beside the other public registries, under values that name none of it (AFK-3005)", () => {
    const old = base.replace("zot: { hostname: zot.fixture.example.test }", "zot: { hostname: zot.fixture.example.test, mirrors: { docker.io: https://registry-1.docker.io } }");
    for (const values of [base, old]) {
      const mirrors = zotConfig(render(values)).extensions.sync.registries.filter((r: any) => r.onDemand);
      const ecr = mirrors.find((r: any) => r.urls[0] === "https://public.ecr.aws");
      expect(ecr?.content).toEqual([{ prefix: "**", destination: "/mirror/public.ecr.aws" }]);
    }
  });

  it("mirrors through the installation's ECR cache by its prefixes, as Zot's own role, and drops MCR where it is emptied (AFK-2149)", () => {
    const ecr = "https://444455556666.dkr.ecr.eu-west-2.amazonaws.com";
    const values = base.replace(
      "zot: { hostname: zot.fixture.example.test }",
      `zot:
  hostname: zot.fixture.example.test
  mirrors:
    docker.io: { url: ${ecr}, prefix: docker-hub, credentialHelper: ecr }
    quay.io: { url: ${ecr}, prefix: quay, credentialHelper: ecr }
    mcr.microsoft.com: ""
registries:
  codeartifact: { domain: afk-fixture, owner: "444455556666", region: eu-west-2, npm: npm, pypi: pypi, assets: assets-111122223333-eu-west-2 }`,
    );
    const docs = render(values);
    const mirrors = zotConfig(docs).extensions.sync.registries.filter((r: any) => r.urls[0] !== "http://afk-cell-agent.afk-cell-fixture.svc:8081");
    const by = Object.fromEntries(mirrors.map((r: any) => [r.content[0].destination, r]));
    expect(by["/mirror/docker.io"]).toMatchObject({ urls: [ecr], credentialHelper: "ecr", content: [{ prefix: "docker-hub/**", stripPrefix: true, destination: "/mirror/docker.io" }] });
    expect(by["/mirror/quay.io"].content).toEqual([{ prefix: "quay/**", stripPrefix: true, destination: "/mirror/quay.io" }]);
    expect(by["/mirror/mcr.microsoft.com"]).toBeUndefined();
    // A registry the values leave alone still mirrors its public URL, anonymously.
    expect(by["/mirror/ghcr.io"]).toEqual(expect.objectContaining({ urls: ["https://ghcr.io"], content: [{ prefix: "**", destination: "/mirror/ghcr.io" }] }));
    expect(by["/mirror/ghcr.io"].credentialHelper).toBeUndefined();
    const zot = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "zot");
    expect(zot.spec.template.spec.serviceAccountName).toBe("afk-cell-zot");
    expect(docs.find((d) => d.kind === "ServiceAccount" && d.metadata.name === "afk-cell-zot").automountServiceAccountToken).toBe(false);
    const agent = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent");
    const env = Object.fromEntries(agent.spec.template.spec.containers.find((c: any) => c.name === "agent").env.map((e: any) => [e.name, e.value]));
    expect(JSON.parse(env.CELL_MIRRORS)).not.toContain("mcr.microsoft.com");
    expect(JSON.parse(env.CELL_REGISTRIES)).toEqual({ codeartifact: { domain: "afk-fixture", owner: "444455556666", region: "eu-west-2", npm: "npm", pypi: "pypi", assets: "assets-111122223333-eu-west-2" } });
  });

  it("keeps few release and platform tags, more elsewhere, and drops a pruned manifest within hours", () => {
    const { retention } = zotConfig(render(base)).storage;
    expect(retention.delay).toBe("3h");
    expect(retention.policies.map((p: any) => [p.repositories, p.keepTags[0].mostRecentlyPushedCount])).toEqual([
      // Under release/ only the newest build's own tags: what the cell keeps a release by is counted apart (AFK-4096).
      [["release/**"], 1],
      // The agent's own image ahead of afk/**, kept as long as anything (AFK-4677): nothing syncs it once the agent is down.
      [["afk/agent"], 10],
      [["afk/**"], 3],
      // A product's own images: an environment's `_held-` tags first, with no count, then every other tag's count (AFK-10882).
      [["products/**"], undefined],
      [["**"], 10],
    ]);
    expect(retention.policies.every((p: any) => p.deleteUntagged && p.deleteReferrers)).toBe(true);
  });

  it.each([
    [0, [1, 3]],
    [1, [10, 10]],
    [2, [3, 3]],
  ])("counts a release's cosign signatures apart from its tags, so signatures never push a release out (AFK-1874), in policy %i", (i, counts) => {
    const releases = zotConfig(render(base)).storage.retention.policies[i];
    const [tags, signatures] = releases.keepTags.map((k: any) => ({ re: new RegExp(k.patterns[0]), n: k.mostRecentlyPushedCount }));
    const sig = signatureTag(`sha256:${"a".repeat(64)}`);
    for (const t of ["0123456789ab", "0.2.158", "abc", "sig", "x.sig1", "build-12"]) {
      expect(tags.re.test(t), t).toBe(true);
      expect(signatures.re.test(t), t).toBe(false);
    }
    expect(tags.re.test(sig)).toBe(false);
    expect(signatures.re.test(sig)).toBe(true);
    expect([tags.n, signatures.n]).toEqual(counts);
  });

  it("counts the tags a release is kept by apart from the build's own and from every signature (AFK-4096)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const rules = releases.keepTags.map((k: any) => ({ res: k.patterns.map((p: string) => new RegExp(p)), n: k.mostRecentlyPushedCount }));
    const ruleOf = (tag: string) => rules.flatMap((r: any, i: number) => (r.res.some((re: RegExp) => re.test(tag)) ? [i] : []));
    const short = "0123456789ab";
    const sig = signatureTag(`sha256:${"a".repeat(64)}`);
    // The hub's own tags (src/lib/cells/release.ts), so a change to one fails here (AFK-4181).
    const built = builtTag(short.padEnd(40, "c"));
    const held = heldTag(short.padEnd(40, "c"));
    const heldDigest = heldDigestTag(`sha256:${"f".repeat(64)}`);
    // Each tag a release/ repository holds is counted by exactly one rule.
    for (const [tag, rule] of [
      [short, 0], ["0.2.180", 0], ["abc", 0], ["sig", 0], ["csig", 0], ["x.sig1", 0], ["build-12", 0],
      [sig, 1], [built, 2], [`${built}.sig`, 3], [PREPARED_TAG, 4], [`${PREPARED_TAG}.sig`, 4], [INTEGRATION_TAG, 5], [`${INTEGRATION_TAG}.sig`, 5], [PINNED_TAG, 6], [`${PINNED_TAG}.sig`, 6],
      [held, 7], [`${held}.sig`, 7], [heldDigest, 7],
    ] as const) expect(ruleOf(tag), tag).toEqual([rule]);
    // A `_held-` tag is twelve hex characters past its dash, as the agent's release-keep takes it.
    for (const t of ["_held-0123456789a", "_held-0123456789abc", "_held-0123456789aB", "_held-0123456789abxsig"]) expect(rules[7].res.some((re: RegExp) => re.test(t)), t).toBe(false);
    // `_` leads no tag a build or Zot's sync pushes, so the plain rule is every tag neither led by `_` nor ending `.sig`.
    const plain = rules[0].res[0] as RegExp;
    const alphabet = ["_", ".", "s", "i", "g", "a", "0", "-"];
    const words = (n: number): string[] => (n === 0 ? [""] : words(n - 1).flatMap((w) => alphabet.map((c) => w + c)));
    for (let n = 1; n <= 5; n++) for (const w of words(n)) expect(plain.test(w), w).toBe(!w.startsWith("_") && !w.endsWith(".sig"));
    // The held releases' rule has no count: Zot keeps every tag it groups (AFK-10747).
    expect(rules.map((r: any) => r.n)).toEqual([1, 3, 3, 3, 2, 2, 2, undefined]);
  });

  /**
   * Zot's retention, as v2.1 runs it (pkg/retention): per repository, each
   * tag is grouped under the first rule any of whose patterns match it, an
   * absent or empty list matching every tag (v2.1.22 `getTagPolicy` in
   * `retention.go`, `MatchesListOfRegex` in `matcher.go`, AFK-10882), and a
   * tag no rule groups goes. Each group is ranked by its digest's first
   * push, newest first, and keeps its rule's count. A rule with no count, or
   * a count of 0, keeps every tag it groups (`getRules` adds no rule for a
   * 0, and with no rules "we retain just the one matching name rule",
   * AFK-10747). A digest no kept tag names goes once untaggedDelay passes,
   * which every image here is past: the simulation runs no clock, so what it
   * doesn't keep is what Zot's next GC takes.
   */
  function retain(keepTags: { patterns?: string[]; mostRecentlyPushedCount?: number }[], repo: Repo): Set<string> {
    const tags = [...repo.tags.entries()].sort(([a, da], [b, db]) => repo.pushed.get(db)! - repo.pushed.get(da)! || a.localeCompare(b));
    const rules = keepTags.map((rule) => ({ res: (rule.patterns ?? []).map((p) => new RegExp(p)), count: rule.mostRecentlyPushedCount || undefined }));
    const ruleOf = (tag: string) => rules.findIndex((r) => r.res.length === 0 || r.res.some((re) => re.test(tag)));
    const kept = new Set<string>();
    rules.forEach((rule, i) => {
      for (const [tag] of tags.filter(([t]) => ruleOf(t) === i).slice(0, rule.count)) kept.add(tag);
    });
    return new Set([...repo.tags].filter(([t]) => kept.has(t)).map(([, d]) => d));
  }

  /** The policy Zot applies to a repository: the first whose `repositories` globs match it (`getRepoPolicy`), `**` crossing slashes. */
  function policyOf(policies: { repositories: string[]; keepTags: any[] }[], repo: string) {
    const glob = (g: string) => new RegExp(`^${g.split("**").map((part) => part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}$`);
    return policies.find((p) => p.repositories.some((g) => glob(g).test(repo)))!;
  }
  type Repo = { tags: Map<string, string>; pushed: Map<string, number> };

  /**
   * The cell's Zot over a run of the release train: each release's images
   * and chart as the cell pushes them, the hub's signatures, and the tags it
   * keeps a release by. Answers whether a release could still be copied
   * after every build, as hub/release.json names it: each artefact and each
   * signature, by digest.
   */
  function train(keepTags: any[], steps: ("built" | "failed" | "prepare" | "integrate" | "pin" | "hold" | "unhold")[], only?: string[]) {
    const zot = new Map<string, Repo>();
    let clock = 0;
    const push = (repo: string, tag: string, digest: string) => {
      const r = zot.get(repo) ?? { tags: new Map(), pushed: new Map() };
      zot.set(repo, r);
      r.tags.set(tag, digest);
      if (!r.pushed.has(digest)) r.pushed.set(digest, ++clock);
    };
    const releases: { short: string; named: [string, string][] }[] = [];
    steps.forEach((step, n) => {
      if (step === "prepare") {
        const last = releases[releases.length - 1];
        for (const [repo, digest] of last.named) push(repo, digest.startsWith("sig:") ? `${PREPARED_TAG}.sig` : PREPARED_TAG, digest);
        return;
      }
      if (step === "pin") {
        // A rehearsal hub's release.json names the newest release, which the train keeps as `_pinned` (AFK-7102).
        const last = releases[releases.length - 1];
        for (const [repo, digest] of last.named) push(repo, digest.startsWith("sig:") ? `${PINNED_TAG}.sig` : PINNED_TAG, digest);
        return;
      }
      if (step === "hold") {
        // Something holds the newest release, which the hub keeps as `_held-<short>` (AFK-10747).
        const last = releases[releases.length - 1];
        const tag = heldTag(last.short.padEnd(40, "0"));
        for (const [repo, digest] of last.named) push(repo, digest.startsWith("sig:") ? `${tag}.sig` : tag, digest);
        return;
      }
      if (step === "unhold") {
        // Nothing holds the oldest held release any longer: release-unhold deletes its tags, the tags alone.
        const first = releases.find((r) => r.named.some(([repo]) => zot.get(repo)!.tags.has(heldTag(r.short.padEnd(40, "0")))))!;
        const tag = heldTag(first.short.padEnd(40, "0"));
        for (const [repo] of first.named) for (const t of [tag, `${tag}.sig`]) zot.get(repo)!.tags.delete(t);
        return;
      }
      if (step === "integrate") {
        // Integration's deploy of the newest release keeps only the images it runs (AFK-5202).
        const last = releases[releases.length - 1];
        for (const [repo, digest] of last.named.filter(([r]) => INTEGRATION_RELEASE_IMAGES.some((n) => r === `release/${n}`))) push(repo, digest.startsWith("sig:") ? `${INTEGRATION_TAG}.sig` : INTEGRATION_TAG, digest);
        return;
      }
      const short = n.toString(16).padStart(12, "0");
      // The cell pushes each image as it finishes: a failed build pushed hub, runner, default and builder before the shell failed (AFK-4057).
      const images = step === "built" ? ["hub", "runner", "default", "builder", "shell"] : ["hub", "runner", "default", "builder"];
      const named: [string, string][] = [];
      for (const image of images) {
        push(`release/${image}`, short, `${image}:${n}`);
        named.push([`release/${image}`, `${image}:${n}`]);
      }
      if (step === "failed") return;
      // Every build packages the chart afresh at the version its last chart change stamped: a new digest at the same tag.
      push("release/charts/afk-cell", "0.2.180", `chart:${n}`);
      named.push(["release/charts/afk-cell", `chart:${n}`]);
      for (const [repo, digest] of [...named]) {
        push(repo, signatureTag(`sha256:${createHash("sha256").update(digest).digest("hex")}`), `sig:${digest}`);
        named.push([repo, `sig:${digest}`]);
      }
      for (const [repo, digest] of named) push(repo, digest.startsWith("sig:") ? `${builtTag(short.padEnd(40, "0"))}.sig` : builtTag(short.padEnd(40, "0")), digest);
      releases.push({ short, named });
    });
    const held = (r: (typeof releases)[number]) => r.named.filter(([repo]) => !only || only.includes(repo)).every(([repo, digest]) => retain(keepTags, zot.get(repo)!).has(digest));
    return releases.map(held);
  }

  it("keeps a built release however many failed builds come after it, where the old tags lost it after three (AFK-4096)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const before = [
      { patterns: ["^(.{0,3}|.*[^g]|.*[^i]g|.*[^s]ig|.*[^.]sig)$"], mostRecentlyPushedCount: 3 },
      { patterns: ["^sha256-[0-9a-f]{64}\\.sig$"], mostRecentlyPushedCount: 3 },
    ];
    const run: ("built" | "failed")[] = ["built", "failed", "failed", "failed", "failed", "failed"];
    expect(train(before, run)).toEqual([false]);
    expect(train(releases.keepTags, run)).toEqual([true]);
  });

  it("keeps an earlier release's chart where later builds re-push its version, until keepReleases newer have built (AFK-4096)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    // Untagged by the next build's chart under the old tags; kept by _built- now, until three newer releases have built.
    expect(train(releases.keepTags.slice(0, 2), ["built", "built"])).toEqual([false, true]);
    expect(train(releases.keepTags, ["built", "built", "failed", "built"])).toEqual([true, true, true]);
    expect(train(releases.keepTags, ["built", "built", "built", "built"])).toEqual([false, true, true, true]);
  });

  it("keeps the prepared release, signatures and all, whatever builds after it, until another is prepared (AFK-4096)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const after = Array.from({ length: 6 }, (_, i): "built" | "failed" => (i % 2 ? "failed" : "built"));
    expect(train(releases.keepTags, ["built", "prepare", ...after])).toEqual([true, true, true, true]);
    // Prepared again: the tag moves, and the first is kept only as long as any built release is.
    expect(train(releases.keepTags, ["built", "prepare", ...after, "prepare"])).toEqual([false, true, true, true]);
  });

  it("keeps the hub and runner integration runs, signatures and all, however many releases build after it, until it runs another (AFK-5202)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const runs = ["release/hub", "release/runner"];
    const after = Array.from({ length: 8 }, (_, i): "built" | "failed" => (i % 3 === 2 ? "failed" : "built"));
    // Without its tag, `_built-` alone loses it once keepReleases newer releases have built.
    expect(train(releases.keepTags, ["built", ...after], runs)[0]).toBe(false);
    expect(train(releases.keepTags, ["built", "integrate", ...after], runs)[0]).toBe(true);
    // Beside a prepared release, each kept by its own tag.
    expect(train(releases.keepTags, ["built", "integrate", "built", "prepare", ...after], runs).slice(0, 2)).toEqual([true, true]);
    // Integration deploys a newer release: the tag moves, and the first goes once keepReleases newer have built.
    expect(train(releases.keepTags, ["built", "integrate", ...after, "integrate"], runs)[0]).toBe(false);
    expect(train(releases.keepTags, ["built", "integrate", ...after, "integrate"], runs).at(-1)).toBe(true);
  });

  it("keeps a rehearsal's pinned release, signatures and all, however many builds and prepares come after it, until the pin moves (AFK-7102)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const after = Array.from({ length: 6 }, (_, i): "built" | "failed" => (i % 2 ? "failed" : "built"));
    // Prepared and pinned, then a newer release prepared: without the pin it goes once keepReleases newer have built.
    expect(train(releases.keepTags, ["built", "prepare", ...after, "prepare"])[0]).toBe(false);
    expect(train(releases.keepTags, ["built", "prepare", "pin", ...after, "prepare"])[0]).toBe(true);
    // Pinned without ever being prepared.
    expect(train(releases.keepTags, ["built", "pin", ...after])[0]).toBe(true);
    // Pinned again to a newer release: the first goes as any unpinned release does, and the newer stays.
    const repinned = train(releases.keepTags, ["built", "pin", ...after, "pin", ...after]);
    expect([repinned[0], repinned[3]]).toEqual([false, true]);
  });

  it("keeps a held release, signatures and all, however many builds come after it, and gives it to Zot's GC once nothing holds it (AFK-10747)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const after = Array.from({ length: 6 }, (_, i): "built" | "failed" => (i % 2 ? "failed" : "built"));
    // Past keepReleases newer releases, `_built-` alone loses it.
    expect(train(releases.keepTags, ["built", ...after])[0]).toBe(false);
    expect(train(releases.keepTags, ["built", "hold", ...after, ...after])[0]).toBe(true);
    // Held while three others are too, each by its own tag: no count drops the oldest.
    const four = train(releases.keepTags, ["built", "hold", "built", "hold", "built", "hold", "built", "hold", ...after]);
    expect(four.slice(0, 4)).toEqual([true, true, true, true]);
    // Taken off: the tag goes, the manifests stay untagged, and retention takes them as it does any unkept release.
    expect(train(releases.keepTags, ["built", "hold", ...after, "unhold"])[0]).toBe(false);
    // The newest release, taken off at once, is still kept by `_built-` until keepReleases newer have built.
    expect(train(releases.keepTags, ["built", "hold", "unhold"])[0]).toBe(true);
  });

  it("keeps an older rehearsal pin once `_pinned` moves to a newer one, by its `_held-` tag (AFK-10482, AFK-10747)", () => {
    const [releases] = zotConfig(render(base)).storage.retention.policies;
    const after = Array.from({ length: 6 }, (_, i): "built" | "failed" => (i % 2 ? "failed" : "built"));
    // A rehearsal pins the first release; a newer one is prepared and pinned for staging, and newer still prepared after.
    const steps = ["built", "pin", "built", "prepare", "pin", ...after, "prepare"] as const;
    expect(train(releases.keepTags, [...steps]).slice(0, 2)).toEqual([false, true]);
    // Each held, as heldInZot reads both pins: both kept.
    const held = ["built", "pin", "hold", "built", "prepare", "pin", "hold", ...after, "prepare"] as const;
    expect(train(releases.keepTags, [...held]).slice(0, 2)).toEqual([true, true]);
  });

  /**
   * A product's repository in the cell's Zot over a run of builds, under
   * the policy Zot applies to it: each build pushes a new digest at its own
   * commit's tag, and `hold` tags the newest build `_held-<digest's twelve>`
   * as the hub's env-hold does (AFK-10882), `unhold` taking the oldest such
   * tag off. Answers whether each build could still be pulled by digest.
   */
  function builds(policies: any[], repo: string, steps: ("build" | "hold" | "unhold")[]): boolean[] {
    const r: Repo = { tags: new Map(), pushed: new Map() };
    const digests: string[] = [];
    let clock = 0;
    for (const step of steps) {
      if (step === "build") {
        const digest = `sha256:${createHash("sha256").update(`${repo}:${digests.length}`).digest("hex")}`;
        digests.push(digest);
        r.tags.set(digests.length.toString(16).padStart(40, "0"), digest);
        r.pushed.set(digest, ++clock);
      } else if (step === "hold") r.tags.set(heldDigestTag(digests.at(-1)!), digests.at(-1)!);
      else r.tags.delete([...r.tags.keys()].find((t) => t.startsWith("_held-"))!);
    }
    const kept = retain(policyOf(policies, repo).keepTags, r);
    return digests.map((d) => kept.has(d));
  }
  const ten = Array.from({ length: 10 }, () => "build" as const);

  it("keeps an image an environment runs, however many builds of its repository come after it, and gives it to Zot's GC once unheld (AFK-10882)", () => {
    const { policies } = zotConfig(render(base)).storage.retention;
    const env = "products/fixture/env-hub";
    // Past ten newer builds, the count alone loses it, as it did before.
    expect(builds(policies, env, ["build", ...ten])[0]).toBe(false);
    expect(builds(policies, env, ["build", "hold", ...ten, ...ten])[0]).toBe(true);
    // Taken off once the environment no longer runs it: retention takes it at the next GC.
    expect(builds(policies, env, ["build", "hold", ...ten, "unhold"])[0]).toBe(false);
    // Newest, taken off at once: still one of the ten.
    expect(builds(policies, env, ["build", "hold", "unhold"])[0]).toBe(true);
  });

  it("gives a `_held-` tag no place among a repository's ten, so a held image pushes no build out (AFK-10882)", () => {
    const { policies } = zotConfig(render(base)).storage.retention;
    const kept = builds(policies, "products/fixture/env-hub", ["build", "hold", ...ten]);
    expect(kept).toEqual(Array(11).fill(true));
    // Two environments each hold one: both, and the newest ten.
    expect(builds(policies, "products/fixture/env-hub", ["build", "hold", "build", "hold", ...ten])).toEqual(Array(12).fill(true));
  });

  it("keeps ten of a product's check images and of a mirror, as before (AFK-10882)", () => {
    const { policies } = zotConfig(render(base)).storage.retention;
    for (const repo of ["products/fixture/check-app", "mirror/docker.io/library/postgres"]) {
      expect(builds(policies, repo, ["build", "build", ...ten]), repo).toEqual([false, false, ...Array(10).fill(true)]);
    }
    expect(policyOf(policies, "products/fixture/check-app").repositories).toEqual(["products/**"]);
    expect(policyOf(policies, "mirror/docker.io/library/postgres").repositories).toEqual(["**"]);
  });

  it("loses a held image where the `_held-` rule follows the count, or products/** follows ** (AFK-10882)", () => {
    const { policies } = zotConfig(render(base)).storage.retention;
    const i = policies.findIndex((p: any) => p.repositories[0] === "products/**");
    const steps = ["build", "hold", ...ten] as ("build" | "hold")[];
    const swapped = policies.map((p: any, n: number) => (n === i ? { ...p, keepTags: [...p.keepTags].reverse() } : p));
    expect(builds(swapped, "products/fixture/env-hub", steps)[0]).toBe(false);
    const after = [...policies.filter((_: any, n: number) => n !== i), policies[i]];
    expect(builds(after, "products/fixture/env-hub", steps)[0]).toBe(false);
    expect(builds(policies, "products/fixture/env-hub", steps)[0]).toBe(true);
  });

  it("restarts Zot when its rendered config changes, not only its values (AFK-5202)", () => {
    const docs = render(base);
    const zot = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "zot");
    const config = docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "zot-config").data["config.json"];
    const access = readFileSync(path.join(__dirname, "../deploy/cell/chart/scripts/zot-access.mjs"), "utf8");
    expect(zot.spec.template.metadata.annotations["checksum/config"]).toBe(createHash("sha256").update(config.replace(/\n$/, "") + access).digest("hex"));
  });

  it("lets anyone read afk's images and the mirrors, and products/ only where a cell's values hold anonymousProducts (AFK-6259, AFK-6837)", () => {
    const builder = { users: ["builder"], actions: ["read", "create", "update", "delete"] };
    const open = { anonymousPolicy: ["read"], defaultPolicy: ["read"], policies: [builder] };
    const shut = { "afk/**": open, "mirror/**": open, "release/**": open, "products/**": { policies: [builder] }, "**": { policies: [builder] } };
    expect(zotConfig(render(base)).http.accessControl.repositories).toEqual(shut);
    const held = zotConfig(render(`${base}zot: { hostname: zot.fixture.example.test, anonymousProducts: true }\n`)).http.accessControl.repositories;
    expect(held).toEqual({ "afk/**": open, "mirror/**": open, "release/**": open, "products/**": open, "**": open });
    expect(zotConfig(render(`${base}zot: { hostname: zot.fixture.example.test, anonymousProducts: false }\n`)).http.accessControl.repositories).toEqual(shut);
    expect(zotConfig(render(base)).http.auth.htpasswd.path).toBe("/etc/zot/live/htpasswd");
  });

  it("serves Zot the live files zot-access writes, from hashes alone, in containers that hold no token and write only those (AFK-6259)", () => {
    const docs = render(base);
    const pod = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "zot").spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    const zot = pod.containers.find((c: any) => c.name === "zot");
    expect(zot.args).toEqual(["serve", "/etc/zot/live/config.json"]);
    expect(zot.volumeMounts.map((m: any) => m.name).sort()).toEqual(["data", "live", "tls"]);
    const mounts = [
      { name: "config", mountPath: "/etc/zot/base", readOnly: true },
      { name: "auth", mountPath: "/etc/zot/builder", readOnly: true },
      { name: "readers", mountPath: "/etc/zot/readers", readOnly: true },
      { name: "live", mountPath: "/etc/zot/live" },
    ];
    for (const c of [pod.initContainers.find((i: any) => i.name === "access-once"), pod.containers.find((i: any) => i.name === "access")]) {
      expect(c.volumeMounts).toEqual(mounts);
      expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, readOnlyRootFilesystem: true });
    }
    const volumes = Object.fromEntries(pod.volumes.map((v: any) => [v.name, v]));
    // The builder's hash, never its password; the readers' hashes and products, never theirs.
    expect(volumes.auth.secret).toEqual({ secretName: "zot-builder", items: [{ key: "htpasswd", path: "htpasswd" }] });
    expect(volumes.readers.secret).toEqual({ secretName: "zot-readers", optional: true, items: [{ key: "readers.json", path: "readers.json" }, { key: "htpasswd", path: "htpasswd" }] });
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "zot-config").data["zot-access.mjs"]).toContain("export function render(");
  });

  describe("the builder's password (AFK-6907)", () => {
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    const heldHash = "builder:$2y$10$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234";
    // A held Secret as a template literal, with the rotation it was minted under where it carries one.
    const held = (mark?: string) => {
      const meta = mark === undefined ? "(dict)" : `(dict "annotations" (dict "afk.dev-squad.com/builder-rotation" "${mark}"))`;
      return `(dict "metadata" ${meta} "data" (dict "password" "${b64("held-password")}" "htpasswd" "${b64(heldHash)}"))`;
    };
    const rotated = (mark: string) => `${base}zot: { hostname: zot.fixture.example.test, builderRotation: "${mark}" }\n`;
    const secret = (docs: any[]) => docs.find((d) => d.kind === "Secret" && d.metadata.name === "zot-builder");
    const auth = (s: any) => JSON.parse(s.stringData["config.json"]).auths["zot.fixture.example.test"].auth;

    it("keeps a held Secret that carries no mark while the value is unset, as every cell's does before its first rotation", () => {
      const s = secret(render(base, held()));
      expect(s.stringData).toMatchObject({ password: "held-password", htpasswd: heldHash });
      expect(auth(s)).toBe(b64("builder:held-password"));
      expect(s.metadata.annotations).toBeUndefined();
    });

    it("keeps the held password where its mark is the value, and mints another where the value changed", () => {
      const kept = secret(render(rotated("2026-11-18"), held("2026-11-18")));
      expect(kept.stringData).toMatchObject({ password: "held-password", htpasswd: heldHash });
      expect(kept.metadata.annotations).toEqual({ "afk.dev-squad.com/builder-rotation": "2026-11-18" });
      for (const docs of [render(rotated("2026-11-18"), held()), render(rotated("2026-12-01"), held("2026-11-18"))]) {
        const s = secret(docs);
        // Replaced in place, never removed: the same Secret, with a new password, its hash and the sign-in built from it.
        expect(s.stringData.password).toMatch(/^[A-Za-z0-9]{32}$/);
        expect(s.stringData.password).not.toBe("held-password");
        expect(s.stringData.htpasswd).toMatch(/^builder:\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/);
        expect(s.stringData.htpasswd).not.toBe(heldHash);
        expect(auth(s)).toBe(b64(`builder:${s.stringData.password}`));
      }
      expect(secret(render(rotated("2026-12-01"), held("2026-11-18"))).metadata.annotations).toEqual({ "afk.dev-squad.com/builder-rotation": "2026-12-01" });
    });

    it("carries the value from a cell's values file through the fence delivery's --lookup render", () => {
      const install = readFileSync(path.join(__dirname, "../deploy/cell/install.sh"), "utf8");
      // The delivery renders and installs afk-cell from the cell's values file, against the cluster.
      expect(install).toMatch(/GIVEN=\(-f "\$CELL\/\$CELL_VALUES"[^)]*--set part=cell/);
      expect(install).toContain('release afk-cell "$NS" "$TGZ" --lookup --version "$VERSION" --reset-values "${GIVEN[@]}"');
    });
  });

  it("runs a disk sidecar the agent reads with df, which mounts the volume read-only and listens on nothing", () => {
    const zot = render(base).find((d) => d.kind === "Deployment" && d.metadata.name === "zot");
    const disk = zot.spec.template.spec.containers.find((c: any) => c.name === "disk");
    expect(disk.volumeMounts).toEqual([{ name: "data", mountPath: "/var/lib/registry", readOnly: true }]);
    expect(disk.ports).toBeUndefined();
    expect(disk.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
  });
});
