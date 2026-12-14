# afk on one Linux node in Azure

A sample installation of afk's hub and one cell on a single Azure VM running
k3s, in place of an AKS cluster (AFK-13694). Everything runs on the one node,
the hub included. Swap is on, and Kata Containers runs evals on the same node.
The charts run as on Azure (`cloud: azure`), with AKS's own parts off by values,
so this directory adds only what an AKS cluster would otherwise provide.

## What it holds

- **`node/`**: k3s on the VM, run as root by the person at the bring-up.
  - `install.sh` makes volume group `afk` on the workshop disk. It holds
    logical volume `swap` and thin pool `sessions`, which zeroes each chunk it
    hands out.
  - Swap is encrypted with dm-crypt, using a key read from `/dev/urandom` at
    each boot and kept nowhere. Hibernation is masked.
  - Before k3s starts, `inotify.sh` writes `/etc/sysctl.d/90-afk-inotify.conf`
    and applies it. The file raises `fs.inotify.max_user_instances` to 1024 and
    `fs.inotify.max_user_watches` to 1048576, as AKS's nodes set them, and
    never lowers a limit the node already holds higher. On this one kernel
    both afk-gateway replicas run as uid 101 and share one count of
    instances: they held 141 together, 162 on a kind copy, past Ubuntu's
    default of 128, and a replica past it aborts on Envoy's
    `inotify_fd_ >= 0`. Root held 109 to 119, and at 150 containerd's CRI
    plugin failed to load (AFK-14078).
  - It installs k3s v1.37.3, checked against its sha256, as `k3s.service`.
  - `render.sh` writes k3s's configuration and the kubelet's drop-in from
    `node.env`:
    - flannel, k3s's network policy, kube-proxy, Traefik, ServiceLB and k3s's
      own CoreDNS, Gateway API CRDs and RuntimeClasses are off;
    - `AFK_VM_ISSUER` sets both the service-account issuer and its JWKS URL;
    - the kubelet takes deploy/local's swap and qos profile: LimitedSwap,
      Memory QoS and its eviction thresholds.
- **`system/`**: the node's system components, which only the bring-up or a
  person writes. A person runs `install.sh` once k3s answers. It installs, in
  order:
  - Cilium, as the CNI and kube-proxy's replacement, with its L7 and DNS
    proxies on;
  - the addresses for the door and the environments Gateway, and the
    metadata endpoints refused to every pod outside the system namespaces
    (`network.yaml`);
  - CoreDNS;
  - the admission policies (`admission.yaml`);
  - k3s's upgrade controller and its Plan CRD (`system-upgrade.yaml`,
    `system-upgrade-crd.yaml`, AFK-13696);
  - azure-workload-identity's webhook;
  - Azure's disk CSI driver, with the VolumeSnapshot CRDs, the snapshot
    controller and `managed-csi`;
  - TopoLVM's `topolvm-sessions`;
  - Kata's `kata-vm-isolation`;
  - QEMU for arm64.

  `components.json` lists each component by name, image digest and namespace.
  The install's last step fails if any pod in a system namespace runs an image
  the list doesn't name. Each chart and manifest comes from `sources.json`,
  checked against its sha256.
- **`hub/`** and **`cells/example/`**: the hub's and the cell's values, as
  `examples/azure`'s.
  - OpenBao unseals by the Key Vault, and cert-manager answers DNS-01, each
    as its identity federated to the node's own issuer.
  - The door runs one proxy, on its own address.
  - Sessions' homes take `topolvm-sessions`. The BuildKits' and kept outputs'
    claims take `managed-csi`.
  - The cell chart renders no QEMU, since the node's own `binfmt` is a system
    component.

## The node's terms

`system/admission.yaml` holds the Security standard's terms for everything on
one node. Its policies name the system namespaces by name: kube-system,
kube-public, kube-node-lease, kata-system, topolvm-system,
azure-workload-identity-system, afk-binfmt and system-upgrade.

- **Writes in a system namespace** come only from:
  - a person (`system:masters`, as k3s's admin is);
  - Kubernetes' controllers, k3s and the node;
  - a component in its own namespace.

  No cell agent, session or client is bound in one: the cell's values name
  no system namespace in `systemReads`, so `read_cell` reads none here.
- **Outside the system namespaces:**
  - every container runs with `allowPrivilegeEscalation: false`, which a
    mutating policy sets where a container leaves it unset, except the
    cell's rootless buildkitd, which escalates for `newuidmap`, from the
    image the cell chart pins, as uid 1000, not privileged and adding no
    capability (AFK-13852);
  - no container runs privileged, except an eval's pod (`app: afk-eval`,
    task `eval`) under Kata in the cell's sessions namespace;
  - no pod mounts a path of the node's, `/dev/kvm` among them, shares the
    node's network, process or IPC namespace, or takes a port of the node's.
- **`topolvm-sessions`:**
  - only agent-sandbox's controller claims from it, in the cell's sessions
    namespaces, in Filesystem mode;
  - only the cell's agent writes a Sandbox, SandboxTemplate or SandboxClaim
    that names the class. The controller may write a Sandbox from one of
    them.
- **`network.yaml`** refuses 169.254.169.254 and 168.63.129.16 to every pod
  outside the system namespaces.

`system/admission.kube.test.ts` holds each of these terms on a real API
server.

## Bring-up, in this order

1. **The VM.** Make it with its workshop disk at LUN 0, a network interface
   with two private addresses, each behind a public one, and nested
   virtualisation, which needs security type Standard rather than Trusted
   Launch. Then make the storage account whose static website is the
   cluster's issuer.
2. **`sudo node/install.sh node/node.env`**.
3. **`system/install.sh system/system.env`**, with k3s's admin kubeconfig.
4. **Upload the issuer's documents.** Put the API server's
   `/.well-known/openid-configuration` and `/openid/v1/jwks` on the issuer's
   website, at the same paths.
5. **afk's own installs:** `deploy/cluster-base/install.sh hub`,
   `deploy/hub/install.sh hub`, then `deploy/cell/install.sh cells/example`,
   as `examples/azure` runs them.
