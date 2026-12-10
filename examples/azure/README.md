# afk on Azure

A sample installation in your own Azure subscription. The diagram shows it;
the Terraform, env files and chart values beside this page hold the detail.

![afk on Azure: the hub and a cell in one AKS cluster, and a further cell on a cluster of its own](diagram.svg)

The diagram is drawn as code: [`diagram.d2`](diagram.d2) is its source, and
`scripts/diagrams.sh` renders the SVG from it (afk's `diagrams` check fails a
landing whose SVG isn't what its source renders).

## TL;DR

- **One AKS cluster holds the hub and a cell,** in a resource group of its
  own. The hub is the board your people use, its record and its secrets, on
  the cluster's system pool. The cell runs the sessions, the checks and the
  builds, on a node pool of its own. Any further cell runs on a cluster of its
  own, on another cloud or your own, and dials out to the hub.
- **All of it runs in your subscription.** Code reaches your GitHub only
  through afk's GitHub App. Model calls leave through the cell's egress
  gateway. The audit record goes to your SIEM, as OpenTelemetry.
- **A session holds no readable credential.** Its only way out is the cell's
  egress gateway, which allows listed hosts, swaps in credentials the session
  never sees, and logs every request.
- **Your people sign in through Entra ID or any OIDC provider,** and nothing
  reaches production without an approver's sign-off.
- **What defines a right, who may hold one, and the guards against afk's own
  identities are a person's own apply:** the tenant bootstrap root. The rest
  of the bootstrap, and everything else, changes by delivery from the board,
  judged against your Ops policy, and the bootstrap's delivery waits on a
  person's approval of each change.

## Before you start

- An Azure subscription, and `az` signed in to it as a person who can create
  resource groups, identities and role assignments. Every script names the
  subscription from `hub/hub.env` on each call, so your `az` default doesn't
  matter.
- Encryption at host registered on the subscription, which every node pool
  here asks for (AFK-1063). A plan that asks for it fails until it reads
  `Registered`:

  ```
  az feature register --namespace Microsoft.Compute --name EncryptionAtHost --subscription <subscription>
  az provider register --namespace Microsoft.Compute --subscription <subscription>
  ```

- `kubectl`, `kubelogin`, `helm`, `terraform`, `python3`, and Docker with
  `buildx`.
- A parent domain you can delegate the hub's DNS zone from.
- An app in your identity provider for the board's sign-in. The hub root makes
  it in Entra ID (`terraform/door.tf`); another OIDC provider is named in
  `hub/values.yaml`'s `identityProvider`.
- A model account for sessions: an Anthropic API key. A Claude subscription
  serves only its holder's own sessions, so it isn't one for an
  organisation's work; see [PROVIDERS.md](../../docs/PROVIDERS.md).

## Apply, in this order

1. **Fill it in.** Copy this directory into a repo of its own, next to afk,
   and replace every placeholder in `hub/`, `cells/example/` and `terraform/`
   with your own subscription, resource groups, zone and hostnames. Rename
   `cells/example` to your cell's name. Set `hub/values.yaml`'s `admins` to the
   (issuer, subject) of the first person who will hold Admin.
   Pin a published version of afk in `afk.commit`, a commit of
   [afk-releases/afk](https://github.com/afk-releases/afk) that a release
   names, and check afk out at it into `./afk`
   ([INSTALL.md, The workflow](../../docs/INSTALL.md#the-workflow)).
2. **Bootstrap, first applies** (AFK-7277), each as a person, as
   themselves, in order. Every person's grant is the tenant root's, so it
   comes before the hub root, whose state needs one:
   1. `terraform/bootstrap`, with `tenant_applied = false` and its state
      local for now, since its backend is the hub's cluster, which doesn't
      exist yet: put a `backend_override.tf` beside it holding
      `terraform { backend "local" {} }`, then `terraform init` and
      `terraform apply`. It makes the managed identities and their role
      assignments, the Key Vault that will unseal OpenBao, the Terraform
      state account and the budget, but no keys and no assignment of the
      backup writers' role, which wait for the tenant root. The federated
      credentials wait for the cluster's issuer.
   2. `terraform/bootstrap-tenant`, with no issuer yet, on a local state the
      same way: your own grants (AKS RBAC Cluster Admin on the hub's group,
      Key Vault Crypto Officer on the vault, Storage Blob Data Contributor on
      the state account), the deployment identity `afk-bootstrap` and its
      grants, the Graph grant, the custom role and the guard on AKS local
      accounts. Once your data role on the state account has reached Azure,
      a few minutes, delete the override and `terraform init -migrate-state`
      moves its state into afkexampletfstate's container `bootstrap`. It
      stays a person's own apply.
3. **The hub root.** A person's first apply of `terraform/`: the AKS cluster,
   its node pools and maintenance windows, the DNS zone and the door's app
   registration. Delegate the zone it made from your parent domain. From then
   on it changes only by delivery, through `hub-infra`.
4. **The rest of the bootstrap**, each as a person, in order:
   1. `terraform/bootstrap-tenant` again, with the hub root's
      `oidc_issuer_url` output as `cluster_oidc_issuer_url`:
      `afk-bootstrap`'s federated credential, and the Deny at the tenant's
      root management group on federated credentials from any other issuer.
   2. `terraform/bootstrap/job/setup.sh <afk-bootstrap's client id>`, its
      output `deployment_identity_client_id`: the namespaces `afk-bootstrap`
      (the job) and `afk-bootstrap-state` (its state, which only the job's
      service account reads).
   3. `terraform/bootstrap` again, with `tenant_applied = true` and the
      issuer set, moving its state into the cluster: replace
      `backend_override.tf` with one holding
      `terraform { backend "kubernetes" { secret_suffix = "hub-bootstrap", namespace = "afk-bootstrap-state", config_path = "~/.kube/config", config_context = "<the hub's context>" } }`
      (on separate lines), run `terraform init -migrate-state`, apply, and
      delete the override. This makes the seal key, the federated
      credentials and the backup writers' assignments, which OpenBao and the
      backups need before step 6. From then on `terraform/bootstrap` changes
      only by delivery, through `hub-bootstrap` (below).
5. **The cluster base.** `afk/deploy/cluster-base/install.sh hub`, then
   `afk/deploy/cluster-base/check.sh hub`: cert-manager, CloudNativePG,
   External Secrets, the agent-sandbox controller, Envoy Gateway and vcluster.
   It gives afk's terraform deliverer a Role in each namespace
   `hub/hub.env` names in `AFK_TERRAFORM_JOB_NAMESPACES` (`afk-terraform`
   and `afk-bootstrap`), and checks that nothing of afk's reaches
   `afk-bootstrap-state`, which it names in
   `AFK_TERRAFORM_STATE_NAMESPACES`. From then on, `hub-bundle` delivers it.

   Then, as a person, `terraform/job/setup.sh <afk-terraform's client id>`,
   the output `terraform_identity_client_id` of `terraform/bootstrap`: the
   service account `terraform` in `afk-terraform`, where `hub-infra`'s job
   runs, the one subject that identity federates to. Its Namespace is the
   bundle's, labelled the same, so neither apply undoes the other. Run it
   before the first `hub-infra` delivery, which is refused while the
   namespace has no `terraform` account.
6. **The hub.** Pull the release the pin names: `pull-release.py` checks
   each image's and the cell chart's signature against afk's release key,
   and writes `hub/release.json` and the digests in `hub/values.yaml`;
   commit them with the pin. Then install OpenBao, its nightly snapshot and
   the afk-hub chart, which first copies every image, the agent's included,
   and the chart into the hub's Zot by digest with their signatures:

   ```bash
   afk/deploy/hub/pull-release.py hub   # checks every signature; writes hub/release.json and values.yaml's digests
   afk/deploy/hub/install.sh hub        # copies the release into the hub's Zot, then installs
   ```

7. **Everything after,** whatever the cloud: initialise OpenBao, add a model
   account, add the cell, and deliveries from then on. They're in
   [INSTALL.md](../../docs/INSTALL.md#after-the-pack).

## The detail

An AFK (a hub, its cells and their infrastructure) is installed from a repo
of its own, never from afk's tree (AFK-1049). That repo holds only what makes
the installation itself: its env files, chart values and Terraform roots. It
runs afk's scripts, charts and modules at the commit of afk-releases/afk its
`afk.commit` names, a published version, and pulls the images and chart
afk published for it. This directory is the shape such a repo
takes, with placeholder values throughout.

```
afk.commit              the published afk-releases/afk commit this installation runs
hub/release.json        the release it pulls: each image and the chart by digest, its signature and key (pull-release.py)
hub/hub.env             the hub's context, subscription, resource groups, zone and identities
hub/values.yaml         the afk-hub chart's values
cells/<cell>/cell.env   a cell's name, context, Zot host, platform, and HUB (its hub directory)
cells/<cell>/values.yaml  the afk-cell chart's values
terraform/              the hub root: the cluster, its pools, the zone, the door
terraform/job/spec.json the hub root's job spec: its credential, protected types and burst pools
terraform/job/setup.sh  the hub root's job namespace, afk-terraform, and its service account
terraform/bootstrap/    the bootstrap root: identities, their roles, Key Vault, state, budget; delivered as hub-bootstrap
terraform/bootstrap-tenant/ the tenant bootstrap: the deployment identity and its grants, custom roles, people's and Graph grants, guards; a person's own apply
```

A Terraform root runs afk's executor (AFK-2016): the entrypoint
`deploy/terraform/job/entrypoint.sh` and a Job afk's terraform-job target
builds, with the one Terraform image afk pins. Both come from the afk build
that runs the delivery, never from the pin, so the change set the job prints
is the one that build reads. A root says only what is its own, in
`job/spec.json`:

- `credential`, how it reaches its cloud: `{ "kind": "azure-workload-identity" }`
  (the namespace's service account names the identity's client id),
  `{ "kind": "gcp-external-account", "audience": …, "serviceAccount": … }`
  (the pod's projected token, traded at Google's STS),
  `{ "kind": "aws-web-identity", "roleArn": … }` (the pod's projected token,
  with audience `sts.amazonaws.com`, for AWS's STS to trade as that role,
  whose trust names the namespace's `terraform` service account), or
  `{ "kind": "env-secret", "secret": … }` (a key the provider reads from its
  variables, in a Secret of the job's namespace);
- `protect`, the resource types no plan may delete or replace;
- `burst`, the burst node pools by address with no instance key (AFK-1961):
  only their maximum moves without the user's card, and every other pool is
  always-on. The hub module's pools are its `pools` data (AFK-2552), and
  those marked `burst` all sit at
  `module.hub.module.burst.azurerm_kubernetes_cluster_node_pool.this`, so
  that one entry covers every burst pool the root adds;
- `place`, optional, the node pools of the job's own cluster an apply may
  run on, in order, each `{ "pool": …, "taint": …, "label": … }` with the
  taint key it tolerates there (AFK-1810) and the node label whose value
  names its pool: AKS's `kubernetes.azure.com/agentpool` where `label` is
  left out, and `eks.amazonaws.com/nodegroup` on EKS (AFK-2998). The apply runs on the first pool its plan
  neither rolls nor creates, so a drain it starts never evicts it, and a plan
  that rolls them all is refused: split it. A small burst pool of its own,
  tainted for the job, then the system pool, is the usual list. Without it,
  the scheduler picks, and an apply that rolls its own node is evicted
  mid-way with the state's lease still held.

The job's namespace needs a service account `terraform` that the job's Role
lets reach its state and its saved plans.

A Terraform root's modules are afk's: `source = "../afk/deploy/terraform/modules/<module>"`.
afk's terraform-job delivery packs `deploy/terraform/modules` at the pinned
commit beside the root, under `afk/`. For a person's own command, check afk
out at that commit into `./afk` (ignored).

The installation's delivery targets run afk's code from the pin, and run it
in the installation's checkout, so their arguments are the installation's
directories:

| Target | Kind | What it runs |
|---|---|---|
| `hub` | helm | `deploy/hub/install.sh hub`, source `{ repo: afk, pin: afk.commit }` |
| `hub-bundle` | helm | `deploy/cluster-base/install.sh hub`, source `{ repo: afk, pin: afk.commit }` |
| `example-cell-fence` | helm | `deploy/cell/install.sh example` (cells/example), source `{ repo: afk, pin: afk.commit }`: the cell's fence, at the chart the hub names (AFK-1174) |
| `hub-infra` | terraform-job | directory `terraform`, context `afk-example`, namespace `afk-terraform`, source `{ repo: afk, pin: afk.commit, paths: [deploy/terraform/modules] }`: `hub/hub.env` names `afk-terraform` in `AFK_TERRAFORM_JOB_NAMESPACES`, and `terraform/job/setup.sh` makes its service account. Its state is in the bootstrap's state account, so it has no state namespace |
| `hub-bootstrap` | terraform-job | directory `terraform/bootstrap`, context `afk-example`, namespace `afk-bootstrap`, `expectedChanges: expected-changes`, source as `hub-infra`'s: run as `afk-bootstrap`, in a chain of its own, and every delivery that changes anything waits on a person's approval. `hub/hub.env` names `afk-bootstrap` in `AFK_TERRAFORM_JOB_NAMESPACES`, and `afk-bootstrap-state` only in `AFK_TERRAFORM_STATE_NAMESPACES`, which gives it no Role and puts it under the cluster base's `terraform-deliverer-check.sh`, which the bundle's check mode runs after each delivery (AFK-7826, AFK-10839) |

A person's commands take the same directories, from the installation's root:
`afk/deploy/cell/install.sh cells/example` (a cell's first install; once its
fence target has evaluated it, it refuses), `afk/deploy/hub/check.sh hub`,
`afk/deploy/cell/platform-images.sh cells/example`.

Moving afk forward is a commit that changes `afk.commit`, with what
`afk/deploy/hub/pull-release.py hub` writes for it, run from `./afk` at the
new pin. The next delivery
of each target reads it as part of its change set.

The hub module's `transit_encryption`, on here, encrypts pod traffic between
nodes with WireGuard (AFK-1796). It is part of Azure's Advanced Container
Networking Services, which bills each node by the hour, at Azure's own list
price. An installation that won't pay for it leaves it off, and its in-cluster
hops stay plain.
