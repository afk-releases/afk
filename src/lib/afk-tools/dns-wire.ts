import { createSocket } from "node:dgram";
import { Socket } from "node:net";

/**
 * DNS on the wire (RFC 1035), as much as `dns-check` needs (AFK-1001):
 * one question to one server, recursion off, and the answer and authority
 * sections read back. Node's resolver can't ask a named server without
 * recursion or show a referral, and the check is exactly those two things:
 * each authoritative nameserver asked directly, and the parent's referral.
 * The stand-in servers of the integration tier answer through the same
 * encoder (`dns-stub.ts`).
 */

export const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, SRV: 33, CAA: 257 } as const;
export type RecordType = keyof typeof TYPES;
const NAMES = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k])) as Record<number, RecordType>;

/** One resource record, its data as text: an address, a name, `10 mx.example`, a TXT's strings joined. */
export interface Rr {
  name: string;
  type: RecordType | `TYPE${number}`;
  ttl: number;
  data: string;
}

export interface Message {
  id: number;
  /** Authoritative answer. */
  aa: boolean;
  /** Truncated: ask again over TCP. */
  tc: boolean;
  rcode: number;
  answers: Rr[];
  authority: Rr[];
  additional: Rr[];
}

/** A name without its trailing dot, lower-cased: how every name is compared. */
export const norm = (name: string) => name.replace(/\.$/, "").toLowerCase();

function encodeName(name: string): Buffer {
  const labels = norm(name).split(".").filter(Boolean);
  return Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
}

function u16(n: number) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function u32(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** A query for one name and type, recursion not desired, with EDNS(0) asking for 4096-byte answers. */
export function encodeQuery(id: number, name: string, type: RecordType): Buffer {
  const header = Buffer.concat([u16(id), u16(0), u16(1), u16(0), u16(0), u16(1)]);
  const question = Buffer.concat([encodeName(name), u16(TYPES[type]), u16(1)]);
  const opt = Buffer.concat([Buffer.from([0]), u16(41), u16(4096), u32(0), u16(0)]);
  return Buffer.concat([header, question, opt]);
}

function encodeData(rr: Rr): Buffer {
  const parts = rr.data.trim().split(/\s+/);
  switch (rr.type) {
    case "A":
      return Buffer.from(rr.data.split(".").map(Number));
    case "AAAA": {
      const [head, tail] = rr.data.split("::");
      const h = head ? head.split(":") : [];
      const t = tail !== undefined && tail ? tail.split(":") : [];
      const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
      return Buffer.concat(groups.map((g) => u16(parseInt(g || "0", 16))));
    }
    case "NS":
    case "CNAME":
      return encodeName(rr.data);
    case "MX":
      return Buffer.concat([u16(Number(parts[0])), encodeName(parts[1] ?? "")]);
    case "SRV":
      return Buffer.concat([u16(Number(parts[0])), u16(Number(parts[1])), u16(Number(parts[2])), encodeName(parts[3] ?? "")]);
    case "TXT": {
      const bytes = Buffer.from(rr.data);
      const chunks: Buffer[] = [];
      for (let i = 0; i < bytes.length || i === 0; i += 255) {
        const c = bytes.subarray(i, i + 255);
        chunks.push(Buffer.from([c.length]), c);
        if (bytes.length === 0) break;
      }
      return Buffer.concat(chunks);
    }
    case "CAA": {
      const [flags, tag, ...value] = parts;
      const v = value.join(" ").replace(/^"(.*)"$/, "$1");
      return Buffer.concat([Buffer.from([Number(flags), Buffer.byteLength(tag)]), Buffer.from(tag), Buffer.from(v)]);
    }
    default:
      return Buffer.from(rr.data);
  }
}

function encodeRr(rr: Rr): Buffer {
  const data = encodeData(rr);
  const type = TYPES[rr.type as RecordType] ?? Number(String(rr.type).replace(/^TYPE/, ""));
  return Buffer.concat([encodeName(rr.name), u16(type), u16(1), u32(rr.ttl), u16(data.length), data]);
}

/** A response to `query` (the stand-in servers'): `aa` set where the server is authoritative for the answer. */
export function encodeResponse(query: Buffer, m: Omit<Message, "id" | "tc">): Buffer {
  const id = query.readUInt16BE(0);
  // Echo the question back: it ends 4 bytes past its name's terminating zero.
  let at = 12;
  while (query[at] !== 0) at += query[at] + 1;
  const question = query.subarray(12, at + 5);
  const flags = 0x8000 | (m.aa ? 0x0400 : 0) | (m.rcode & 0xf);
  const header = Buffer.concat([u16(id), u16(flags), u16(1), u16(m.answers.length), u16(m.authority.length), u16(m.additional.length)]);
  return Buffer.concat([header, question, ...m.answers.map(encodeRr), ...m.authority.map(encodeRr), ...m.additional.map(encodeRr)]);
}

/** A name at `at`, following compression pointers; and where the name ended in the message. */
function readName(buf: Buffer, at: number): { name: string; end: number } {
  const labels: string[] = [];
  let end = -1;
  for (let i = at, hops = 0; ; ) {
    if (i >= buf.length) throw new Error("a name runs past the message");
    const len = buf[i];
    if ((len & 0xc0) === 0xc0) {
      if (++hops > 64) throw new Error("a name's pointers loop");
      if (end === -1) end = i + 2;
      i = ((len & 0x3f) << 8) | buf[i + 1];
      continue;
    }
    if (len === 0) {
      if (end === -1) end = i + 1;
      break;
    }
    labels.push(buf.subarray(i + 1, i + 1 + len).toString("latin1"));
    i += len + 1;
  }
  return { name: labels.join(".").toLowerCase(), end };
}

function readData(buf: Buffer, type: number, at: number, len: number): string {
  const d = buf.subarray(at, at + len);
  switch (NAMES[type]) {
    case "A":
      return [...d].join(".");
    case "AAAA":
      return Array.from({ length: 8 }, (_, i) => d.readUInt16BE(i * 2).toString(16)).join(":");
    case "NS":
    case "CNAME":
      return readName(buf, at).name;
    case "MX":
      return `${d.readUInt16BE(0)} ${readName(buf, at + 2).name}`;
    case "SRV":
      return `${d.readUInt16BE(0)} ${d.readUInt16BE(2)} ${d.readUInt16BE(4)} ${readName(buf, at + 6).name}`;
    case "TXT": {
      const out: string[] = [];
      for (let i = 0; i < d.length; ) {
        out.push(d.subarray(i + 1, i + 1 + d[i]).toString("utf8"));
        i += d[i] + 1;
      }
      return out.join("");
    }
    case "CAA": {
      const tagLen = d[1];
      return `${d[0]} ${d.subarray(2, 2 + tagLen).toString("latin1")} "${d.subarray(2 + tagLen).toString("utf8")}"`;
    }
    case "SOA":
      return `${readName(buf, at).name}`;
    default:
      return d.toString("hex");
  }
}

export function decode(buf: Buffer): Message {
  if (buf.length < 12) throw new Error("a DNS message shorter than its header");
  const flags = buf.readUInt16BE(2);
  const counts = [buf.readUInt16BE(4), buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)];
  let at = 12;
  for (let i = 0; i < counts[0]; i++) at = readName(buf, at).end + 4;
  const section = (n: number): Rr[] => {
    const out: Rr[] = [];
    for (let i = 0; i < n; i++) {
      const { name, end } = readName(buf, at);
      const type = buf.readUInt16BE(end);
      const ttl = buf.readUInt32BE(end + 4);
      const len = buf.readUInt16BE(end + 8);
      if (type !== 41) out.push({ name, type: NAMES[type] ?? (`TYPE${type}` as const), ttl, data: readData(buf, type, end + 10, len) });
      at = end + 10 + len;
    }
    return out;
  };
  return {
    id: buf.readUInt16BE(0),
    aa: (flags & 0x0400) !== 0,
    tc: (flags & 0x0200) !== 0,
    rcode: flags & 0xf,
    answers: section(counts[1]),
    authority: section(counts[2]),
    additional: section(counts[3]),
  };
}

