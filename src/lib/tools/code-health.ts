import { z } from "zod";
import { hotspotsOf, LANDINGS_DAYS, landingsByPath } from "../code-health/hotspots";
import { ANSWER_HOTSPOTS, codeLimitsNote, describeRead, hotspotLines, landedLine, lastWeek, MOST_LINES, type HotspotsPart, type LandedPart } from "../code-health/answer";
import type { Findings } from "../code-health/findings";
import { adoptsCodeHealth, codeHealthFactsOf, codeHealthTarget } from "../code-health/policies";
import type { Reading } from "../code-health/reading";
import type { CodeHealthLanded } from "../domain/code-health";
import type { Product, ProductRepo } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { defTool, type HarnessTool } from "../harness-tool";
import { landedWeek } from "../metrics-code-health-products";
import { codeHealthLandedBetween } from "../store/bound/code-health-readings";
import { codeHealthPolicyReadings } from "../store/bound/docs";
import { getProduct } from "../store/bound/products";

/**
 * `read_code_health` (AFK-10364, the code-health plan's R2): afk's
 * code-health reading of one of the session's own product's repos, at main
 * whole or a branch against its merge base, for the tech lead, the codebase
 * pass and explorations (`harness-mcp.ts`), never a Do or a Verify, whose
 * change the lander reads for them. It reads in a pod of its own in the
 * product's cell, as the lander's checks do. At main it also gives the
 * codebase pass's Code health look its two figures (AFK-10371): the share
 * of new or changed functions landed last week without a smell, as Metrics
 * sums it, and the files to split first, as the files list ranks them.
 */

export interface CodeHealthToolDeps {
  product(id: string): Promise<Product | null>;
  read(product: Product, repo: ProductRepo, branch: string | null): Promise<Reading>;
  /** Every product's landed landings' `code-health` runs in `[from, to)`. */
  landed(from: string, to: string): Promise<CodeHealthLanded[]>;
  /** The share the product's accepted Quality register targets, or null. */
  target(productId: string): Promise<number | null>;
  /** Each path's landings in the days before `at`, from the repo's bare at `head`. */
  landings(product: Product, repo: ProductRepo, head: string, at: Date): Promise<Map<string, number> | { failed: string }>;
  now(): Date;
}

const LIVE: CodeHealthToolDeps = {
  product: getProduct,
  read: async (product, repo, branch) => (await import("../code-health/repo")).codeHealthOf(product, repo, branch),
  landed: codeHealthLandedBetween,
  target: async (productId) => codeHealthFactsOf((await codeHealthPolicyReadings(adoptsCodeHealth, codeHealthTarget))[productId]).target,
  landings: (product, repo, head, at) => landingsByPath(bareRepoPath(product.slug, repo.name), head, at),
  now: () => new Date(),
};

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Last week's landed functions on the product, as Metrics sums them; why, where its records couldn't be read. */
async function landedPart(deps: CodeHealthToolDeps, productId: string, from: Date, to: Date): Promise<LandedPart> {
  try {
    const [rows, target] = await Promise.all([deps.landed(from.toISOString(), to.toISOString()), deps.target(productId)]);
    return { week: landedWeek(rows.filter((r) => r.productId === productId)), target };
  } catch (e) {
    return { failed: why(e) };
  }
}

/** The reading's hotspots under `path`, ranked by `hotspotsOf`; why, where the landings couldn't be read. */
async function hotspotsPart(deps: CodeHealthToolDeps, at: { product: Product; repo: ProductRepo; head: string; findings: Findings; path: string | null }): Promise<HotspotsPart> {
  try {
    const landings = await deps.landings(at.product, at.repo, at.head, deps.now());
    if ("failed" in landings) return landings;
    const under = <T extends { path: string }>(x: T) => at.path === null || x.path.startsWith(at.path);
    return hotspotsOf({ functions: at.findings.functions.filter(under), files: at.findings.files.filter(under) }, landings, ANSWER_HOTSPOTS);
  } catch (e) {
    return { failed: why(e) };
  }
}

