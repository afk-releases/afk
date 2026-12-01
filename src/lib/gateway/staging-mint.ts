import { request } from "node:https";

/**
 * The TokenRequest that mints staging's reader its token (AFK-7223), apart
 * from `staging-cluster.ts` so its test loads nothing but node:https.
 */

/** Who the bundle makes, as `staging-reader.yaml` names them. */
export const STAGING_READER = { namespace: "afk-stg-reader", serviceAccount: "afk-stg-reader" } as const;

/** The minter's kubeconfig, read whole. */
export interface Minter {
  server: string;
  host: string;
  port: number;
  ca: string;
  token: string;
}

/** The TokenRequest for the reader, checked against the cluster's own CA alone. */
export function tokenRequest(m: Minter, expirationSeconds: number): Promise<{ token: string; expiresAt: string }> {
  const body = JSON.stringify({ apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: { expirationSeconds } });
  const path = `/api/v1/namespaces/${STAGING_READER.namespace}/serviceaccounts/${STAGING_READER.serviceAccount}/token`;
  return new Promise((resolve, reject) => {
    const req = request(
      { host: m.host, port: m.port, path, method: "POST", ca: m.ca, timeout: 15_000, headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        // A cut answer raises no error on the request, and its timeout goes with the socket (AFK-8646).
        res.on("error", (e) => reject(new Error(`the cluster broke off its answer to the reader's TokenRequest: ${e.message}`)));
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          if (res.statusCode !== 201 && res.statusCode !== 200) return reject(new Error(`the cluster answered ${res.statusCode} to the reader's TokenRequest: ${text.slice(0, 300)}`));
          try {
            const status = (JSON.parse(text) as { status?: { token?: string; expirationTimestamp?: string } }).status;
            if (!status?.token || !status.expirationTimestamp) throw new Error("no token in its status");
            resolve({ token: status.token, expiresAt: status.expirationTimestamp });
          } catch (e) {
            reject(new Error(`the reader's TokenRequest answered no token: ${(e as Error).message}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("the cluster didn't answer the reader's TokenRequest within 15 s")));
    req.on("error", reject);
    req.end(body);
  });
}
