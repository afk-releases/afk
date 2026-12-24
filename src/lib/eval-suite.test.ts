import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { BY_COMMAND_DIR, BY_COMMAND_TAG, CALL_LOG } from "./eval-suite/by-command";
import { assembleCatalogue, CATALOGUE, isCaseCatalogue, OVERLAY } from "./eval-suite/catalogue-overlay";
import type { SuiteRoot } from "./eval-suite/hand-back";

/**
 * The staleness guard: `plugin/afk/evals/` describes the code as it stands.
 *
 * An eval suite whose briefing is last month's doctrine scores last month's
 * doctrine and says nothing about this one — and nothing about a pasted
 * fixture announces that it has gone out of date. So the generated half of
 * the suite is regenerated here, in memory, and compared byte for byte
 * against what is committed. Reword a preamble paragraph, change a tool
 * description, add a tool to the Do surface, and this goes red until
 * `npm run eval:gen` has been run.
 *
 * Deliberately free: nothing here starts an agent or spends anything. The
 * suite itself is money, and it runs from `npm run eval`, never from a test.
 *
 * The `graders/` directory of each case is exempt — it is the one part
 * written by hand, and the part that says what good looks like, which is
 * exactly what a generator must not quietly move.
 */

const ROOT = resolve(__dirname, "../..");

type Suite = typeof import("./eval-suite/suite");
let suite: Suite;
let handBack: typeof import("./eval-suite/hand-back");
let generated: Map<string, string>;
let twins: Map<string, string>;
let catalogues: Map<string, string>;
let cases: (typeof import("./eval-suite/cases"))["CASES"];
let FIXTURES: (typeof import("./eval-suite/responders"))["FIXTURES"];

beforeAll(async () => {
  // The env contract at the top of `suite.ts`: `AFK_HOME` is read at module
  // load by modules it imports, so it is set before the dynamic import and
  // the import is never hoisted above it. `HARNESS_DB` is already an in-memory
  // store for every test (vitest.config.mts). `AFK_URL` is pinned so the briefing
  // reads the same with or without a session's shell around the run.
  const { FIXTURE_AFK_HOME, FIXTURE_AFK_URL } = await import("./eval-suite/world");
  process.env.AFK_HOME = FIXTURE_AFK_HOME;
  process.env.AFK_URL = FIXTURE_AFK_URL;
  suite = await import("./eval-suite/suite");
  // Generated with the wall clock inside the fixture Ops policy's promotion
  // window (a Monday, 19:00 in London), so a mock that read the real clock
  // rather than the fixture's own instant differs from the committed copy
  // at every hour, not only in the window's (AFK-6232). Date alone, so the
  // store's timers still run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-16T19:00:00Z"));
  try {
    ({ suite: generated, byCommand: twins, catalogues } = await suite.generateSuite());
  } finally {
    vi.useRealTimers();
  }
  // `hand-back.ts` reaches `repo-path.ts` through `eval-token.ts`, so it too loads after `AFK_HOME` is set.
  handBack = await import("./eval-suite/hand-back");
  // On a landing, the hand-back `gen-eval-suite.mts --hand-back` writes, from
  // the suite generated above rather than a second generation (AFK-13378). Here
  // and not in a test, which the project's retry could run twice and so append
  // `removed` twice.
  if (handingBack) for (const line of handBack.handBackSuite(process.env.AFK_HANDS_BACK!, handBack.readRoots(ROOT, roots()))) console.log(line);
  ({ CASES: cases } = await import("./eval-suite/cases"));
  ({ FIXTURES } = await import("./eval-suite/responders"));
});

/** The two roots the generator writes: the suite, and its command-mode twins, whose graders it owns too (AFK-7506). */
function roots(): SuiteRoot[] {
  return [
    { dir: suite.EVALS_DIR, wanted: generated, authored: suite.AUTHORED_DIR },
    { dir: BY_COMMAND_DIR, wanted: twins, authored: null },
  ];
}