/** What a reading of main adds after its head: the landed line, then the hotspots. */
async function mainParts(deps: CodeHealthToolDeps, at: { product: Product; repo: ProductRepo; head: string; findings: Findings; path: string | null }): Promise<string[]> {
  const { from, to } = lastWeek(deps.now());
  const [landed, hotspots] = await Promise.all([landedPart(deps, at.product.id, from, to), hotspotsPart(deps, at)]);
  return [landedLine(at.product.name, from, landed), ...hotspotLines(hotspots)];
}

export const READ_CODE_HEALTH_DESCRIPTION = `Read the code health of one of your product's repos, as afk's code-health reading measures it with lizard and afk's own measures, in a pod of its own in the product's cell, against the Code health limits afk decides (${codeLimitsNote()}). With no \`branch\`, it reads the repo at main whole: each function past a limit, and each file whose average complexity or large assertion blocks are, a file's lines at a time, the files with the most findings first; duplicated blocks are read only on a change, so none is listed. With \`branch\`, one on afk's remote such as \`s/AFK-12/split\`, it reads the files the branch changes at the branch's head against its merge base with main: a function's figure is listed where it is past its limit and the function is new (\`new\`) or was lower before (\`before → after\`), a file's average complexity likewise, a new file's lines and complexity, and the duplicated blocks the branch adds. A file in a language the reading doesn't measure is listed as not read, never as clean. At main, two parts follow the head: the share of new or changed functions landed in last week (Monday to Monday, as Metrics counts it) across the product's repos without a Code health smell, an explained one counted as a miss, beside the target the accepted Quality register's Code health row gives; then the files with a finding that changed in the last ${LANDINGS_DAYS} days, which the Code health files list holds, and the first ${ANSWER_HOTSPOTS} of them ranked by findings times landings, a landing being a distinct pair of the lander's \`Afk-Todo\` and \`Afk-Session\` trailers. Where either can't be read, its part says why and the reading stands. Generated, vendored and lock files are left out, as are documents, data and configuration. The answer's head counts the files and functions read; its lines are capped at \`most\` (${MOST_LINES} unless named), with \`and N more\` last. A whole-repo reading takes up to a few minutes.`;

/** The repo a call names, or the product's only one; why, where it names none the product has. */
function repoOf(product: Product, name: string | undefined): ProductRepo {
  const repo = name ? product.repos.find((r) => r.name === name) : product.repos.length === 1 ? product.repos[0] : undefined;
  if (repo) return repo;
  const why = name ? `${product.name} has no repo ${JSON.stringify(name)}` : `${product.name} has ${product.repos.length} repos, so name one`;
  throw new Error(`read_code_health: ${why}: ${product.repos.map((r) => r.name).join(", ")}`);
}

interface Args {
  repo?: string;
  branch?: string;
  path?: string;
  most?: number;
}

/** A call's arguments with what each means unnamed: main, every path, `MOST_LINES`. */
const settled = (a: Args) => ({ branch: a.branch ?? null, path: a.path ?? null, most: a.most ?? MOST_LINES });

async function answerOf(deps: CodeHealthToolDeps, productId: string, args: Args): Promise<string> {
  const product = await deps.product(productId);
  if (!product) throw new Error("read_code_health: this session's product is gone");
  const repo = repoOf(product, args.repo);
  const { branch, path, most } = settled(args);
  const reading = await deps.read(product, repo, branch);
  if ("failed" in reading) throw new Error(`read_code_health: ${reading.failed}`);
  const parts = branch === null ? await mainParts(deps, { product, repo, head: reading.head, findings: reading.findings, path }) : [];
  return describeRead(repo.name, branch, reading, { path, most, parts });
}

export function codeHealthTools(productId: string, deps: CodeHealthToolDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "read_code_health",
      READ_CODE_HEALTH_DESCRIPTION,
      {
        repo: z.string().min(1).max(64).optional().describe("The repo, as the briefing names it; the product's only repo unless named"),
        branch: z.string().min(1).max(200).optional().describe("A branch on afk's remote, read against its merge base with main; main whole unless named"),
        path: z.string().min(1).max(400).optional().describe("Only the lines of files under this path, such as `src/lib/`; the reading's head still counts every file"),
        most: z.number().int().min(1).max(2000).optional().describe(`The most lines the answer lists (${MOST_LINES})`),
      },
      (args) => answerOf(deps, productId, args),
    ),
  ];
}
