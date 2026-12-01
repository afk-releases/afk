import type { Kube } from "../delivery/delivery-job";

const ok = (stdout: string) => ({ ok: true, code: 0, out: stdout, stdout, stderr: "" });
const no = (out: string) => ({ ok: false, code: 1, out, stdout: "", stderr: out });

type Held = { labels: Record<string, string>; binaryData: Record<string, string>; data?: Record<string, string> };

type Reply = ReturnType<typeof ok>;

/** `create -f -` of a ConfigMap, refused for any other kind or a name already held. */
function create(maps: Map<string, Held>, input?: string): Reply {
  const m = JSON.parse(input ?? "{}") as { kind: string; metadata: { name: string; labels: Record<string, string> }; binaryData: Record<string, string>; data?: Record<string, string> };
  if (m.kind !== "ConfigMap") return no("Forbidden");
  if (maps.has(m.metadata.name)) return no("AlreadyExists");
  maps.set(m.metadata.name, { labels: m.metadata.labels, binaryData: m.binaryData, data: m.data });
  return ok(`configmap/${m.metadata.name} created`);
}

/** The Jobs as `get jobs -o json` reads them, each mounting the maps it names. */
function jobList(jobs: Map<string, string[]>): Reply {
  const items = [...jobs].map(([name, mounts]) => ({ metadata: { name }, spec: { template: { spec: { volumes: mounts.map((m) => ({ name: m, configMap: { name: m } })) } } } }));
  return ok(JSON.stringify({ items }));
}

/** The maps carrying the label `-l` names, through the table alone. */
function mapTable(maps: Map<string, Held>, args: string[], selector: string): Reply {
  const [key, value] = selector.split("=");
  if (!args.includes("--no-headers") || args.includes("-o")) return no("only the table is read");
  return ok([...maps].filter(([, m]) => m.labels[key] === value).map(([n, m]) => `${n}   ${Object.keys(m.binaryData).length}   5d`).join("\n"));
}

/** One map by name, as `-o name` or the lengths template prints it; its data is never read. */
function oneMap(maps: Map<string, Held>, name: string, out?: string): Reply {
  const m = maps.get(name);
  if (!m) return no(`Error from server (NotFound): configmaps "${name}" not found`);
  if (out === "name") return ok(`configmap/${name}`);
  if (!out?.startsWith("go-template=")) return no("a map's data is never read");
  return ok(Object.values(m.binaryData).map((v) => `b${v.length} `).join("") + Object.values(m.data ?? {}).map((v) => `d${v.length} `).join(""));
}

/**
 * The sandbox runner's namespace as kubectl reads its ConfigMaps and Jobs:
 * a map made by `create -f -`, read by name, listed by label through the
 * table (name, data count, age), sized through the go-template and deleted
 * by name; and its Jobs, each mounting the maps it names. Any other call is
 * refused, as the Roles refuse it. `calls` records every call.
 */
export function mapsNs() {
  const maps = new Map<string, Held>();
  const jobs = new Map<string, string[]>();
  const calls: string[][] = [];
  const k = (async (args: string[], input?: string) => {
    calls.push(args);
    const at = (w: string) => args[args.indexOf(w) + 1];
    const call = `${args.find((a) => a === "create" || a === "get" || a === "delete")} ${args.find((a) => a === "jobs" || a === "configmaps" || a === "configmap")}`;
    const routes: Record<string, () => Reply> = {
      "get jobs": () => jobList(jobs),
      "get configmaps": () => mapTable(maps, args, at("-l")),
      "get configmap": () => oneMap(maps, at("configmap"), at("-o")),
      "delete configmap": () => ok(maps.delete(at("configmap")) ? `configmap "${at("configmap")}" deleted` : ""),
    };
    if (args[0] === "create") return create(maps, input);
    return (routes[call] ?? (() => no("Forbidden")))();
  }) as unknown as Kube;
  return { k, maps, jobs, calls };
}