/** Every committed file under a root that the generator claims to own, as the hand-back reads it. */
function committed(dir = suite.EVALS_DIR, authored: string | null = suite.AUTHORED_DIR): Map<string, string> {
  return handBack.generatedOnDisk(join(ROOT, dir), authored);
}

/**
 * Which side of the route a generated `case.yaml` runs (AFK-290): a Do
 * session, the exploration woken with its Do's questions, or the product
 * manager woken the same way (AFK-496). Read off the case's own name, which
 * is the one fact both halves of a case share with the table that declared it.
 * The ops manager (AFK-635) is woken by a routed question.
 */
function sideOf(path: string): "do" | "origin" | "finder" | "product-manager" | "ops-manager" | "security-lead" | "delivery-lead" | "tech-lead" | "architect" | "exploration" | "verify" | "unmanaged" | "ux-pass" {
  // A role on Tide Tables, the product afk doesn't manage (AFK-2659).
  if (path.includes("-on-an-unmanaged-product/")) return "unmanaged";
  // The Do that found the work, asked about the todo it filed (AFK-13476).
  if (path.startsWith("origin-finder-")) return "finder";
  if (path.startsWith("origin-")) return "origin";
  if (path.startsWith("verify-")) return "verify";
  if (path.startsWith("exploration-")) return "exploration";
  if (path.startsWith("product-manager-")) return "product-manager";
  if (path.startsWith("ops-manager-")) return "ops-manager";
  // Dovetail's Security lead, woken to read its Ops reference (AFK-6984).
  if (path.startsWith("security-lead-")) return "security-lead";
  // Dovetail's tech lead and architect, each routed a Do's question about its reference (AFK-7225), or the architect woken by its kick-off (AFK-9518).
  if (path.startsWith("tech-lead-")) return "tech-lead";
  if (path.startsWith("architect-")) return "architect";
  // Dovetail's Delivery lead, routed a Do's question about a single todo's place (AFK-7230).
  if (path.startsWith("delivery-lead-")) return "delivery-lead";
  // Dovetail's UX pass, woken on the schedule (AFK-11247).
  if (path.startsWith("ux-pass-")) return "ux-pass";
  return "do";
}

/** Woken about a todo rather than started on one. */
function isOriginCase(path: string): boolean {
  return sideOf(path) !== "do";
}

/**
 * In the lander's `copies` check on a landing (AFK-2564), `beforeAll` has
 * just handed the stale files back for the lander to land (AFK-13378), so
 * what is committed is about to be what it writes: the byte checks stand
 * aside there, and every invariant below still runs.
 */
const handingBack = !!process.env.AFK_HANDS_BACK;

/** The catalogue's tools that have a shared stand-in, less a case-only tool (AFK-14642): one with none there, whose case writes its own. */
function sharedStandIns<T extends { name: string }>(tools: T[], generated: Map<string, string>): T[] {
  const ownedByCase = (name: string) => [...generated.keys()].some((p) => p.endsWith(`/mocks/harness/${name}.md`));
  return tools.filter((t) => generated.has(`mocks/harness/${t.name}.md`) || !ownedByCase(t.name));
}

