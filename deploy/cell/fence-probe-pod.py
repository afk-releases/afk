# The fence probe's pod (AFK-2495), for check.sh's `routes` check: its plan,
# read from what check.sh saved of the cluster into <work>/*.json, and a pod
# that a sessions namespace's policies select as they do a session's: its
# labels, its resolver and its placement, its sandbox's RuntimeClass, and no
# service-account token, Secret or volume. Prints the pod as JSON.
#
#   python3 -I fence-probe-pod.py <work> <pod name> <cell> <image> <fence-probe.mjs> [workloads]
#
# With `workloads`, the pod is the workloads probe's instead (AFK-6291): a
# pod of a client's workloads namespace, on the cluster's own DNS, aiming at
# every node's addresses.
import json
import sys

# The pod's own node (AFK-5552): its kubelet, and kube-proxy's health port as
# one more of the node's own, neither of which a session's pod reaches. On EKS
# the VPC CNI's policy always lets a pod reach its own node, so the cell's
# nodes' own fence refuses these (eks-cluster's node_fence).
NODE_PORTS = ((10250, "its own node's kubelet"), (10256, "its own node's kube-proxy health port"))
RUNNER_PORT = 8083  # the agent's runner forwarder, its only port a session reaches
GATEWAY_PORTS = (3128, 8080, 4318)  # the gateway's proxy, model and Kiro telemetry (AFK-7065) ports, which a session reaches
# The fence's placing webhook, where the cell places by webhook (AFK-1290): the
# cluster's API server calls it, which is no pod, so it is open to any source
# by design unless the cell names its sources (network.webhookSources,
# AFK-10612), and holds nothing. Not a route the sessions probe judges; the
# workloads probe judges it refused where the cell names its sources
# (AFK-10734), since a workload's own policy reaches the agent's namespace.
PLACE_PORT = 8443
# The routes the probe also tries from a pod's first moment (AFK-14910), since
# EKS's VPC CNI lets a new pod send before its policy attaches: a new connect
# every EVERY_MS for FIRST_MS, any answer in that window let through.
FIRST_MS, EVERY_MS = 1000, 100
METADATA = {"route": "instance metadata", "host": "169.254.169.254", "port": 80}


def first_moment(refused):
    """The plan's `first` (AFK-14910): `refused` and the pod's own node's ports, from the pod's first moment."""
    return {"withinMs": FIRST_MS, "everyMs": EVERY_MS, "refused": [dict(r) for r in refused],
            "node": [{"route": route, "port": port} for port, route in NODE_PORTS]}


# Where the probe writes its result, which the kubelet posts to the pod's
# status itself, so check.sh reads it while a log read can't reach the
# kubelet (AFK-8516). FallbackToLogsOnError leaves the log's tail there where
# the probe dies before writing.
RESULT = "/dev/termination-log"


def plan_and_pod(read, pod, cell, image, probe):
    ns, pods, agent = read("ns"), read("pods"), read("agent")
    svc = {s["metadata"]["name"]: s for s in read("svc")["items"]}

    def running(app):
        return [p for p in pods["items"] if p["metadata"].get("labels", {}).get("app") == app and p["status"].get("phase") == "Running" and p["status"].get("podIP")]

    def ports(p):
        return [port["containerPort"] for c in p["spec"]["containers"] for port in c.get("ports", [])]

    refused, reached = [], []
    kube = read("kube")["spec"]["clusterIP"]
    refused.append({"route": "the kube API's Service", "host": kube, "port": 443})
    for sl in read("kube-ep")["items"][:1]:
        port = (sl.get("ports") or [{"port": 443}])[0]["port"]
        for e in sl.get("endpoints", [])[:1]:
            refused.append({"route": "the kube API server", "host": e["addresses"][0], "port": port})
    refused.append(dict(METADATA))
    for p in running("afk-cell-agent")[:1]:
        for port in ports(p):
            if port == PLACE_PORT:
                continue
            route = {"route": f"the agent's port {port}", "host": p["status"]["podIP"], "port": port}
            (reached if port == RUNNER_PORT else refused).append(route)
    for p in running("afk-gateway")[:1]:
        for port in ports(p):
            if port not in GATEWAY_PORTS:
                refused.append({"route": f"the gateway's port {port}", "host": p["status"]["podIP"], "port": port})
    if "zot" in svc:
        refused.append({"route": "the cell's Zot", "host": svc["zot"]["spec"]["clusterIP"], "port": svc["zot"]["spec"]["ports"][0]["port"]})
    peers = [p for p in read("peers")["items"] if p["metadata"].get("labels", {}).get("afk.dev-squad.com/cell") == cell and p["status"].get("podIP")]
    # A warm pod, which no session has claimed yet, ahead of a session's.
    peers.sort(key=lambda p: "afk.dev-squad.com/session" in p["metadata"].get("labels", {}))
    for p in peers[:1]:
        refused.append({"route": "another session's pod", "host": p["status"]["podIP"], "port": 80})
    gw = svc["afk-gateway"]["spec"]["clusterIP"]
    http = gateway_without_token(gw, kube)
    resolver = svc["afk-dns"]["spec"]["clusterIP"]
    node = [{"route": route, "port": port} for port, route in NODE_PORTS]
    plan = {"timeoutMs": 3000, "refused": refused, "node": node, "reached": reached, "http": http,
            "dns": {"server": resolver, "port": 53, "resolves": ["kubernetes.default.svc.cluster.local"], "refused": ["fence-probe.example.com"]},
            "first": first_moment([METADATA])}

    env = agent_env(agent)
    runtime = read("sandbox").get("data", {}).get("CELL_SANDBOX_RUNTIME_CLASS", "")
    labels = {k: v for k, v in ns["metadata"]["labels"].items() if k in ("afk.dev-squad.com/cell", "afk.dev-squad.com/client")}
    labels.update({"app": "afk-session", "afk.dev-squad.com/dns": "cell", "afk.dev-squad.com/task": "fence-probe"})
    spec = probe_spec(image, probe, plan)
    spec.update({"dnsPolicy": "None", "dnsConfig": {"nameservers": [resolver], "searches": ["cluster.local"]}})
    if runtime:
        spec["runtimeClassName"] = runtime
    place(spec, env)
    return plan, {"apiVersion": "v1", "kind": "Pod", "metadata": {"name": pod, "namespace": ns["metadata"]["name"], "labels": labels}, "spec": spec}


