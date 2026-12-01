import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import { kubeAt, type Kube } from "./agent.mts";
import { onFreePorts, PortTaken } from "./free-ports.fixture.ts";

/**
 * A real kube-apiserver on loopback, over an etcd of its own, with the
 * Sandbox CRDs the cell installs (AFK-7448): what the `kube` check's tests
 * drive the agent's own client against. Its binaries and agent-sandbox's
 * manifest are the ones scripts/kube-api.sh fetched under $AFK_KUBE_API,
 * in the directory of this machine's architecture.
 * Where they aren't there, or the server doesn't come up, it throws: the
 * check fails rather than skips.
 */
export interface KubeApi {
  kube: Kube;
  /** The same server as whoever `token` authenticates (AFK-8937): a service account's, from a TokenRequest. */
  as(token: string): Kube;
  /** What the server printed, for a failure's message. */
  log(): string;
  stop(): Promise<void>;
}

const TOKEN = "kube-api-fixture-token";
const READY_MS = 60_000;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function startKubeApi(under = process.env.AFK_KUBE_API): Promise<KubeApi> {
  if (!under) throw new Error("AFK_KUBE_API names no directory: run scripts/kube-api.sh <dir> and set it to that directory");
  const bin = path.join(under, process.arch === "arm64" ? "arm64" : "amd64");
  for (const f of ["etcd", "kube-apiserver", "sandbox-with-extensions.yaml"]) {
    if (!existsSync(path.join(bin, f))) throw new Error(`${path.join(bin, f)} is missing: scripts/kube-api.sh ${under} fetches it`);
  }
  return onFreePorts(3, (ports) => startOn(bin, ports));
}

/**
 * One try at the servers on `ports`, in a directory and with children of its own: etcd's data directory keeps the
 * peer URL it first started with, so a try never reuses another's. Where etcd or kube-apiserver ends on its own bind
 * failure on one of the ports, the try stops what it started and throws `PortTaken`, and `startKubeApi` picks again
 * (AFK-10378).
 */
