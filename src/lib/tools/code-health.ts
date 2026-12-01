import { z } from "zod";
import { codeLimitsNote, describeRead, MOST_LINES } from "../code-health/answer";
import type { Reading } from "../code-health/reading";
import type { Product, ProductRepo } from "../domain/products";
import { defTool, type HarnessTool } from "../harness-tool";
import { getProduct } from "../store/bound/products";

/**
 * `read_code_health` (AFK-10364, the code-health plan's R2): afk's
 * code-health reading of one of the session's own product's repos, at main
 * whole or a branch against its merge base, for the tech lead, the codebase
 * pass and explorations (`harness-mcp.ts`), never a Do or a Verify, whose
 * change the lander reads for them. It reads in a pod of its own in the
 * product's cell, as the lander's checks do.
 */

export interface CodeHealthToolDeps {
  product(id: string): Promise<Product | null>;
  read(product: Product, repo: ProductRepo, branch: string | null): Promise<Reading>;
}

const LIVE: CodeHealthToolDeps = {
  product: getProduct,
  read: async (product, repo, branch) => (await import("../code-health/repo")).codeHealthOf(product, repo, branch),
};

export const READ_CODE_HEALTH_DESCRIPTION = `Read the code health of one of your product's repos, as afk's code-health reading measures it with lizard and afk's own measures, in a pod of its own in the product's cell, against the Code health limits afk decides (${codeLimitsNote()}). With no \`branch\`, it reads the repo at main whole: each function past a limit, and each file whose average complexity or large assertion blocks are, a file's lines at a time, the files with the most findings first; duplicated blocks are read only on a change, so none is listed. With \`branch\`, one on afk's remote such as \`s/AFK-12/split\`, it reads the files the branch changes at the branch's head against its merge base with main: a function's figure is listed where it is past its limit and the function is new (\`new\`) or was lower before (\`before → after\`), a file's average complexity likewise, a new file's lines and complexity, and the duplicated blocks the branch adds. A file in a language the reading doesn't measure is listed as not read, never as clean. Generated, vendored and lock files are left out, as are documents, data and configuration. The answer's head counts the files and functions read; its lines are capped at \`most\` (${MOST_LINES} unless named), with \`and N more\` last. A whole-repo reading takes up to a few minutes.`;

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
      async ({ repo: name, branch, path, most }) => {
        const product = await deps.product(productId);
        if (!product) throw new Error("read_code_health: this session's product is gone");
        const repo = name ? product.repos.find((r) => r.name === name) : product.repos.length === 1 ? product.repos[0] : undefined;
        if (!repo) throw new Error(`read_code_health: ${name ? `${product.name} has no repo ${JSON.stringify(name)}` : `${product.name} has ${product.repos.length} repos, so name one`}: ${product.repos.map((r) => r.name).join(", ")}`);
        const reading = await deps.read(product, repo, branch ?? null);
        if ("failed" in reading) throw new Error(`read_code_health: ${reading.failed}`);
        return describeRead(repo.name, branch ?? null, reading, { path: path ?? null, most: most ?? MOST_LINES });
      },
    ),
  ];
}
