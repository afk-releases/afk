/**
 * A release's copy from one Zot to another, by digest (AFK-2146), in a
 * process of its own beside the server (AFK-9501): seed/release-copy.mjs in
 * the hub image, which `copyRelease` in src/lib/delivery/release-copy.ts
 * starts for a full copy's images and a rehearsal hub's release. Nothing
 * here is run by hand.
 *
 * stdin: one line of JSON, `{entries, source, target}`, each side a
 * kubeconfig file's path and a context as kubectl reads them (`Side` in
 * src/lib/delivery/zot-copy.ts). The stdin stays open while the server
 * waits; its end means the server went, so the copy closes its
 * port-forwards and exits.
 *
 * stdout: a line of JSON for each line of the copy's log (`{log}`), then
 * `{copied}`, the entries it copied, or `{failed}`, why it stopped. Never a
 * byte of what it copies, nor a credential.
 */
import { serveSpec } from "../src/lib/delivery/spec-child";
import { copyRelease, type ReleaseEntry, type Side } from "../src/lib/delivery/zot-copy";

const HELP = `usage: release-copy < {"entries": [...], "source": {...}, "target": {...}}

Copies each entry the target's Zot doesn't hold at its tag from the source's Zot, by digest,
through a kubectl port-forward to each. Started by afk's server, never by hand.`;

serveSpec<{ entries: ReleaseEntry[]; source: Side; target: Side }>({ help: HELP, what: "the release copy", done: "copied", run: (spec, log) => copyRelease({ ...spec, log }) });