async function startOn(bin: string, [client, peer, secure]: number[]): Promise<KubeApi> {
  const dir = mkdtempSync(path.join(tmpdir(), "kube-api-"));
  const output: string[] = [];
  const children: ChildProcess[] = [];
  // Each child's own words too, and whether its output has closed, so a bind failure is read from the child that
  // ended on it rather than from both.
  const own = new Map<ChildProcess, { said: string; closed: boolean }>();
  const run = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    const mine = { said: "", closed: false };
    own.set(child, mine);
    child.once("close", () => (mine.closed = true));
    const keep = (b: Buffer) => {
      output.push(b.toString());
      if (output.length > 400) output.splice(0, output.length - 400);
      mine.said = (mine.said + b.toString()).slice(-8000);
    };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    children.push(child);
    return child;
  };
  // A case's server holds nothing it must hand back, so each process is
  // killed rather than waited out through a graceful shutdown (AFK-10174),
  // and its exit is still awaited, so none outlives the file. One still
  // running past the bound is thrown, once the directory is gone.
  const stop = async () => {
    const outlived: string[] = [];
    for (const c of children.reverse()) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      const gone = new Promise((done) => c.once("exit", done));
      c.kill("SIGKILL");
      if ((await Promise.race([gone.then(() => true), sleep(10_000).then(() => false)])) === false) outlived.push(path.basename(c.spawnfile));
    }
    rmSync(dir, { recursive: true, force: true });
    if (outlived.length) throw new Error(`${outlived.join(" and ")} still ran 10 s after SIGKILL`);
  };
  try {
    const etcd = run(path.join(bin, "etcd"), [
      "--data-dir", path.join(dir, "etcd"),
      "--listen-client-urls", `http://127.0.0.1:${client}`,
      "--advertise-client-urls", `http://127.0.0.1:${client}`,
      "--listen-peer-urls", `http://127.0.0.1:${peer}`,
      "--initial-advertise-peer-urls", `http://127.0.0.1:${peer}`,
      "--initial-cluster", `default=http://127.0.0.1:${peer}`,
      "--log-level", "warn",
    ]);
    // The service account signing key the API server insists on, made here and gone with the directory.
    const sa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    writeFileSync(path.join(dir, "sa.key"), sa, { mode: 0o600 });
    writeFileSync(path.join(dir, "tokens.csv"), `${TOKEN},kube-api-fixture,kube-api-fixture,system:masters\n`, { mode: 0o600 });
    const certs = path.join(dir, "certs");
    const api = run(path.join(bin, "kube-apiserver"), [
      `--etcd-servers=http://127.0.0.1:${client}`,
      "--bind-address=127.0.0.1",
      `--secure-port=${secure}`,
      `--cert-dir=${certs}`,
      "--service-account-issuer=https://kubernetes.default.svc",
      `--service-account-key-file=${path.join(dir, "sa.key")}`,
      `--service-account-signing-key-file=${path.join(dir, "sa.key")}`,
      `--token-auth-file=${path.join(dir, "tokens.csv")}`,
      "--authorization-mode=RBAC",
      // As a cell's cluster does, so a privileged pod meets admission's rules rather than the server's flag (AFK-8137).
      "--allow-privileged=true",
      "--service-cluster-ip-range=10.0.0.0/24",
      // No controller manager runs, so nothing would make a namespace's default service account.
      "--disable-admission-plugins=ServiceAccount",
    ]);
    // The API server signs its own serving certificate into certs/ as it starts.
    const crt = path.join(certs, "apiserver.crt");
    let kube: Kube | null = null;
    // A child's bind failure on one of its ports, as etcd and kube-apiserver both word it (AFK-10378).
    const taken = (said: string) => [client, peer, secure].some((p) => said.includes(`listen tcp 127.0.0.1:${p}: bind: address already in use`));
    for (const until = Date.now() + READY_MS; !kube; await sleep(250)) {
      for (const [name, child] of [["etcd", etcd], ["kube-apiserver", api]] as const) {
        const mine = own.get(child)!;
        if (!mine.closed) continue;
        if (taken(mine.said)) throw new PortTaken(mine.said);
        throw new Error(`${name} exited ${child.exitCode ?? child.signalCode}`);
      }
      if (Date.now() > until) throw new Error(`kube-apiserver wasn't ready in ${READY_MS / 1000}s`);
      if (!existsSync(crt)) continue;
      const k = kubeAt({ host: "127.0.0.1", port: String(secure), ca: readFileSync(crt), token: () => TOKEN });
      if ((await k.text("/readyz").catch(() => "")) === "ok") kube = k;
    }
    // The CRDs alone: the controller isn't run, so nothing acts on a Sandbox but the API server.
    const crds = parseAllDocuments(readFileSync(path.join(bin, "sandbox-with-extensions.yaml"), "utf8"))
      .map((d) => d.toJS() as Record<string, any>)
      .filter((d) => d?.kind === "CustomResourceDefinition");
    if (crds.length === 0) throw new Error("agent-sandbox's manifest holds no CRD");
    const at = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions";
    for (const crd of crds) await kube.create(at, crd);
    for (const crd of crds) {
      for (const until = Date.now() + READY_MS; ; await sleep(250)) {
        const read = await kube.get(`${at}/${crd.metadata.name}`);
        if (read?.status?.conditions?.some((c: any) => c.type === "Established" && c.status === "True")) break;
        if (Date.now() > until) throw new Error(`${crd.metadata.name} wasn't established in ${READY_MS / 1000}s`);
      }
    }
    // Established isn't served: the API server finds a new resource through an
    // informer that can lag it, answering 404, and builds its storage and watch
    // cache on the first request, answering a LIST 429 until that is ready
    // (AFK-8140). So every served version of each must answer a LIST before a
    // case starts, and the line it prints shows on every run how long that took.
    // They are listed at once, through a client of the fixture's own that
    // waits out a 429 for 100 ms rather than the agent's 1 s (AFK-10174),
    // so a 429 counted here is one past its five tries. The clients a case
    // drives keep the agent's own tries.
    const waited = { 429: 0, 404: 0 };
    const from = Date.now();
    const lister = kubeAt({ host: "127.0.0.1", port: String(secure), ca: readFileSync(crt), token: () => TOKEN }, { fewestMs: 100, longestMs: 100 });
    const lists = crds.flatMap((crd) =>
      crd.spec.versions.filter((v: any) => v.served).map((v: any) => `/apis/${crd.spec.group}/${v.name}/${crd.spec.names.plural}`),
    );
    await Promise.all(
      lists.map(async (list: string) => {
        for (const until = Date.now() + READY_MS; ; await sleep(100)) {
          const status = await lister.get(list).then(
            (r) => (r === null ? 404 : 200),
            (e: Error) => Number(/: (\d{3})\b/.exec(e.message.slice(`GET ${list}`.length))?.[1] ?? 0) || Promise.reject(e),
          );
          if (status === 200) break;
          if (status !== 429 && status !== 404) throw new Error(`GET ${list}: ${status}`);
          waited[status]++;
          if (Date.now() > until) throw new Error(`GET ${list} still answered ${status} after ${READY_MS / 1000}s`);
        }
      }),
    );
    console.log(`kube-api: Sandbox storage answered after ${waited[429]} of 429 and ${waited[404]} of 404 (${((Date.now() - from) / 1000).toFixed(1)} s)`);
    const as = (token: string) => kubeAt({ host: "127.0.0.1", port: String(secure), ca: readFileSync(crt), token: () => token });
    return { kube, as, log: () => output.join("").slice(-4000), stop };
  } catch (e) {
    const said = output.join("").slice(-2000);
    // The start's own error is the one thrown, whatever the stop meets.
    await stop().catch(() => {});
    if (e instanceof PortTaken) throw e;
    throw new Error(`${(e as Error).message}${said ? `\n${said}` : ""}`);
  }
}
