import { promises as dnsPromises } from "node:dns";
import { z } from "zod";
import type { TerraformTargetSpec } from "../domain/releases";
import { stateResources, type StateAttributes } from "../delivery/terraform";
import { ask, norm, type RecordType, type Server } from "./dns-wire";
import { stubNet } from "./dns-stub";
import { standInsAllowed, type AfkResult, type AfkRun, type AfkTool } from "./types";
import type { DnsNet } from "./dns-wire";
export type { DnsNet } from "./dns-wire";

/**
 * `dns-check` (AFK-1001, from a client's infrastructure review): every DNS record in code,
 * checked at every authoritative nameserver, and each zone's delegation at
 * its registry. The records in code are what the step's Terraform applied:
 * read from the workspace's state, where only the DNS resources' names,
 * types and values are kept and the rest of the state (which holds
 * secrets) is dropped on afk's server. Route 53 and Azure DNS to start.
 *
 * - **The delegation**: the parent zone's servers (the registry's) are asked
 *   for the zone's NS, recursion off, and their referral must name exactly
 *   the zone's nameservers.
 * - **Each record**: each of the zone's nameservers is asked for it,
 *   recursion off, and must answer authoritatively with exactly the values
 *   in code.
 */

export interface Want {
  zone: string;
  name: string;
  type: RecordType;
  values: string[];
}

export interface Zone {
  name: string;
  nameservers: string[];
  /** How the zone's records name it: Route 53's zone id, Azure's zone name. */
  key: string;
}

const AZURE_TYPES: Record<string, RecordType> = {
  azurerm_dns_a_record: "A",
  azurerm_dns_aaaa_record: "AAAA",
  azurerm_dns_cname_record: "CNAME",
  azurerm_dns_mx_record: "MX",
  azurerm_dns_ns_record: "NS",
  azurerm_dns_txt_record: "TXT",
  azurerm_dns_srv_record: "SRV",
  azurerm_dns_caa_record: "CAA",
};

export const DNS_RESOURCE = (type: string) => type === "aws_route53_zone" || type === "aws_route53_record" || type === "azurerm_dns_zone" || type in AZURE_TYPES;

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

/** A name as compared, the root as `.`. */
const name = (n: string) => norm(n) || ".";

/** A value as compared: names without their trailing dot and lower-cased; a TXT's quoted strings joined. */
export function canon(type: RecordType, value: string): string {
  const v = value.trim();
  switch (type) {
    case "TXT":
      return /^".*"$/.test(v) ? [...v.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, "$1")).join("") : v;
    case "NS":
    case "CNAME":
      return name(v);
    case "MX":
    case "SRV": {
      // The target is the last field, and the root (a null MX's `.`) may come back as nothing at all.
      const fields = type === "MX" ? 2 : 4;
      const parts = v.split(/\s+/).filter(Boolean);
      return [...parts.slice(0, fields - 1), name(parts[fields - 1] ?? "")].join(" ");
    }
    case "AAAA":
      return v.toLowerCase().split(":").map((g) => g.replace(/^0+(?=.)/, "")).join(":");
    case "CAA":
      return v.replace(/\s+/g, " ").toLowerCase();
    default:
      return v.toLowerCase();
  }
}

/** The zones and records in code, from the state's DNS resources. */
export function recordsInState(resources: { type: string; name: string; attributes: StateAttributes }[]): { zones: Zone[]; records: Want[]; skipped: string[] } {
  const zones: Zone[] = [];
  const records: Want[] = [];
  const skipped: string[] = [];
  for (const r of resources) {
    const a = r.attributes;
    if (r.type === "aws_route53_zone") zones.push({ name: norm(str(a.name)), nameservers: list(a.name_servers).map((n) => norm(str(n))), key: str(a.zone_id) });
    if (r.type === "azurerm_dns_zone") zones.push({ name: norm(str(a.name)), nameservers: list(a.name_servers).map((n) => norm(str(n))), key: norm(str(a.name)) });
  }
  for (const r of resources) {
    const a = r.attributes;
    if (r.type === "aws_route53_record") {
      const zone = zones.find((z) => z.key === str(a.zone_id));
      const type = str(a.type).toUpperCase() as RecordType;
      if (!zone) {
        skipped.push(`${r.type}.${r.name}: its zone ${str(a.zone_id)} is not in this state`);
        continue;
      }
      if (list(a.alias).length) {
        skipped.push(`${r.type}.${r.name}: an alias, which only Route 53 resolves`);
        continue;
      }
      records.push({ zone: zone.name, name: norm(str(a.name)), type, values: list(a.records).map((v) => canon(type, str(v))) });
      continue;
    }
    const type = AZURE_TYPES[r.type];
    if (!type) continue;
    const zone = zones.find((z) => z.key === norm(str(a.zone_name)));
    if (!zone) {
      skipped.push(`${r.type}.${r.name}: its zone ${str(a.zone_name)} is not in this state`);
      continue;
    }
    const rel = str(a.name);
    const name = rel === "@" || rel === "" ? zone.name : `${norm(rel)}.${zone.name}`;
    const values =
      type === "CNAME"
        ? [str(a.record)]
        : type === "MX"
          ? list(a.record).map((x) => `${str((x as StateAttributes).preference)} ${str((x as StateAttributes).exchange)}`)
          : type === "TXT"
            ? list(a.record).map((x) => str((x as StateAttributes).value))
            : type === "SRV"
              ? list(a.record).map((x) => { const s = x as StateAttributes; return `${str(s.priority)} ${str(s.weight)} ${str(s.port)} ${str(s.target)}`; })
              : type === "CAA"
                ? list(a.record).map((x) => { const s = x as StateAttributes; return `${str(s.flags)} ${str(s.tag)} "${str(s.value)}"`; })
                : list(a.records);
    records.push({ zone: zone.name, name, type, values: values.map((v) => canon(type, str(v))) });
  }
  // A zone's own NS and SOA at its apex are the provider's: the delegation check covers its NS.
  return { zones, records: records.filter((w) => !(w.name === w.zone && (w.type === "NS" || (w.type as string) === "SOA"))), skipped };
}

