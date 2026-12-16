import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where a session's runner (runner/runner.mts) loads the Agent SDK from: the
 * checkout it sits in. A dev checkout has it in `node_modules`; a release is
 * Next's standalone output, which keeps a server external under
 * `.next/node_modules` with a hash on its name, where no bare import finds it.
 * Only where neither holds it, where Node's own resolution from the runner (`resolve`, its
 * `import.meta.resolve`) finds it: where the checkout's node_modules is a
 * kept copy linked from a read-only image, as in a cell's check pod
 * (AFK-13785), Next's tracing leaves the standalone output's links to it
 * dangling, and only that walk up to the checkout's node_modules finds the
 * SDK (AFK-14330). `found` is the first holding `sdk.mjs`, or null.
 */
export function sdkDir(root: string, resolve: () => string): { found: string | null; candidates: string[] } {
  const candidates = [path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk"), ...hashedExternals(root)];
  const found = candidates.find(holdsSdk);
  if (found) return { found, candidates };
  try {
    candidates.push(path.dirname(fileURLToPath(resolve())));
  } catch {
    // Nothing resolves it from the runner: the candidates above are all there is.
  }
  return { found: candidates.find(holdsSdk) ?? null, candidates };
}

/** A release's SDK, kept as a server external under `.next/node_modules` with a hash on its name. */
function hashedExternals(root: string): string[] {
  const externals = path.join(root, ".next", "node_modules", "@anthropic-ai");
  if (!existsSync(externals)) return [];
  return readdirSync(externals).filter((name) => name.startsWith("claude-agent-sdk-")).map((name) => path.join(externals, name));
}

/** Whether a directory holds the SDK's entry. */
function holdsSdk(dir: string): boolean {
  return existsSync(path.join(dir, "sdk.mjs"));
}
