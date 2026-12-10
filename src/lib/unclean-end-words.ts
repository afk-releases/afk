import type { InboxItem } from "./domain/activity";
import { exitWords } from "./exit-note";
import { LOCAL_SAMPLE_NODE } from "./node-disk-words";
import { endsWithin, uncleanEndsKept, uncleanEndsListed, UNCLEAN_MS, type KeptEnd, type UncleanEndsKept } from "./server-readings";
import type { PodTerminated } from "./store/server-readings";

/**
 * The words of the Admins' item for afk's server restarting in its pod
 * (AFK-10712), which the Inbox lists while `uncleanEndsListed` says so. A
 * hub with one server writes no stop mark (AFK-10272), so the item counts
 * every restart inside a pod, whatever ended it: it says restart, never
 * crash. Where the process before the last restart left a note as it exited
 * (`exit-note.ts`, AFK-13589), the item says why: a lost lease, or a stop
 * that couldn't finish. Where the server runs on the local sample's node, the item names
 * the sample's own `kubectl` context, as the node disk's item does.
 */

const gb = (bytes: number | null) => (bytes === null ? null : `${(bytes / 2 ** 30).toFixed(2)} GB`);
const at = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/** How to read each container's restarts and last exit code, on the local sample or on any other hub. */
function exitCodeWords(sample: boolean, pod: string): string {
  const columns = "-o custom-columns=POD:.metadata.name,RESTARTS:.status.containerStatuses[*].restartCount,EXIT:.status.containerStatuses[*].lastState.terminated.exitCode";
  const kubectl = sample ? "kubectl --context kind-afk-local -n afk" : "kubectl -n <the hub's namespace>";
  const read = `\`${kubectl} get pods ${columns}\``;
  return `The container's last exit code says what ended it, until the pod is replaced: ${read} lists each container's restart count and last exit code (pod ${pod} here). 139 is a segfault, 137 a kill at the memory limit (OOMKilled), and 1 a leader that lost its lease or a crash. \`${kubectl} describe pod ${pod}\` shows the same under Last State.`;
}

/** What the restarted server read of the last exit in its pod (AFK-6322): kept, so it reads after the pod is replaced. */
function terminatedWords(t: PodTerminated): string {
  const code = t.exitCode === null ? "an exit code it couldn't read" : `exit code ${t.exitCode}`;
  const why = [t.reason ? `Kubernetes's reason ${t.reason}` : null, t.signal !== null ? `signal ${t.signal}` : null].filter(Boolean).join(" and ");
  const when = t.finishedAt ? ` at ${t.finishedAt.slice(0, 19).replace("T", " ")} UTC` : "";
  return `The container ended${when} with ${code}${why ? `, ${why}` : ""}. 139 is a segfault, 137 a kill at the memory limit (OOMKilled), and 1 a crash or a leader that lost the lease.`;
}

/** The last end's exit where the restarted server read it (AFK-6322), or how to read it while the pod stands. */
const lastExitWords = (last: KeptEnd, sample: boolean) => (last.terminated ? terminatedWords(last.terminated) : exitCodeWords(sample, last.pod));

/** The Inbox's item for the Admins while the server's restarts are listed; null otherwise. */
export function uncleanEndAlert(k: UncleanEndsKept | null = uncleanEndsKept(), now: Date = new Date()): InboxItem | null {
  if (!k || !uncleanEndsListed(k, now)) return null;
  const ends = endsWithin(k, now);
  const last = ends.at(-1)!;
  const n = ends.length;
  const restarted = `afk's server restarted ${times(n)} in the last hour`;
  const memory = [
    last.cgBytes !== null ? `a working set of ${gb(last.cgBytes)}${last.cgMax ? ` of its ${gb(last.cgMax)} limit` : ""}` : null,
    k.heap ? `a heap of ${gb(k.heap.bytes)} of ${gb(k.heap.limit)}` : null,
  ].filter(Boolean);
  const leaves = new Date(Date.parse(last.foundAt) + UNCLEAN_MS).toISOString();
  return {
    key: "alert:unclean-end",
    kind: "alert",
    ref: null,
    title: restarted,
    product: null,
    client: null,
    from: { lead: "afk", trail: null },
    subject: `Server restarted ${times(n)}`,
    snippet: `The last at ${at(last.foundAt)}.`,
    count: 1,
    at: ends[0].foundAt,
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: {
      id: "unclean-end",
      body: [
        `${restarted}, inside its pod ${last.pod}: the last restart at ${at(last.foundAt)}. While each restart runs, the board answers 503.`,
        `The process before the last restart last wrote its readings at ${at(last.lastAt)}${memory.length ? `, with ${memory.join(" and ")}` : ""}.`,
        ...(last.exitNote ? [`It left a note as it exited at ${at(last.exitNote.at)}: ${exitWords(last.exitNote)}.`] : []),
        lastExitWords(last, k.node === LOCAL_SAMPLE_NODE),
        `This leaves the Inbox an hour after the last restart, at ${at(leaves)}, unless another comes.`,
      ],
    },
  };
}