export const internetNet: DnsNet = {
  async parentServers(zone) {
    const parent = zone.split(".").slice(1).join(".");
    return (await dnsPromises.resolveNs(parent || ".")).map(norm);
  },
  async addresses(name) {
    return (await dnsPromises.resolve4(name)).map((host) => ({ host, port: 53 }));
  },
  ask: (server, name, type) => ask(server, name, type),
};

const same = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** The check itself: one line per finding, and whether everything agreed. */
export async function checkDns(zones: Zone[], records: Want[], net: DnsNet): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  let ok = true;
  const bad = (line: string) => {
    ok = false;
    lines.push(`MISMATCH ${line}`);
  };
  const where = new Map<string, Server[]>();
  const addressOf = async (ns: string) => {
    if (!where.has(ns)) where.set(ns, await net.addresses(ns).catch(() => []));
    return where.get(ns)!;
  };
  for (const zone of zones) {
    // The delegation, at every server of the parent.
    let parents: string[] = [];
    try {
      parents = await net.parentServers(zone.name);
    } catch (e) {
      bad(`${zone.name}: the servers for its parent couldn't be found: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const p of parents) {
      const at = (await addressOf(p))[0];
      if (!at) {
        bad(`${zone.name}: the parent's server ${p} has no address`);
        continue;
      }
      try {
        const m = await net.ask(at, zone.name, "NS");
        const named = [...m.answers, ...m.authority].filter((rr) => rr.type === "NS" && norm(rr.name) === zone.name).map((rr) => norm(rr.data));
        if (same(named, zone.nameservers)) lines.push(`ok delegation of ${zone.name} at ${p}`);
        else bad(`delegation of ${zone.name} at ${p}: it names [${named.join(", ")}], the zone's nameservers are [${zone.nameservers.join(", ")}]`);
      } catch (e) {
        bad(`delegation of ${zone.name} at ${p}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Every record, at every nameserver of the zone.
    for (const ns of zone.nameservers) {
      const at = (await addressOf(ns))[0];
      const mine = records.filter((w) => w.zone === zone.name);
      if (!at) {
        bad(`${zone.name}: its nameserver ${ns} has no address`);
        continue;
      }
      let agreed = 0;
      for (const w of mine) {
        try {
          const m = await net.ask(at, w.name, w.type);
          const got = m.answers.filter((rr) => rr.type === w.type && norm(rr.name) === w.name).map((rr) => canon(w.type, rr.data));
          if (!m.aa) bad(`${w.type} ${w.name} at ${ns}: the answer is not authoritative`);
          else if (same(got, w.values)) agreed++;
          else bad(`${w.type} ${w.name} at ${ns}: it answers [${got.join(", ")}], the code says [${w.values.join(", ")}]`);
        } catch (e) {
          bad(`${w.type} ${w.name} at ${ns}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      lines.push(`${agreed === mine.length ? "ok" : `${agreed} of`} ${mine.length} record(s) of ${zone.name} at ${ns}`);
    }
  }
  return { ok, lines };
}

interface DnsConfig {
  zones: string[] | null;
  resolver: "internet" | "stub";
}

export const dnsCheck: AfkTool<DnsConfig> = {
  name: "dns-check",
  summary:
    "Checks every DNS record the step's Terraform applied (Route 53, Azure DNS) at each authoritative nameserver for its zone, and each zone's delegation at its parent (the registry). Only the DNS resources are read out of the state.",
  config: z.object({
    zones: z.array(z.string().min(1).max(253)).min(1).max(50).nullable().default(null).describe("The zones to check; every zone in the state when null"),
    resolver: z.enum(["internet", "stub"]).default("internet").describe("stub: the integration tier's stand-in nameservers, only there and in the suite"),
  }),
  needs: "tfc",
  credential: "scoped",
  args: () => ({}),
  check: (c) => (c.resolver === "stub" && !standInsAllowed() ? "the stub resolver is the integration tier's stand-in, and this afk is not the tier" : null),
  describe: (c) => [`checks ${c.zones ? c.zones.join(", ") : "every zone"} in the step's state: each record at each nameserver, and the delegation at the parent${c.resolver === "stub" ? ", against the tier's stand-in nameservers" : ""}`],
  async run(r: AfkRun<DnsConfig>): Promise<AfkResult> {
    const spec = { ...(r.target!.spec as TerraformTargetSpec), credential: r.place.credential! };
    const found = recordsInState(await stateResources(spec, DNS_RESOURCE));
    const wanted = r.config.zones?.map(norm) ?? null;
    const zones = found.zones.filter((z) => !wanted || wanted.includes(z.name));
    if (!zones.length) return { code: 1, out: `${spec.organization}/${spec.workspace}'s state holds no DNS zone${wanted ? ` named ${wanted.join(", ")}` : ""}` };
    const result = await checkDns(zones, found.records, r.config.resolver === "stub" ? await stubNet() : internetNet);
    return { code: result.ok ? 0 : 1, out: [...result.lines, ...found.skipped.map((s) => `skipped ${s}`)].join("\n") };
  },
};
