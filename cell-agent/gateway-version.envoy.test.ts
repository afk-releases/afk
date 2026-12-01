import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, GENERATION_PORT, readGeneration, renderGateway, REVOKED_FILE, VERSION_SUFFIX, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { kiroEntries } from "../src/lib/gateway/orders.ts";

/*
 * AFK-11195: a Kiro sign-in slot's token is replaced in place, so a replica
 * still holding the token before has every file its config names and used
 * to read as serving the newest orders. The config `renderGateway` writes
 * runs as it is, with its ports and directories moved here, and the
 * generation listener counts the slot missing while the `.version` file
 * beside it holds another version than the orders', and not once the file
 * holds the orders' own, as kubelet's sync of the credentials Secret leaves it.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const REGION = "eu-central-1";
const MANAGEMENT = `management.${REGION}.kiro.dev`;
const RUNTIME = `runtime.${REGION}.kiro.dev`;
const SLOT = "c1-kiro-signin-slot";
const PROFILE = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDINSIGNIN";

let dir = "";
let envoy: ChildProcess | null = null;
let out = "";
afterAll(() => {
  envoy?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await what().catch(() => undefined);
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out; envoy said:\n${out.slice(-2000)}`);
    await sleep(250);
  }
}

describe.skipIf(!runnable)("a replica holding a sign-in slot's token before (AFK-11195)", () => {
  it("counts the slot missing on /generation until the version beside it is the orders'", { timeout: 120_000 }, async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-version-envoy-"));
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    const certs = path.join(dir, "certs");
    for (const d of [config, creds, certs]) mkdirSync(d);
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    for (const host of [MANAGEMENT, RUNTIME]) {
      ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", path.join(certs, `${certKey(host)}.key`), "-out", "leaf.csr", "-subj", `/CN=${host}`);
      writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\n`);
      ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", path.join(certs, `${certKey(host)}.crt`), "-days", "1", "-extfile", "san.ext");
    }
    const orders: GatewayOrders = {
      publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [],
      credentials: [{ key: SLOT, client: "c1", remoteKey: "cells/clients/c1/claude-accounts/acct-signin", property: "value", version: "0123456789abcdef" }],
      clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }], kiro: [{ account: "acct-signin", entries: kiroEntries(REGION, SLOT, PROFILE) }] }],
    };
    const r = renderGateway(orders, new Set([MANAGEMENT, RUNTIME]), new Set([SLOT]));
    // The token before, and its version: everything the config names is there.
    writeFileSync(path.join(creds, SLOT), "Bearer aoaFixtureOldAccessToken0123456789");
    writeFileSync(path.join(creds, `${SLOT}${VERSION_SUFFIX}`), "fedcba9876543210");
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = new Map<number, number>();
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.certificates, certs).replaceAll(GATEWAY.revoked, config));
      const walk = (o: any): void => {
        if (!o || typeof o !== "object") return;
        const p = o.socket_address?.port_value;
        if (p !== undefined) {
          if (!ports.has(p)) ports.set(p, base + ports.size);
          o.socket_address.port_value = ports.get(p);
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    const at = `http://127.0.0.1:${ports.get(GENERATION_PORT)}/generation`;
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(base), "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    const read = async () => readGeneration(await (await fetch(at)).text()) ?? undefined;

    // The version before: the newest generation, with the slot missing, so the agent reads the replica as on the orders before.
    expect(await until(read, 60_000)).toEqual({ generation: r.generation, missing: 1 });
    // No version file at all reads the same.
    rmSync(path.join(creds, `${SLOT}${VERSION_SUFFIX}`));
    expect(await read()).toEqual({ generation: r.generation, missing: 1 });
    // The new token and its version, swapped in as kubelet swaps a Secret volume's files: nothing missing.
    writeFileSync(path.join(creds, `${SLOT}.next`), "Bearer aoaFixtureNewAccessToken0123456789");
    renameSync(path.join(creds, `${SLOT}.next`), path.join(creds, SLOT));
    writeFileSync(path.join(creds, `${SLOT}${VERSION_SUFFIX}`), "0123456789abcdef");
    expect(await read()).toEqual({ generation: r.generation, missing: 0 });
  });
});