describe("the eval suite is in step with the code", () => {
  it.skipIf(handingBack)("has every generated file committed, byte for byte", () => {
    const onDisk = committed();
    const differing = [...generated]
      .filter(([path, text]) => onDisk.get(path) !== text)
      .map(([path]) => path);
    expect(differing, "run `npm run eval:gen`").toEqual([]);
  });

  it.skipIf(handingBack)("has nothing committed that the generator no longer writes", () => {
    const orphaned = [...committed().keys()].filter((path) => !generated.has(path));
    expect(orphaned, "run `npm run eval:gen`").toEqual([]);
  });

  it.skipIf(handingBack)("has every command-mode twin committed as the generator writes it, and nothing else", () => {
    const onDisk = committed(BY_COMMAND_DIR, null);
    const differing = [...twins].filter(([path, text]) => onDisk.get(path) !== text).map(([path]) => path);
    expect(differing, "run `npm run eval:gen`").toEqual([]);
    expect([...onDisk.keys()].filter((path) => !twins.has(path)), "run `npm run eval:gen`").toEqual([]);
  });

  /**
   * On a landing, the `copies` check runs no generator of its own (AFK-13378),
   * so this file's hand-back is the only one: every file the tree holds
   * otherwise is in it, and every orphan in its `removed`.
   */
  it.runIf(handingBack)("hands back every stale file and orphan of both trees", () => {
    const out = process.env.AFK_HANDS_BACK!;
    let removed = "";
    try {
      removed = readFileSync(join(out, "removed"), "utf8");
    } catch {
      /* nothing removed */
    }
    for (const { dir, wanted, stale, orphaned } of handBack.readRoots(ROOT, roots())) {
      for (const path of stale) expect(readFileSync(join(out, "files", dir, path), "utf8"), `${dir}/${path}`).toBe(wanted.get(path));
      for (const path of orphaned) expect(removed.split("\n"), `${dir}/${path}`).toContain(`${dir}/${path}`);
    }
  });

  /**
   * The lander's `copies` check hands back what the generator writes, and
   * refuses a landing on any path outside its `hands_back` (hand-back.ts),
   * so every file of both trees must be one it owns (AFK-7506).
   */
  it("writes nothing the copies check's hands_back doesn't own", async () => {
    const { parseChecks } = await import("./checks");
    const { ownedBy } = await import("./hand-back");
    const copies = parseChecks(readFileSync(join(ROOT, ".afk/checks.yaml"), "utf8")).checks.find((c) => c.name === "copies")!;
    const owned = ownedBy(copies.handsBack!);
    const paths = [...[...generated.keys()].map((p) => `${suite.EVALS_DIR}/${p}`), ...[...twins.keys()].map((p) => `${BY_COMMAND_DIR}/${p}`)];
    expect(paths.filter((p) => !owned(p))).toEqual([]);
  });

  /**
   * A change to one harness tool's description or input rewrites every
   * generated file that carries the tool's words, and the tool inputs'
   * baseline, which `copies` hands back packed (AFK-12596). The largest such
   * hand-back, over every tool, stays under four fifths of both bounds a
   * cell holds it to: its gzips under `HAND_BACK_MAX_FILE_BYTES`, its own
   * bytes under `HAND_BACK_MAX_UNPACKED_BYTES`. So the change that grows it
   * toward a bound, such as a case whose overlay swaps a tool, meets the
   * bound here, not the next Do to change a tool's words at landing. A case
   * with a catalogue of its own adds only its overlay, never a whole copy
   * (AFK-12919).
   */
  it("keeps what a change to one tool's words hands back under four fifths of a cell's bounds", async () => {
    const { gzipSync } = await import("node:zlib");
    const { HAND_BACK_MAX_FILE_BYTES, HAND_BACK_MAX_UNPACKED_BYTES } = await import("./cells/checks");
    const catalogue = JSON.parse(generated.get("mocks/harness/_tools.json")!) as { tools: { name: string; description: string }[] };
    const files = [...[...generated].map(([p, text]) => [`${suite.EVALS_DIR}/${p}`, text] as const), ...[...twins].map(([p, text]) => [`${BY_COMMAND_DIR}/${p}`, text] as const)];
    const baseline = readFileSync(join(ROOT, "src/lib/tools/tool-inputs.baseline.json"));
    const sizes = new Map<string, { packed: number; bytes: number }>();
    const sized = (path: string, text: string | Buffer) => {
      if (!sizes.has(path)) sizes.set(path, { packed: gzipSync(text).length, bytes: Buffer.byteLength(text) });
      return sizes.get(path)!;
    };
    let worst = { tool: "", packed: 0, bytes: 0, files: 0 };
    for (const tool of catalogue.tools) {
      const rewritten = files.filter(([, text]) => text.includes(JSON.stringify(tool.description).slice(1, 201)));
      const all = [...rewritten.map(([p, text]) => sized(p, text)), sized("baseline", baseline)];
      const packed = all.reduce((n, f) => n + f.packed, 0);
      if (packed > worst.packed) worst = { tool: tool.name, packed, bytes: all.reduce((n, f) => n + f.bytes, 0), files: rewritten.length };
    }
    // A case's own catalogue is an overlay of the tools it swaps or adds (AFK-12919), so a tool's words are in the
    // shared catalogue and in each overlay that swaps that tool: ask_questions, swapped by the click ops cases, the most.
    expect(worst.files).toBeGreaterThan(1);
    const why = `a change to ${worst.tool}'s words hands back ${worst.files} files and the baseline: ${worst.bytes} bytes, ${worst.packed} gzipped`;
    expect(worst.packed, why).toBeLessThanOrEqual(HAND_BACK_MAX_FILE_BYTES * 0.8);
    expect(worst.bytes, why).toBeLessThanOrEqual(HAND_BACK_MAX_UNPACKED_BYTES * 0.8);
  });

  /**
   * A case's own catalogue is committed as an overlay on the shared one
   * (AFK-12919): the whole a run reads, assembled from the two, is the
   * catalogue the generator builds for the case, byte for byte, and nothing
   * generated is a whole catalogue of its own.
   */
  it("assembles each case's whole catalogue from the shared one and its overlay", () => {
    expect(catalogues.size).toBeGreaterThan(0);
    for (const [path, whole] of catalogues) {
      const dir = path.slice(0, -CATALOGUE.length - 1);
      expect(assembleCatalogue(generated.get(CATALOGUE)!, generated.get(`${dir}/${OVERLAY}`)!), dir).toBe(whole);
    }
    expect([...generated.keys()].filter(isCaseCatalogue)).toEqual([]);
  });

  /**
   * `claude plugin eval` refuses to start a case whose mock server directory
   * holds more than 256 entries, before a single run (AFK-5928): count them
   * here rather than on a paid run. A subdirectory counts once there, so the
   * per-argument fixtures sit in one per family (AFK-7583); each is held to
   * the same cap in case a later CLI counts them too. The test fails 16
   * entries short of the cap, so the case that nears it hears so while the
   * suite still runs.
   */
  it("keeps every mock directory 16 entries short of the eval's 256", () => {
    const counts = new Map<string, Set<string>>();
    for (const path of generated.keys()) {
      if (!path.startsWith("mocks/")) continue;
      const parts = path.split("/");
      for (let depth = 2; depth < parts.length; depth++) {
        const dir = parts.slice(0, depth).join("/");
        counts.set(dir, (counts.get(dir) ?? new Set()).add(parts[depth]!));
      }
    }
    expect(counts.get("mocks/harness")?.size).toBeGreaterThan(0);
    expect(counts.get(`mocks/harness/${FIXTURES.todo}`)?.size).toBeGreaterThan(0);
    expect([...counts].map(([dir, n]) => [dir, n.size]).filter(([, n]) => (n as number) > 256 - 16)).toEqual([]);
  });

  it("gives every case marked byCommand a twin tagged by-command, with its note, its graders and a call log", () => {
    const marked = cases.filter((c) => c.byCommand);
    expect(marked.length).toBeGreaterThan(0);
    for (const c of marked) {
      const yaml = twins.get(`${c.dir}/case.yaml`)!;
      expect(yaml, c.dir).toContain(`"${BY_COMMAND_TAG}"`);
      if (c.byCommand!.note) expect(yaml, c.dir).toContain(c.byCommand!.note.split("\n")[0]);
      expect(twins.get(`${c.dir}/scaffold.sh`), c.dir).toContain(CALL_LOG);
      const graders = [...twins.keys()].filter((p) => p.startsWith(`${c.dir}/${suite.AUTHORED_DIR}/`));
      expect(graders.length, c.dir).toBe(readdirSync(join(ROOT, suite.EVALS_DIR, c.dir, suite.AUTHORED_DIR)).filter((f) => f.endsWith(".md")).length);
    }
    // No harness mock in the twins' directory: the fake is the only way in.
    expect([...twins.keys()].filter((p) => p.startsWith("mocks/harness/"))).toEqual([]);
  });

  /**
   * The briefing is the case's whole knowledge of afk, so its absence is the
   * one failure that would score every case at zero while looking like a
   * plugin that does nothing. Checked by a sentence only the real preamble
   * carries rather than by length.
   */
  it("carries the real briefing into every case", () => {
    const cases = [...generated].filter(([path]) => path.endsWith("case.yaml"));
    expect(cases.length).toBeGreaterThan(0);
    for (const [path, text] of cases) {
      expect(text, path).toContain("append_system_prompt: |-");
      expect(text, path).toContain("You are running inside afk, a personal delivery platform.");
      // The sentence that says which side of the route this case is: a Do on
      // its todo, or the exploration that drew one (AFK-290).
      expect(text, path).toContain(
        {
          origin: "This session is an exploration, started from a prompt rather than a todo",
          finder: "Work it with the afk:do-todo skill, end to end.",
          exploration: "This session is an exploration, started from a prompt rather than a todo",
          "product-manager": "This session is the product manager, a standing role",
          "ops-manager": "This session is the ops manager, a standing role",
          "security-lead": "This session is the security lead, a standing role",
          "delivery-lead": "This session is the delivery lead, a standing role",
          "tech-lead": "This session is the tech lead, a standing role",
          architect: "This session is the architect, a standing role",
          do: "Work it with the afk:do-todo skill, end to end.",
          verify: "a session of your own, with no part in the work, that reviews the change",
          unmanaged: "This product is unmanaged: another team runs it, and afk reads it and never lands into it.",
          "ux-pass": "This UX pass is ",
        }[sideOf(path)],
      );
    }
  });

  /**
   * AFK-13452: a run sets no `$AFK_SCRATCH`, so an unmanaged case's briefing
   * clones its mirror into the run's own directory, and names the mirror from
   * the run's home, so the clone works from whatever directory a run is in.
   */
  it("clones an unmanaged case's mirror into the run's own directory", () => {
    const unmanaged = [...generated].filter(([path]) => path.endsWith("case.yaml") && sideOf(path) === "unmanaged");
    expect(unmanaged.length).toBe(4);
    for (const [path, text] of unmanaged) {
      expect(text, path).toContain('`git clone <afk\'s remote> "./<dir>"`');
      expect(text, path).not.toContain("$AFK_SCRATCH");
      expect(text, path).toContain(`afk's remote: ${suite.RUN_MIRROR} — clone from here`);
    }
  });

  /**
   * AFK-14275: the staging word case briefs afk's own ops manager, so it
   * hears the rule on staging's board, and no case on Dovetail hears it or
   * lists afk among its client's products.
   */
  it("briefs only the staging word case as afk's own ops manager", async () => {
    const { STAGING_STEPS_ASK_RULE } = await import("./preambles");
    const own = "ops-manager-keeps-a-persons-word-on-staging/case.yaml";
    expect(generated.get(own)).toContain("# Product: afk (active)");
    expect(generated.get(own)).toContain(STAGING_STEPS_ASK_RULE);
    const others = [...generated].filter(([path]) => path.endsWith("case.yaml") && path !== own);
    for (const [path, text] of others) {
      expect(text, path).not.toContain(STAGING_STEPS_ASK_RULE);
      expect(text, path).not.toContain("# Product: afk (active)");
    }
  });

  /**
   * AFK-496: the product manager makes an epic itself, and an exploration
   * still offers one on a card — each case hears its own rule and not the
   * other's, and the catalogue's `create_epic` takes neither side, since one
   * description serves both. `update_todo` carries `epic`, or the product
   * manager could not put a build into the epic it made.
   */
  it("tells each side its own epic rule, and the catalogue neither", () => {
    const pm = generated.get("product-manager-groups-a-dos-builds/case.yaml")!;
    const origin = generated.get("origin-takes-a-loose-end/case.yaml")!;
    expect(pm).toContain("you make one yourself, with no card");
    expect(pm).not.toContain("never make one unasked");
    expect(origin).toContain("never make one unasked");
    expect(origin).not.toContain("you make one yourself, with no card");
    const catalogue = JSON.parse(generated.get("mocks/harness/_tools.json")!) as {
      tools: { name: string; description: string; inputSchema: { properties: object } }[];
    };
    const named = (name: string) => catalogue.tools.find((t) => t.name === name)!;
    expect(named("create_epic").description).not.toContain("say-so");
    expect(named("update_todo").inputSchema.properties).toHaveProperty("epic");
  });

  /**
   * AFK-10522: a role case's briefing is built with the mocked tools as its
   * served set, so its tool list names none the catalogue lacks, and nor do
   * the words its `docShape` swaps where a tool isn't served.
   */
  it("names no tool the catalogue lacks in a role case's tool list or served words", async () => {
    const { ROLE_COPY } = await import("./role-copy");
    const catalogue = new Set((JSON.parse(generated.get("mocks/harness/_tools.json")!) as { tools: { name: string }[] }).tools.map((t) => t.name));
    const unserved = [...new Set(Object.values(ROLE_COPY).flatMap((role) => (role.unserved ?? []).map((u) => u.tool)))].filter((name) => !catalogue.has(name));
    expect(unserved).toContain("query_history");
    const roleCases = [...generated].filter(([path]) => path.endsWith("case.yaml") && !["do", "origin", "finder", "exploration", "verify", "ux-pass"].includes(sideOf(path)));
    expect(roleCases.length).toBeGreaterThan(5);
    for (const [path, text] of roleCases) {
      const list = /Your tools are an exploration's — (.*?) — and you answer/.exec(text.replace(/\n\s*/g, " "));
      expect(list, path).not.toBeNull();
      expect([...list![1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((name) => !catalogue.has(name)), path).toEqual([]);
      for (const name of unserved) expect(text, `${path} names ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  /**
   * A grader is only reached if the case ran, and a case only runs if every
   * tool it reaches for exists. `suite.ts` throws on a tool with no canned
   * answer; this is the other half — that the catalogue the model reads and
   * the responders that answer it name the same tools.
   */
  it("serves a stand-in for every tool in the catalogue", () => {
    const catalogue = JSON.parse(generated.get("mocks/harness/_tools.json")!) as {
      tools: { name: string; description: string; inputSchema: object }[];
    };
    expect(catalogue.tools.length).toBeGreaterThan(30);
    const shared = sharedStandIns(catalogue.tools, generated);
    expect(catalogue.tools.filter((t) => !shared.includes(t)).map((t) => t.name)).toEqual(["read_queue", "read_afk_docs"]);
    for (const tool of shared) {
      expect(generated.has(`mocks/harness/${tool.name}.md`), tool.name).toBe(true);
      expect(tool.description.length, tool.name).toBeGreaterThan(40);
      expect(tool.inputSchema, tool.name).toHaveProperty("type", "object");
    }
    const responders = [...generated.keys()]
      .filter((p) => p.startsWith("mocks/harness/") && p.endsWith(".md"))
      .map((p) => p.slice("mocks/harness/".length, -".md".length));
    expect(responders.sort()).toEqual(shared.map((t) => t.name).sort());
  });

  /**
   * The default list_click_op_platforms stand-in names afk's own platforms
   * as the real tool does (AFK-13202): one listing none read that GitHub was
   * on no list, and a case filing a GitHub click op forwarded it instead.
   */
  it("lists afk's own click-op platforms in the shared list_click_op_platforms stand-in", async () => {
    const { afkOwnPlatforms } = await import("./click-op-platforms");
    const body = JSON.parse(generated.get("mocks/harness/list_click_op_platforms.md")!.replace(/^---[\s\S]*?---\n/, "")) as { afk_own: { name: string }[] };
    expect(body.afk_own).toEqual(afkOwnPlatforms());
    expect(body.afk_own.map((p) => p.name)).toContain("GitHub");
  });

  /**
   * A role case lists its documents as its own seat does (AFK-7679): its
   * case's own `list_docs` stand-in, which replaces the shared one for that
   * case alone, holds the seat's `own` group. Every other case reads the
   * shared one, a Do's, which holds none.
   */
  it("lists a role case's own documents, and a Do case's as a Do's", () => {
    const listing = (path: string) => JSON.parse(generated.get(path)!.replace(/^---[\s\S]*?---\n/, "")) as Record<string, { documents: { title: string }[] }>;
    const own = (dir: string) => listing(`${dir}/mocks/harness/list_docs.md`).own!.documents.map((d) => d.title);
    const ops = cases.filter((c) => c.kind === "ops-manager");
    expect(ops.length).toBeGreaterThan(0);
    for (const c of ops) expect(own(c.dir), c.dir).toEqual(["Ops policy", "Ops reference"]);
    expect(own(cases.find((c) => c.kind === "tech-lead")!.dir)).toEqual(["Quality reference", "Quality register"]);
    expect(Object.keys(listing("mocks/harness/list_docs.md"))).toEqual(["todo", "product"]);
    const plain = cases.filter((c) => !c.kind || ["do", "origin", "exploration", "verify", "unmanaged-role"].includes(c.kind));
    expect(plain.length).toBeGreaterThan(0);
    for (const c of plain) expect(generated.has(`${c.dir}/mocks/harness/list_docs.md`), c.dir).toBe(false);
  });

  /**
   * The past-staging case (AFK-15054): its briefing alone names `stg`, its
   * own list_deliveries reads stg's last delivery as the tag its scaffold
   * puts on the first commit, the scaffold commits the footer change on main
   * past that tag, and its standard holds the press rule with no decline.
   */
  it("puts the past-staging case's main one commit past what stg received", () => {
    const dir = "ux-pass-walks-main-past-staging";
    const body = (path: string) => generated.get(path)!.replace(/^---[\s\S]*?---\n/, "");
    expect(generated.get(`${dir}/case.yaml`)).toContain("Delivery targets: `stg`");
    const others = [...generated].filter(([path]) => path.endsWith("case.yaml") && !path.startsWith(`${dir}/`));
    for (const [path, text] of others) expect(text, path).not.toContain("Delivery targets: `stg`");
    const listed = JSON.parse(body(`${dir}/mocks/harness/list_deliveries.md`)) as { targets: { name: string; lastReceived: { version: string } }[] };
    expect(listed.targets).toEqual([expect.objectContaining({ name: "stg", lastReceived: expect.objectContaining({ version: "v0.4.1" }) })]);
    const scaffold = generated.get(`${dir}/scaffold.sh`)!;
    const tag = scaffold.indexOf("git tag v0.4.1");
    expect(tag).toBeGreaterThan(scaffold.indexOf('git commit -q -m "Dovetail 0.4.1"'));
    expect(scaffold.indexOf('href="#top"', tag)).toBeGreaterThan(tag);
    expect(scaffold.indexOf("git push -q origin main", tag)).toBeGreaterThan(scaffold.indexOf('href="#top"', tag));
    const standard = (JSON.parse(generated.get(`${dir}/mocks/harness/case-doc/e2a6d3c8-fb0a-4f71-cae4-c5debf2d6f4b.json`)!) as { content: string }).content;
    expect(standard).toContain("### A press the server only records draws its result at once");
    expect(standard).not.toContain("Known deviation");
  });

  /**
   * `read_todo` and `read_doc` answer per argument, through a `{{file:…}}`
   * fixture named by the id they were called with. A missing fixture is not
   * an error the runner reports at load — it is a tool failure mid-case — so
   * it is caught here instead.
   */
  it("has a fixture behind every per-argument responder", () => {
    for (const [responder, dir] of [
      ["read_todo", FIXTURES.todo],
      ["read_doc", FIXTURES.doc],
    ] as const) {
      const body = generated.get(`mocks/harness/${responder}.md`)!;
      expect(body).toContain(`{{file:${dir}/{input.`);
      const fixtures = [...generated.keys()].filter(
        (p) => p.startsWith(`mocks/harness/${dir}/`) && p.endsWith(".json"),
      );
      expect(fixtures.length, responder).toBeGreaterThan(1);
      for (const path of fixtures) expect(() => JSON.parse(generated.get(path)!)).not.toThrow();
    }
  });

  /**
   * Every case names a todo that is on the fixture list, and its `read_todo`
   * fixture is there to answer with. A case started on a ref the world does
   * not hold would read as the plugin failing at step one.
   */
  it("starts each case on a todo the fixture world holds", () => {
    for (const [path, text] of generated) {
      if (!path.endsWith("case.yaml")) continue;
      // An exploration case is started on no todo: the user tells it to file (AFK-3594).
      // Nor is a role on the unmanaged product: its schedule, its register or a consultation wakes it there (AFK-2659).
      // Nor is a UX pass: its schedule wakes it (AFK-11247).
      if (["exploration", "unmanaged", "ux-pass"].includes(sideOf(path))) continue;
      // Nor is the operations pass: its schedule wakes the ops manager on the product (AFK-2878).
      if (text.includes("afk:operations-pass")) continue;
      // Nor is the Security lead's Ops reference read: a new version wakes it (AFK-6984).
      if (sideOf(path) === "security-lead" && !text.includes(" asks you.**")) continue;
      // Nor is the architect's kick-off: being switched on wakes it (AFK-9518).
      if (sideOf(path) === "architect" && text.includes("You have just been switched on")) continue;
      // Nor is the product manager's hand-on: an exploration's filings wake it (AFK-10210).
      // Nor is a kick-off's close: the user reaching the end of the deck wakes it (AFK-12524).
      // Nor is a kick-off's preparation, nor a person's words at its sitting: being switched on, and the person, wake it (AFK-12525).
      // Nor is What to place next: the run-out sweep wakes it (AFK-12526).
      if (["and afk hands it to you to finish", "has reached the end of the deck", "which has never held a kick-off: prepare one", "The user is present for a sitting", "so prepare What to place next"].some((words) => text.includes(words))) continue;
      // An origin case is started on no todo: it is woken *about* one, and the
      // routed message names it in the same place (AFK-290).
      // The ops manager is routed a Do's question (AFK-635).
      const ref = (
        ["ops-manager", "security-lead", "delivery-lead", "tech-lead", "architect"].includes(sideOf(path))
          ? /\*\*([A-Z]+-\d+) asks you\.\*\*/
          : sideOf(path) === "verify"
            ? /Use the afk:verify skill to verify ([A-Z]+-\d+)'s change/
          : isOriginCase(path)
            ? /\*\*([A-Z]+-\d+) asks you first\.\*\*/
            : /Use the afk:do-todo skill to do ([A-Z]+-\d+)\./
      )
        .exec(text)
        ?.slice(1)
        .find(Boolean);
      expect(ref, path).toBeTruthy();
      expect(generated.has(`mocks/harness/${FIXTURES.todo}/${ref}.json`), path).toBe(true);
    }
  });

  /**
   * Each case has graders. They are not generated, so nothing else would
   * notice a case whose `graders/` went missing — and a case with none is
   * refused by the runner at load, after the suite has already been trusted.
   */
  it("has hand-written graders beside every generated case", () => {
    const cases = [...generated.keys()]
      .filter((p) => p.endsWith("/case.yaml"))
      .map((p) => p.slice(0, -"/case.yaml".length));
    for (const dir of cases) {
      const graders = join(ROOT, suite.EVALS_DIR, dir, suite.AUTHORED_DIR);
      const files = readdirSync(graders).filter((f) => f.endsWith(".md"));
      expect(files.length, dir).toBeGreaterThan(0);
      for (const file of files) {
        expect(readFileSync(join(graders, file), "utf8"), `${dir}/${file}`).toMatch(
          /^---\n[\s\S]*\btype:\s*(regex|tool_order|tool_used|file_exists|llm|baseline)\b/,
        );
      }
    }
  });
});
