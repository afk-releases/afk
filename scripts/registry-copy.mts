/**
 * A released version of afk copied to an outside OCI registry (AFK-12419),
 * in a process of its own beside the server: seed/registry-copy.mjs in the
 * hub image, which src/lib/delivery/registry-copy.ts's evaluate, execute and
 * verify start through `runSpec` with `registryCopyCommand`. Nothing here
 * is run by hand.
 *
 * stdin: one line of JSON, `{mode, ...}`: `look` reads what the hub's Zot
 * holds of each item and what the registry holds at each tag; `copy`
 * copies each artefact and the version index; `verify` reads each tag back.
 * The hub's Zot is a kubeconfig file's path and a context as kubectl reads
 * them (`Side` in src/lib/delivery/zot-copy.ts), and the registry's token
 * comes on this stdin alone. The stdin stays open while the server waits;
 * its end means the server went, so the copy closes its port-forwards and
 * exits.
 *
 * stdout: a line of JSON for each line of the log (`{log}`), then `{done}`,
 * what the mode answers, or `{failed}`, why it stopped. Never a byte of
 * what it copies, nor the token.
 */
import { serveSpec } from "../src/lib/delivery/spec-child";
import type { Outside } from "../src/lib/delivery/registry-client";
import { lookOut, readBack, type LookItem } from "../src/lib/delivery/registry-look";
import { copyOut, type OutArtefact, type OutIndex } from "../src/lib/delivery/registry-push";
import type { Side } from "../src/lib/delivery/zot-copy";

const HELP = `usage: registry-copy < {"mode": "look" | "copy" | "verify", ...}

Copies a released version of afk from a hub's Zot to an outside OCI registry, by digest, through a kubectl
port-forward to the Zot and HTTPS to the registry. Started by afk's server, never by hand.`;

type Spec =
  | { mode: "look"; source: Side; outside: Outside; items: LookItem[]; tags: string[] }
  | { mode: "copy"; source: Side; outside: Outside; artefacts: OutArtefact[]; index: OutIndex | null }
  | { mode: "verify"; outside: Outside; expect: { to: string; tag: string; digest: string }[] };

serveSpec<Spec>({
  help: HELP,
  what: "the registry copy",
  done: "done",
  run: (spec, log) => (spec.mode === "look" ? lookOut({ ...spec, log }) : spec.mode === "copy" ? copyOut({ ...spec, log }) : readBack({ ...spec, log })),
});
