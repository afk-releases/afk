/**
 * Agent images by hand (AFK-641; ADR 0061): list what was built. A hub's
 * release train builds afk's images and its cells the toolchains (AFK-2282).
 *
 *   npx tsx scripts/agent-images.mts list
 *
 * It opens whatever store HARNESS_DB names, as every script does.
 */
import { listImages } from "../src/lib/store/bound/images";

const [cmd, ...rest] = process.argv.slice(2);

async function main(): Promise<void> {
  if (cmd === "list") {
    for (const i of await listImages({ limit: 30 })) {
      console.log(`${i.createdAt}  ${i.kind.padEnd(9)} ${i.state.padEnd(11)} ${i.repository}${i.digest ? `@${i.digest}` : ""}  ${i.name}`);
    }
    return;
  }
  console.error("usage: agent-images.mts list");
  process.exitCode = 2;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
