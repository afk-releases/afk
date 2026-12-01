// A toolchain build's way out of its cell (AFK-1457): what the builder does
// with the proxies and the CA its pod is given, where the cell runs an egress
// gateway. Its own reads (Features, a tag's digest) take the proxy from its
// env, its pod's forwarder on loopback; the fenced BuildKit's RUN steps,
// which reach nothing else outside the cell, are handed the agent's step
// forwarder (`AFK_STEP_PROXY`, AFK-10183) as BuildKit's predefined proxy
// args, through the docker config, never on argv (AFK-1531). Neither holds
// the run's gateway token. A guardrail file (`.afk/guardrails.yaml`),
// apart from the build itself.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The builder's environment, or the part of it these read. */
type Env = Record<string, string | undefined>;

/**
 * The build's docker config: its sign-in and, where its cell runs a gateway
 * (AFK-1457), the steps' proxy docker's CLI hands every build as the
 * predefined `HTTP(S)_PROXY` args, its own and the devcontainer CLI's alike,
 * so its step credential is in a file of the builder's alone and never on a
 * command line (AFK-1531). That is how a RUN step on the fenced BuildKit,
 * which reaches nothing else outside the cell, gets out: through the agent's
 * step forwarder, which puts this build's token on what it sends the gateway
 * (AFK-10183). BuildKit keeps those args out of the cache key and the image's
 * history.
 */
export function dockerConfig(signIn: Record<string, unknown>, env: Env): Record<string, unknown> {
  // An agent from before AFK-10183 names no steps' proxy, and hands the build its token in HTTPS_PROXY.
  const steps = env.AFK_STEP_PROXY ?? env.HTTPS_PROXY;
  if (!steps) return signIn;
  return { ...signIn, proxies: { default: { httpProxy: steps, httpsProxy: steps, noProxy: env.NO_PROXY ?? "" } } };
}

/**
 * A line for the build's log with every credential taken out (AFK-1531): a
 * URL's password, and a gateway token or a step credential (AFK-10183)
 * wherever it stands. The log is the hub's to keep, in the image's record.
 */
export function redacted(line: string): string {
  return line.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*):[^\s/@]*@/gi, "$1:***@").replace(/\b(afkgw[12]|afkst1)\.[A-Za-z0-9._-]+/g, "$1.***");
}

/**
 * Where the build leaves through the gateway (AFK-1457): the gateway's CA
 * (`AFK_GATEWAY_CA`, public) and the system's bundle with it, at the paths
 * its env names, so its inspected hosts verify for git, Go and Node alike.
 */
export function trustGateway(env: Env): void {
  const extra = env.NODE_EXTRA_CA_CERTS;
  const bundle = env.SSL_CERT_FILE;
  if (!env.HTTPS_PROXY || !extra || !bundle) return;
  const ca = env.AFK_GATEWAY_CA?.trim() ?? "";
  const system = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"].find((f) => existsSync(f));
  mkdirSync(path.dirname(extra), { recursive: true });
  mkdirSync(path.dirname(bundle), { recursive: true });
  writeFileSync(extra, ca ? `${ca}\n` : "");
  writeFileSync(bundle, `${system ? readFileSync(system, "utf8") : ""}\n${ca}\n`);
}