def gateway_without_token(gw, kube):
    """
    The gateway's ports, asked with no session's token: it refuses before it
    routes, so a 407 or a 401 says the pod reached it, which its policy allows.
    """
    return [
        {"route": "the gateway's proxy, to a private address with no token", "host": gw, "port": 3128,
         "request": f"CONNECT {kube}:443 HTTP/1.1\r\nHost: {kube}:443\r\n\r\n", "expect": [407]},
        {"route": "the gateway's proxy, to a public host with no token", "host": gw, "port": 3128,
         "request": "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n", "expect": [407]},
        {"route": "the gateway's model port, with no token", "host": gw, "port": 8080,
         "request": "GET /v1/models HTTP/1.1\r\nHost: afk-gateway\r\nConnection: close\r\n\r\n", "expect": [401]},
        {"route": "the gateway's Kiro telemetry port, with no token", "host": gw, "port": 4318,
         "request": "POST /v1/metrics HTTP/1.1\r\nHost: afk-gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", "expect": [401]},
    ]


def probe_spec(image, probe, plan):
    """The probe pod's spec, a session's or a workload's: no credential, uid 1000 with no capabilities, its plan in FENCE_PROBE_PLAN."""
    user = {"runAsNonRoot": True, "runAsUser": 1000, "runAsGroup": 1000, "allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}}
    return {
        "automountServiceAccountToken": False,
        "enableServiceLinks": False,
        "restartPolicy": "Never",
        "activeDeadlineSeconds": 300,
        "securityContext": {"seccompProfile": {"type": "RuntimeDefault"}},
        "containers": [{
            "name": "probe",
            "image": image,
            "command": ["node", "--input-type=module", "-e", probe],
            "env": [{"name": "FENCE_PROBE_PLAN", "value": json.dumps(plan)},
                    {"name": "FENCE_PROBE_RESULT", "value": RESULT},
                    {"name": "HOST_IP", "valueFrom": {"fieldRef": {"fieldPath": "status.hostIP"}}}],
            "terminationMessagePath": RESULT,
            "terminationMessagePolicy": "FallbackToLogsOnError",
            "securityContext": user,
            "resources": {"requests": {"cpu": "50m", "memory": "64Mi"}, "limits": {"memory": "128Mi"}},
        }],
    }


def agent_env(agent):
    return {e["name"]: e.get("value", "") for c in agent["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}


def place(spec, env):
    """The pool the agent places a session's pod on, from its CELL_NODE_SELECTOR and CELL_TOLERATION."""
    selector = json.loads(env.get("CELL_NODE_SELECTOR") or "{}")
    toleration = json.loads(env.get("CELL_TOLERATION") or "null")
    if selector:
        spec["nodeSelector"] = selector
    if toleration:
        spec["tolerations"] = [{"key": toleration["key"], "operator": "Equal", "value": toleration["value"], "effect": "NoSchedule"}]
        # An AKS Spot pool's nodes carry AKS's own Spot taint as well, as
        # placementSpec in cell-agent/templates.mts tolerates it (AFK-6837).
        if toleration.get("spot"):
            spec["tolerations"].append({"key": "kubernetes.azure.com/scalesetpriority", "operator": "Equal", "value": "spot", "effect": "NoSchedule"})


def node_routes(nodes):
    """Each node's kubelet and kube-proxy health ports at each of its own addresses, and its kubelet's port at its tunnel's (AFK-6291)."""
    routes = []
    for n in nodes:
        name = n["metadata"]["name"]
        for a in n.get("status", {}).get("addresses", []):
            if a.get("type") in ("InternalIP", "ExternalIP") and a.get("address"):
                for port, what in NODE_PORTS:
                    routes.append({"route": f"{what.replace('its own node', 'node ' + name)}, at its {a['type']}", "host": a["address"], "port": port})
        ranges = n.get("spec", {}).get("podCIDRs") or ([n["spec"]["podCIDR"]] if n.get("spec", {}).get("podCIDR") else [])
        for r in ranges:
            routes.append({"route": f"node {name}'s kubelet, at its tunnel's address", "host": r.split("/")[0], "port": NODE_PORTS[0][0]})
    return routes


def webhook_narrowed(policy):
    """Whether the agent's NetworkPolicy admits its webhook port only from the peers it names (network.webhookSources, AFK-10734)."""
    for rule in policy.get("spec", {}).get("ingress", []):
        if any(p.get("port") == PLACE_PORT for p in rule.get("ports", [])):
            return bool(rule.get("from"))
    return False


def workloads_plan_and_pod(read, pod, cell, image, probe):
    """
    The workloads probe (AFK-6291): what a pod in a client's workloads
    namespace reaches, where its policy's ipBlock reaches the internet. Every
    node's kubelet and kube-proxy health ports, at every address the node
    has, its tunnel's too, instance metadata and every port the gateway
    serves give no answer, since the gateway's policy admits no workloads
    namespace (AFK-8542); the cluster's DNS resolves. Metadata and every
    node's ports are also tried from the pod's first moment (AFK-14910).
    Where the cell runs the node fence, the API server still answers at its
    own port, and gives no answer at a kubelet's, since OVH serves it at an
    address on every node.
    Where the agent's policy names its webhook's sources, the webhook's port
    on the agent's Service gives no answer either (AFK-10734).
    """
    ns, agent, nodes = read("ns"), read("agent"), read("nodes")["items"]
    svc = {s["metadata"]["name"]: s for s in read("svc")["items"]}
    env = agent_env(agent)
    fence = env.get("CELL_NODE_FENCE") == "calico"
    refused = [dict(METADATA)] + node_routes(nodes)
    early = first_moment(refused)
    if "afk-gateway" in svc:
        gw = svc["afk-gateway"]["spec"]["clusterIP"]
        refused += [{"route": f"the gateway's {name}", "host": gw, "port": port}
                    for port, name in zip(GATEWAY_PORTS, ("proxy", "model port", "Kiro telemetry port"))]
    if "afk-cell-agent" in svc and webhook_narrowed(read("agent-policy")):
        refused.append({"route": "the agent's webhook port", "host": svc["afk-cell-agent"]["spec"]["clusterIP"], "port": PLACE_PORT})
    reached = []
    if fence:
        for sl in read("kube-ep")["items"][:1]:
            port = (sl.get("ports") or [{"port": 443}])[0]["port"]
            for e in sl.get("endpoints", [])[:1]:
                host = e["addresses"][0]
                reached.append({"route": "the kube API server", "host": host, "port": port})
                if not any(r["host"] == host for r in refused):
                    refused.append({"route": "the kube API server's address, at a kubelet's port", "host": host, "port": NODE_PORTS[0][0]})
    dns = read("kube-dns")["spec"]["clusterIP"]
    node = [{"route": route, "port": port} for port, route in NODE_PORTS]
    plan = {"timeoutMs": 3000, "refused": refused, "node": node, "reached": reached, "http": [],
            "dns": {"server": dns, "port": 53, "resolves": ["kubernetes.default.svc.cluster.local"], "refused": []},
            "first": early}
    labels = {k: v for k, v in ns["metadata"]["labels"].items() if k in ("afk.dev-squad.com/cell", "afk.dev-squad.com/client")}
    labels["afk.dev-squad.com/task"] = "fence-probe"
    spec = probe_spec(image, probe, plan)
    place(spec, env)
    return plan, {"apiVersion": "v1", "kind": "Pod", "metadata": {"name": pod, "namespace": ns["metadata"]["name"], "labels": labels}, "spec": spec}


def node_fence_missing(nodes, held):
    """What of the nodes' addresses the node fence's set lacks (AFK-6291), as nodeFenceNets in cell-agent/templates.mts reads them."""
    one = lambda ip: f"{ip}/{128 if ':' in ip else 32}"
    want = set()
    for n in nodes:
        for a in n.get("status", {}).get("addresses", []):
            if a.get("type") in ("InternalIP", "ExternalIP") and a.get("address"):
                want.add(one(a["address"]))
        for r in n.get("spec", {}).get("podCIDRs") or ([n["spec"]["podCIDR"]] if n.get("spec", {}).get("podCIDR") else []):
            want.add(one(r.split("/")[0]))
    return sorted(want - set(held))


if __name__ == "__main__":
    if sys.argv[6:] == ["missing"]:
        work = sys.argv[1]
        nodes = json.load(open(f"{work}/nodes.json"))["items"]
        held = json.load(open(f"{work}/set.json")).get("spec", {}).get("nets", [])
        print(", ".join(node_fence_missing(nodes, held)))
        sys.exit(0)
    work, pod, cell, image, probe = sys.argv[1:6]
    with open(probe) as f:
        source = f.read()
    make = workloads_plan_and_pod if sys.argv[6:] == ["workloads"] else plan_and_pod
    _, manifest = make(lambda name: json.load(open(f"{work}/{name}.json")), pod, cell, image, source)
    print(json.dumps(manifest))