export interface Server {
  host: string;
  port: number;
}

function overUdp(server: Server, packet: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createSocket(server.host.includes(":") ? "udp6" : "udp4");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`${server.host} didn't answer within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    socket.on("message", (msg) => {
      if (msg.length >= 2 && msg.readUInt16BE(0) !== packet.readUInt16BE(0)) return;
      clearTimeout(timer);
      socket.close();
      resolve(msg);
    });
    socket.on("error", (e) => {
      clearTimeout(timer);
      socket.close();
      reject(e);
    });
    socket.send(packet, server.port, server.host);
  });
}

function overTcp(server: Server, packet: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    let got = Buffer.alloc(0);
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      reject(new Error(`${server.host} didn't answer over TCP within ${timeoutMs / 1000}s`));
    });
    socket.on("data", (d) => {
      got = Buffer.concat([got, d]);
      if (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) {
        socket.end();
        resolve(got.subarray(2, 2 + got.readUInt16BE(0)));
      }
    });
    socket.on("error", reject);
    socket.connect(server.port, server.host, () => socket.write(Buffer.concat([u16(packet.length), packet])));
  });
}

/** Ask `server` one question, recursion off; over TCP where the UDP answer was truncated. */
export async function ask(server: Server, name: string, type: RecordType, timeoutMs = 5000): Promise<Message> {
  const id = Math.floor(Math.random() * 0xffff);
  const packet = encodeQuery(id, name, type);
  const first = decode(await overUdp(server, packet, timeoutMs));
  if (!first.tc) return first;
  return decode(await overTcp(server, packet, timeoutMs));
}

/** How the check reaches DNS: the internet's, or the tier's stand-ins. */
export interface DnsNet {
  /** The servers (by name) of a zone's parent: the registry's, for a zone under a TLD. */
  parentServers(zone: string): Promise<string[]>;
  /** Where a nameserver answers. */
  addresses(name: string): Promise<Server[]>;
  ask(server: Server, name: string, type: RecordType): Promise<Message>;
}
