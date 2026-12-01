/**
 * What the install script prints in diff mode, read (AFK-8351): a leaf, so a
 * test that reads the script's output loads none of the delivery around it.
 * helm.ts re-exports every name here.
 */

/** One block of the script's diff-mode output. */
export interface InstallBlock {
  release: { name: string; namespace: string; chart: string; version: string | null } | null;
  serverSide: boolean;
  stream: string;
}

/** An image the hub's own Zot is to hold at a tag (`### afk-publish …`, AFK-638): afk's release, copied from the cell that built it. */
export interface Publish {
  image: string;
  digest: string;
  held: string | null;
}

/** A rollout restart the script makes once it has installed (`### afk-restart …`, AFK-3657), with what pauses while it does. */
export interface Restart {
  namespace: string;
  what: string;
  why: string;
}

/**
 * A live object the script deletes, since this version no longer installs it (`### afk-remove …`, AFK-6204):
 * `-` for a cluster-scoped one's namespace, and `Release/<name>` for a Helm release it uninstalls (AFK-4994).
 */
export interface Removal {
  namespace: string;
  what: string;
  why: string;
}

/**
 * A release whose revision Helm reuses holds other values than the script gives it (`### afk-values …`, AFK-7602):
 * the keys where they differ, never a value.
 */
export interface Reuse {
  namespace: string;
  release: string;
  revision: number;
  keys: string;
}

/**
 * Work an earlier run left undone, which this run finishes (`### afk-unfinished …`, AFK-9571): a claim of afk-pg's
 * still short of its Cluster's size, or its reconciliation left paused. Unlike a restart it is a line on its own, so
 * a delivery after a failed or killed grow still applies, where every object it renders matches the live one.
 */
export interface Unfinished {
  namespace: string;
  what: string;
  why: string;
}

/**
 * A claim a release's StatefulSet holds, grown by the script rather than by the release (`### afk-grow …`,
 * AFK-9854): OpenBao's raft disk, whose claim template the API server won't change in place, so the release's
 * block renders the live template and the grow is this line. `detail` names the claim and both sizes alone, which
 * staging's proof compares; `why` says the rest. A line on its own, as unfinished work is, so a grow alone applies.
 */
export interface Grow {
  namespace: string;
  what: string;
  detail: string;
  why: string;
}

/**
 * The diff mode's stdout as its blocks (`### afk-release …` / `### afk-manifest …`, see deploy/delivery.sh),
 * the namespaces it guards (`### afk-guard …`), the images it publishes (`### afk-publish …`)
 * what it restarts (`### afk-restart …`), what it removes (`### afk-remove …`), the values a reused release's revision
 * holds other than its own (`### afk-values …`), work an earlier run left undone (`### afk-unfinished …`),
 * a claim the script grows (`### afk-grow …`),
 * whether it has a check mode (`### afk-check`)
 * and whether the version takes the target down (`### afk-down`).
 */
export function parseInstallOutput(out: string): {
  blocks: InstallBlock[];
  guards: string[];
  publishes: Publish[];
  restarts: Restart[];
  removals: Removal[];
  reuses: Reuse[];
  unfinished: Unfinished[];
  grows: Grow[];
  check: boolean;
  down: boolean;
} {
  const blocks: InstallBlock[] = [];
  const guards: string[] = [];
  const publishes: Publish[] = [];
  const restarts: Restart[] = [];
  const removals: Removal[] = [];
  const reuses: Reuse[] = [];
  const unfinished: Unfinished[] = [];
  const grows: Grow[] = [];
  let check = false;
  let down = false;
  let current: { head: InstallBlock; lines: string[] } | null = null;
  const flush = () => {
    if (current) blocks.push({ ...current.head, stream: current.lines.join("\n") });
  };
  for (const line of out.split("\n")) {
    if (/^### afk-check\s*$/.test(line)) {
      check = true;
      continue;
    }
    if (/^### afk-down\s*$/.test(line)) {
      down = true;
      continue;
    }
    const guard = /^### afk-guard (\S+)\s*$/.exec(line);
    if (guard) {
      guards.push(guard[1]);
      continue;
    }
    const pub = /^### afk-publish (\S+:\S+) (sha256:[0-9a-f]{64}) (\S+)\s*$/.exec(line);
    if (pub) {
      publishes.push({ image: pub[1], digest: pub[2], held: pub[3] === "-" ? null : pub[3] });
      continue;
    }
    const restart = /^### afk-restart (\S+) (\S+) ?(.*?)\s*$/.exec(line);
    if (restart) {
      restarts.push({ namespace: restart[1], what: restart[2], why: restart[3] });
      continue;
    }
    const left = /^### afk-unfinished (\S+) (\S+) ?(.*?)\s*$/.exec(line);
    if (left) {
      unfinished.push({ namespace: left[1], what: left[2], why: left[3] });
      continue;
    }
    // Its detail runs to the first "; ", and its why after it.
    const grow = /^### afk-grow (\S+) (\S+) ?(.*?)\s*$/.exec(line);
    if (grow) {
      const cut = grow[3].indexOf("; ");
      grows.push({ namespace: grow[1], what: grow[2], detail: cut < 0 ? grow[3] : grow[3].slice(0, cut), why: cut < 0 ? "" : grow[3].slice(cut + 2) });
      continue;
    }
    const removal = /^### afk-remove (\S+) (\S+) ?(.*?)\s*$/.exec(line);
    if (removal) {
      removals.push({ namespace: removal[1], what: removal[2], why: removal[3] });
      continue;
    }
    const reuse = /^### afk-values (\S+) (\S+) (\d+) ?(.*?)\s*$/.exec(line);
    if (reuse) {
      reuses.push({ namespace: reuse[1], release: reuse[2], revision: Number(reuse[3]), keys: reuse[4] });
      continue;
    }
    const rel = /^### afk-release (\S+) (\S+) (\S+) (\S+)\s*$/.exec(line);
    const man = /^### afk-manifest (client|server-side)\s*$/.exec(line);
    if (rel || man) {
      flush();
      current = {
        head: rel
          ? { release: { name: rel[1], namespace: rel[2], chart: rel[3], version: rel[4] === "-" ? null : rel[4] }, serverSide: false, stream: "" }
          : { release: null, serverSide: man![1] === "server-side", stream: "" },
        lines: [],
      };
      continue;
    }
    if (current) current.lines.push(line);
    else if (line.trim()) throw new Error(`the install script printed something before its first block: ${line.slice(0, 200)}`);
  }
  flush();
  return { blocks, guards, publishes, restarts, removals, reuses, unfinished, grows, check, down };
}
