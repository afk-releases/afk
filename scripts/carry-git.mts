/**
 * afk's git remote, carried from the M5 to the hub at the switch (AFK-3357,
 * `src/lib/git-carry.ts`). Run once the M5's server has stopped behind its
 * moved mark (`scripts/switch-off-m5.mts`, AFK-3354), and the hub's store is
 * promoted, before any revive:
 *
 *   HARNESS_DB=<the M5 board's postgres:// URL> AFK_PG_PASSWORD_FILE=… \
 *     npx tsx scripts/carry-git.mts export \
 *   | kubectl --context <the hub's> -n afk exec -i deploy/afk-hub -- node seed/carry-git.mjs import
 *
 * `export` refuses until the M5's store holds the moved mark, then writes a
 * `git bundle --all` of every product repo that store lists as a frame on
 * stdout. It also names each evaluated or running delivery whose images are
 * pinned to the M5's Zot, to be re-evaluated on the hub: nothing in Zot is
 * carried. `import` runs beside the hub's server, on its HARNESS_DB and
 * AFK_HOME, and refuses unless that store holds the mark naming this hub. It
 * mirrors each repo the restored store has into the hub's GIT_ROOT, whole or
 * not at all, so a second run changes nothing. Both halves print counts and
 * repo names to stderr, and stdout carries only the frames. Exits 1 where a
 * half refused, a repo was refused, or the stream came short.
 */
import { parseArgs } from "node:util";

const HELP = `usage: carry-git export | carry-git import

export: on the M5, once it holds the moved mark, writes its bare repos to stdout as frames
import: beside the hub's server, mirrors the frames read from stdin into its git remote`;

const { positionals, values } = parseArgs({ allowPositionals: true, options: { help: { type: "boolean", short: "h" } } });
const [command] = positionals;
if (values.help || !command || !["export", "import"].includes(command)) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}
// A store in memory of its own would hold no mark and no product.
if (!/^(postgres(ql)?:\/\/|pglite:.)/.test(process.env.HARNESS_DB ?? "")) {
  console.error("carry-git: HARNESS_DB must name the board's store, a postgres:// URL");
  process.exit(2);
}
// stdout is the frames alone: whatever the store's modules log goes to stderr.
console.log = console.info = console.warn = console.error;

const carry = await import("../src/lib/git-carry");
const db = { ...(await import("../src/lib/store/bound/deliveries")), ...(await import("../src/lib/store/bound/moved-mark")), ...(await import("../src/lib/store/bound/products")) };
const { bareRepoPath, findRepo } = await import("../src/lib/git-remote");
const { GIT_ROOT, repoDirName } = await import("../src/lib/repo-path");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

try {
  const refusal = carry.carryRefusal(command as "export" | "import", await db.movedMark());
  if (refusal) {
    console.error(`carry-git: ✗ not carrying: ${refusal}`);
    process.exit(1);
  }
  const products = await db.listProducts();
  if (command === "export") {
    const repos = products.flatMap((p) => p.repos.map((r) => ({ slug: p.slug, repo: repoDirName(r.name), bare: bareRepoPath(p.slug, r.name) })));
    const write = (chunk: Buffer) =>
      new Promise<void>((resolve, reject) => process.stdout.write(chunk, (e) => (e ? reject(e) : resolve())));
    const out = await carry.exportRepos(repos, write);
    console.error(`carry-git: sent ${plural(out.sent, "repo")} of ${repos.length}, ${plural(out.refs, "ref")}, ${out.bytes} bytes`);
    for (const r of out.missing) console.error(`  no bare copy on the M5, so the hub makes its own: ${r}`);
    for (const r of out.empty) console.error(`  holds no ref, not sent: ${r}`);
    // Zot is not carried: a delivery pinned to the M5's Zot is evaluated again on the hub.
    const { ZOT_PULL_HOST } = await import("../src/lib/agent-images/build");
    const waiting = [...(await Promise.all(products.map((p) => db.evaluatedDeliveries(p.id)))).flat(), ...(await db.runningDeliveries())];
    const slugOf = new Map(products.map((p) => [p.id, p.slug]));
    const productOf = new Map(waiting.map((d) => [d.id, slugOf.get(d.productId) ?? d.productId]));
    const stale = carry.pinnedToOldZot(waiting, ZOT_PULL_HOST);
    if (stale.length) {
      console.error(`carry-git: ${plural(stale.length, "delivery pins", "deliveries pin")} images to the M5's Zot, which a hub can't read: evaluate each again on the hub`);
      for (const d of stale) console.error(`  ${productOf.get(d.id)}/${d.target} (${d.state}): delivery ${d.id}, ${plural(d.images, "image")}`);
    }
  } else {
    const bareOf = async (slug: string, repo: string) => {
      const found = findRepo(products, slug, repo);
      return found ? bareRepoPath(found.product.slug, found.repo.name) : null;
    };
    const out = await carry.importRepos(process.stdin, bareOf, `${GIT_ROOT}-carry`);
    for (const c of out.carried) console.error(`  ${c.changed ? "carried" : "already carried"} ${c.repo}: ${plural(c.refs, "ref")}, ${c.branches} under s/`);
    for (const r of out.refused) console.error(`  refused ${r.repo}: ${r.why}`);
    for (const r of out.unsent) console.error(`  not sent ${r.repo}: ${r.why}`);
    if (!out.complete) console.error("carry-git: the stream ended short; run the export again, since each repo carried is whole");
    const moved = out.carried.filter((c) => c.changed);
    const refs = out.carried.reduce((n, c) => n + c.refs, 0);
    const branches = out.carried.reduce((n, c) => n + c.branches, 0);
    console.error(
      `carry-git: ${out.complete && !out.refused.length ? "✓" : "✗"} carried ${plural(moved.length, "repo")}, ${plural(out.carried.length - moved.length, "already carried", "already carried")}, ${plural(refs, "ref")} in all, ${branches} under s/${out.refused.length ? `; ${plural(out.refused.length, "repo")} refused` : ""}`,
    );
    if (out.refused.length || !out.complete) process.exit(1);
  }
} catch (e) {
  console.error(`carry-git: ${(e as Error).message}`);
  process.exit(1);
}
process.exit(0);
