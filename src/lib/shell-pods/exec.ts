import { kubeEndpoint } from "../cells/kube";

/**
 * One Kubernetes exec into a shell pod (AFK-1124): the API server's
 * websocket, carrying stdin, stdout and stderr in channels, one leading byte
 * each (0, 1 and 2), and the command's end as a Status on channel 3. No tty:
 * the shells' ptys are the pod agent's, and this stream only carries
 * `shell-wire.ts`'s frames to it.
 *
 * It goes through the API server, and so through the kubelet, never the pod
 * network: the shell pod listens on nothing, and a NetworkPolicy refuses it
 * every connection in.
 */
export interface Exec {
  /**
   * One stdin message. `done` hears once it has gone to the socket, or why it
   * couldn't, so a sender of many waits on each before the next (AFK-7572).
   */
  write(data: Buffer, done?: (error?: Error) => void): void;
  onData(cb: (data: Buffer) => void): void;
  /** Once, when the stream ends: why, where it failed, and what the command said on stderr. */
  onClose(cb: (end: { error: string | null; stderr: string }) => void): void;
  close(): void;
}

export type ExecFn = (namespace: string, pod: string, command: string[]) => Promise<Exec>;

let override: ExecFn | null = null;

/** For tests: stand exec on a fake; null restores the cluster's. */
export function setExecForTests(fn: ExecFn | null): void {
  override = fn;
}

export async function execInPod(namespace: string, pod: string, command: string[]): Promise<Exec> {
  return await (override ?? clusterExec)(namespace, pod, command);
}

const clusterExec: ExecFn = async (namespace, pod, command) => {
  const { default: WebSocket } = await import("ws");
  const endpoint = kubeEndpoint();
  const query = new URLSearchParams({ container: "shell", stdin: "true", stdout: "true", stderr: "true" });
  for (const c of command) query.append("command", c);
  const url = `${endpoint.base.replace(/^http/, "ws")}/api/v1/namespaces/${namespace}/pods/${pod}/exec?${query}`;
  const ws = new WebSocket(url, ["v4.channel.k8s.io"], {
    headers: endpoint.headers(),
    ca: endpoint.ca(),
    perMessageDeflate: false,
  });
  const data: ((d: Buffer) => void)[] = [];
  const closed: ((end: { error: string | null; stderr: string }) => void)[] = [];
  let stderr = "";
  let error: string | null = null;
  let ended = false;
  const finish = (why: string | null) => {
    if (ended) return;
    ended = true;
    for (const cb of closed) cb({ error: error ?? why, stderr });
  };
  ws.on("message", (raw: Buffer, isBinary: boolean) => {
    const frame = isBinary ? raw : Buffer.from(raw);
    if (frame.length === 0) return;
    const channel = frame[0];
    const body = frame.subarray(1);
    if (channel === 1) for (const cb of data) cb(Buffer.from(body));
    else if (channel === 2) stderr = (stderr + body.toString("utf8")).slice(-4000);
    else if (channel === 3 && body.length > 0) {
      try {
        const status = JSON.parse(body.toString("utf8")) as { status?: string; message?: string };
        if (status.status && status.status !== "Success") error = status.message ?? status.status;
      } catch {
        error = body.toString("utf8");
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`the cluster refused an exec into ${pod}: ${res.statusCode}`));
    });
    ws.once("error", reject);
  });
  ws.on("close", () => finish(null));
  ws.on("error", (e) => finish(e.message));
  return {
    write(d, done) {
      if (ws.readyState !== ws.OPEN) {
        done?.(new Error("the exec has closed"));
        return;
      }
      const message = Buffer.allocUnsafe(d.length + 1);
      message[0] = 0;
      d.copy(message, 1);
      ws.send(message, done ? (e) => done(e ?? undefined) : undefined);
    },
    onData(cb) {
      data.push(cb);
    },
    onClose(cb) {
      if (ended) cb({ error, stderr });
      else closed.push(cb);
    },
    close() {
      ws.close();
    },
  };
};
