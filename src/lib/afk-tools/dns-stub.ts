import { createSocket, type Socket } from "node:dgram";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afkHome } from "../repo-path";
import { ask, encodeResponse, norm, TYPES, type Rr, type Server } from "./dns-wire";
import type { DnsNet } from "./dns-wire";
import { standInsAllowed } from "./types";

/**
 * Nameservers in memory, for the integration tier's fixture and the suite
 * (AFK-1001): what `dns-check` asks where its resolver is `stub`. Each named
 * server is a real UDP socket on 127.0.0.1, answering on the wire as an
 * authoritative server does: the records of a zone it hosts, authoritative;
 * a referral (the child's NS, not authoritative) for a name under a zone it
 * delegates. So the check's own wire code is what is exercised.
 *
 * What they serve is `<AFK_HOME>/stub-dns/zones.json`, which the tier's seed
 * writes beside the fixture's Terraform, or what the suite sets:
 * `{ servers: { "<server name>": { zones: { "<zone>": [{ name, type, data }] } } } }`.
 */

export interface StubDns {
  servers: Record<string, { zones: Record<string, { name: string; type: string; data: string; ttl?: number }[]> }>;
}

interface Held {
  data: StubDns | null;
  sockets: Map<string, { socket: Socket; port: number }>;
}

const held = ((globalThis as unknown as { __afkDnsStub?: Held }).__afkDnsStub ??= { data: null, sockets: new Map() });

/** For the suite: what the stand-ins serve. */
export function setStubDns(data: StubDns | null): void {
  held.data = data;
}

function current(): StubDns {
  if (held.data) return held.data;
  try {
    return JSON.parse(readFileSync(path.join(/*turbopackIgnore: true*/ afkHome(), "stub-dns", "zones.json"), "utf8")) as StubDns;
  } catch {
    return { servers: {} };
  }
}

const within = (name: string, zone: string) => name === zone || name.endsWith(`.${zone}`);

/** How `server` answers `qname`/`qtype`, from what it serves now. */
export function answer(serverName: string, qname: string, qtype: string): { aa: boolean; rcode: number; answers: Rr[]; authority: Rr[] } {
  const server = current().servers[serverName];
  const name = norm(qname);
  const zones = Object.keys(server?.zones ?? {}).map(norm).filter((z) => within(name, z)).sort((a, b) => b.length - a.length);
  if (!server || !zones.length) return { aa: false, rcode: 5, answers: [], authority: [] };
  const zone = zones[0];
  const rrs = (server.zones[zone] ?? server.zones[`${zone}.`] ?? []).map((r) => ({ name: norm(r.name), type: r.type.toUpperCase() as Rr["type"], ttl: r.ttl ?? 300, data: r.data }));
  // A cut below the apex on the way to the name: a referral.
  const cut = rrs.filter((r) => r.type === "NS" && r.name !== zone && within(name, r.name)).sort((a, b) => b.name.length - a.name.length)[0];
  if (cut) return { aa: false, rcode: 0, answers: [], authority: rrs.filter((r) => r.type === "NS" && r.name === cut.name) };
  return { aa: true, rcode: 0, answers: rrs.filter((r) => r.name === name && r.type === qtype), authority: [] };
}

async function socketFor(serverName: string): Promise<Server> {
  const have = held.sockets.get(serverName);
  if (have) return { host: "127.0.0.1", port: have.port };
  const socket = createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
    try {
      // The question: its name and type, read straight from the packet.
      let at = 12;
      const labels: string[] = [];
      while (msg[at] !== 0) {
        labels.push(msg.subarray(at + 1, at + 1 + msg[at]).toString("latin1"));
        at += msg[at] + 1;
      }
      const qtype = msg.readUInt16BE(at + 1);
      const typeName = Object.entries(TYPES).find(([, v]) => v === qtype)?.[0] ?? "";
      const a = answer(serverName, labels.join("."), typeName);
      socket.send(encodeResponse(msg, { ...a, additional: [] }), rinfo.port, rinfo.address);
    } catch {
      // A malformed query gets no answer, as a real server's would.
    }
  });
  const port = await new Promise<number>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => resolve(socket.address().port));
  });
  socket.unref();
  held.sockets.set(serverName, { socket, port });
  return { host: "127.0.0.1", port };
}

/** The stand-ins as the check reaches them: only on the tier and in the suite. */
export async function stubNet(): Promise<DnsNet> {
  if (!standInsAllowed()) throw new Error("the stub resolver is the integration tier's stand-in, and this afk is not the tier");
  return {
    async parentServers(zone) {
      const parent = norm(zone).split(".").slice(1).join(".");
      return Object.entries(current().servers)
        .filter(([, s]) => Object.keys(s.zones).some((z) => norm(z) === parent))
        .map(([n]) => norm(n));
    },
    async addresses(name) {
      const known = Object.keys(current().servers).find((n) => norm(n) === norm(name));
      return known ? [await socketFor(known)] : [];
    },
    ask: (server, name, type) => ask(server, name, type, 2000),
  };
}
