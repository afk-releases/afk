# afk on AWS

A sample installation in your own AWS accounts. The diagram shows it; the
Terraform, env files and chart values beside this page hold the detail.

![afk on AWS: a hub and a cell, each on EKS in an AWS account of its own, with the steps designed beyond it dashed and numbered](diagram.svg)

The diagram is drawn as code: [`diagram.d2`](diagram.d2) is its source, and
`scripts/diagrams.sh` renders the SVG from it (afk's `diagrams` check fails a
landing whose SVG isn't what its source renders). Solid is built; dashed is
designed but not built yet. Each dashed part carries the number of the step
that builds it:

| Step | What it builds | Todo |
|---|---|---|
| ① Closed network | PrivateLink from the cell to the hub's door, the door on an internal load balancer, and the clusters' APIs closed. Built and proven, the Bedrock VPC endpoints included: AFK-3804 read a session's call and Check's in CloudTrail, each through its own endpoint. | AFK-2148, AFK-3804 |
| ② No public registry | Packages and images through caches in your own account: CodeArtifact for npm and PyPI, and ECR's pull-through cache for every public image the nodes and Zot pull. Built. | AFK-2149 |
| ③ No stored model key | The gateway signs Bedrock calls through IAM Roles Anywhere, with short-lived role credentials from a certificate your installation's own CA issues. Built, and proven on the rehearsal. | AFK-2634, AFK-3804 |
| ④ Signed releases | afk's releases pulled into your ECR, and checked before anything runs | AFK-2154 |
| ⑤ Residency enforced | Check and every session's start refuse a model outside the account's residency. Built. | AFK-2152 |
| ⑥ Operator access | Operator roles through your SSO, with EKS access entries, and every act in CloudTrail | AFK-2150 |
| ⑦ Sandboxed pods | A VM of its own for each session's pod | AFK-2151 |

## TL;DR

- **Two AWS accounts,** each with an EKS cluster in a network you provide.
  The hub account holds the board your people use, its record and its
  secrets. The cell account runs the sessions, the checks and the builds.
- **All of it runs in your accounts.** Code reaches your GitHub only through
  afk's GitHub App. Model calls leave through the cell's egress gateway: to
  Anthropic with an API key, or to Amazon Bedrock in the cell account. The
  audit record and afk's health metrics go to your SIEM and monitoring, as
  OpenTelemetry.
- **The network is closed.** The board's door is on an internal load
  balancer, which the cell reaches through PrivateLink and your people over
  your own network into the hub's VPC. Bedrock is reached only through VPC
  endpoints in each account, and the clusters' APIs are private, the cell's
  open only to the hub's NAT addresses.
- **A session holds no readable credential.** Its only way out is the cell's
  egress gateway, which allows listed hosts, swaps in credentials the session
  never sees, and logs every request.
- **No public registry.** Sessions, checks and builds install npm and PyPI
  packages from CodeArtifact in the cell account, whose short-lived token the
  gateway puts in, and every public image the nodes and the cell's Zot pull
  comes through ECR's pull-through cache in its own account. The gateway's
  list names no public registry.
- **Your people sign in through your identity provider,** and nothing
  reaches production without an approver's sign-off.
- **Whatever grants power, keeps a secret or sets the spend line is a
  person's own apply:** the two bootstrap roots, one in each account.
  Everything else changes by delivery from the board, judged against your
  Ops policy.
- **Dashed in the diagram** is designed but not built yet, in the numbered
  steps above.

## What has been proven on AWS

afk rehearsed this layout, two accounts with a cluster each in eu-west-2,
from these modules and charts (AFK-2146, AFK-5551). It proved:

- each Terraform root and each chart delivered from the board, and taken
  down again by delivery;
- OpenBao unsealing itself through KMS after its pod was deleted;
- a person signing in through Entra ID;
- a model account passing Check: an Anthropic API key, and Bedrock keyless,
  through the board's own issuer;
- a Do session in the EKS cell landing a change on a repo's main, through
  the cell's check pods and by afk's App, with every model call it made in
  the gateway's log;
- a base backup of afk-pg in S3, OpenBao restored from its newest S3
  snapshot, and afk-pg's restore drill recovering from the S3 backup;
- with the network closed (AFK-2148): the cell joining its hub through
  PrivateLink, with the door on an internal load balancer and no public
  listener; a person signing in from inside the hub's VPC; and a Do session
  in the EKS cell landing a change;
- Bedrock through IAM Roles Anywhere (AFK-3804): Check refused while the
  role trusted only the cell's subject and passed once it trusted the hub's,
  a session's call answered through the cell's gateway, CloudTrail naming
  each call's certificate and its endpoint by `vpcEndpointId`, the cell's
  for the session and the hub's for Check, and Check naming the trust
  anchor once it was disabled.

Not yet proven on AWS: the gateway signing a session's Bedrock calls with
the invoke-only key, which is proven on AKS (AFK-1078); and the one-account
trial.

## Before you start

- Two AWS accounts, or one for a trial, and the AWS CLI (CloudShell will do)
  signed in as a person who can create IAM roles in both.
- `terraform`, `kubectl`, `helm`, `python3`, and Docker with `buildx`.
- A VPC with private subnets in each account, or let the sample make one.
- A parent domain you can delegate the hub's Route 53 zone from.
- An app in your identity provider for the board's sign-in, with a client
  secret: the door holds it, and `hub/values.yaml`'s `identityProvider`
  names the provider.
- For Bedrock, in the cell account: the agreements for the Claude models afk
  uses, accepted; quotas that hold afk's concurrency, since every session and
  check calls the model at once; and, where a service control policy denies
  Regions, an exemption for each inference profile's destination Regions. A
  new account can be refused the newest models even with their agreements
  accepted, so Check the account before you rely on it.

## Apply, in this order

1. **Fill it in.** Copy this directory into a repo of its own, next to afk,
   and replace every placeholder in `hub/`, `cells/example/` and `terraform/`
   with your own accounts, Region, zone and hostnames. Rename `cells/example`
   to your cell's name. Set `hub/values.yaml`'s `admins` to the subject of the
   first person who will hold Admin.
   Pin a published version of afk in `afk.commit`, a commit of
   [afk-releases/afk](https://github.com/afk-releases/afk) that a release
   names, and check afk out at it into `./afk`
   ([INSTALL.md, The workflow](../../docs/INSTALL.md#the-workflow)).
2. **Bootstrap.** A person applies `terraform/bootstrap/hub` in the hub
   account and `terraform/bootstrap/cell` in the cell account, as themselves:
   the KMS keys, the state and backup buckets, the hub's zone, every role the
   rest runs as, ECR's pull-through cache in each and CodeArtifact in the
   cell's (`aws-registries`), and a budget in each. Each names the other's roles by value,
   so either goes first. Its first apply makes the state bucket it then moves
   its own state into; the comments at the top of its `main.tf` say how.
   Delegate the zone it made from your parent domain. Mint the keys of the
   two users it makes, the deliverer and the operator, and keep them where
   your board and your operators read them: each is denied everything after
   `access_expires`. ECR takes no Docker Hub or ghcr.io rule without a token,
   so put one of each in the secrets each account's `upstream_secrets`
   output names, `{"username": …, "accessToken": …}`: a Docker Hub token
   that reads public repositories only, and a GitHub classic token with
   `read:packages` alone, each from an account made for it and in no
   organisation, so it reads nothing but public images. Give each an expiry.
   Copy the bootstrap's `image_registry` into `hub/hub.env` and
   `cells/example/cell.env` as `AFK_IMAGE_MIRROR`, and the cell bootstrap's
   `zot_mirrors` and `codeartifact` into `cells/example/values.yaml`.
3. **The hub root.** A person's first apply of `terraform/hub`: the network,
   the EKS cluster and its node groups, and EFS. From then on it changes only
   by delivery, through `hub-infra`, from the board whose cluster the
   bootstrap's `delivering_issuer_url` names.
4. **The cluster base.** `afk/deploy/cluster-base/install.sh hub`, then
   `afk/deploy/cluster-base/check.sh hub`: first the image mirror, an
   admission policy that has every pod's image on Docker Hub, ghcr.io,
   quay.io, registry.k8s.io or public ECR pulled through `AFK_IMAGE_MIRROR`,
   then cert-manager, the AWS Load
   Balancer Controller, the Cluster Autoscaler, CloudNativePG, External
   Secrets, the agent-sandbox controller, Envoy Gateway and vcluster. From
   then on, `hub-bundle` delivers it.
5. **The hub.** Pull the release the pin names, a published version of
   afk ([INSTALL.md, The workflow](../../docs/INSTALL.md#the-workflow)):
   `pull-release.py` checks each image's and the cell chart's signature
   against afk's release key, and writes `hub/release.json` and the digests
   in `hub/values.yaml`; commit them with the pin. Then install OpenBao, its
   nightly snapshot and the afk-hub chart, which first copies every image,
   the agent's included, and the chart from ghcr.io into the hub's Zot by
   digest with their signatures, through the hub's NAT:

   ```bash
   afk/deploy/hub/pull-release.py hub   # checks every signature; writes hub/release.json and values.yaml's digests
   afk/deploy/hub/install.sh hub        # copies the release into the hub's Zot, then installs
   ```

   `install.sh` prints the door's Network Load Balancer, which
   `hub/values.yaml`'s `door.internal` makes internal: set it as the hub
   root's `door_host` and apply the root again. That names the hub's
   hostnames at the door, and fronts the door with a PrivateLink endpoint
   service that only `cell_account_ids` may connect to; the root prints its
   name as `door_endpoint_service_name`. From then on, the cell builds afk's
   release itself, from the commit you pin.

   The door answers only inside the hub's VPC, so the people who use the
   board reach it over your own network: a VPN, Direct Connect or a peered
   network, resolving the hub's names to the load balancer as the public
   zone does. afk's own rehearsal, with no such network, reaches it by SSM
   port forwarding through a bastion with no way in (`eks-hub`'s `bastion`,
   `aws-bootstrap`'s `bastion`).
6. **The cell's cluster.** `terraform/cell`, with `door_endpoint_service_name`
   from the hub root and `endpoint_public_access_cidrs` the hub root's
   `nat_public_ips`, then the cell's base, which a cluster of its own needs
   before the cell chart: the image mirror, cert-manager, External Secrets,
   the agent-sandbox controller and the Cluster Autoscaler. The root gives the cell an
   interface endpoint to the door, a private zone in its VPC for each door
   name the agent dials (`hub.machines` and `hub.join` in the cell's values),
   and a Bedrock endpoint in the network's endpoints range, which the cell's
   values admit the gateway to as `network.endpointCidrs`.

   ```bash
   afk/deploy/cell/base.sh cells/example
   ```

   The hub delivers to the cell's cluster through EKS's API, which is outside
   its own cluster, so its egress allow-list needs three hosts:
   - `sts.<region>.amazonaws.com`, tunnelled;
   - `eks.<region>.amazonaws.com`, inspected, allowing only
     `GET ^/clusters/[A-Za-z0-9_-]+$`;
   - the cell cluster's own API endpoint host,
     `<id>.gr7.<region>.eks.amazonaws.com`, tunnelled.

   The endpoint host changes with every new cluster: when you rebuild one,
   propose its new entry and remove the old.

   Once both roots have made their Bedrock endpoints, apply the cell's
   bootstrap again with `bedrock_source_vpces` set to the two roots'
   `bedrock_endpoint_id`s: Bedrock then refuses the cell's Bedrock user
   anywhere but through them. Each endpoint's own policy admits only the
   roles and users its root's `bedrock_principal_arns` names.
7. **Everything after,** whatever the cloud: initialise OpenBao, sign in and
   name your approvers, add a model account, install the cell, and
   deliveries and monitoring from then on. They're in
   [INSTALL.md](../../docs/INSTALL.md#after-the-pack). On AWS, the model
   account is either:
   - an Anthropic API key, put with `afk/deploy/hub/put-claude-account.sh`
     and added in **Settings › Model accounts**; or
   - Amazon Bedrock, added in **Settings › Model accounts**, by any of the
     sign-ins [PROVIDERS.md](../../docs/PROVIDERS.md) lists. The cell
     bootstrap makes an invoke-only user, whose key a person mints, and
     `aws-bootstrap`'s `bedrock_web_identity` makes a keyless role that
     trusts the board's own issuer. The rehearsal proved Bedrock's Check
     keyless, before its network was closed, and a session's Bedrock calls
     through IAM Roles Anywhere (③) with the network closed.

## Your choices

| | Default | Or |
|---|---|---|
| Accounts | The hub and the cell in accounts of their own | One account and one cluster, for a trial: `terraform/hub/trial.tfvars` |
| Network | Your VPC and subnets, passed to the modules | The small VPC the sample's roots make (`aws-network`), for trying it |
| Model account | An Anthropic API key | Amazon Bedrock in the cell account, by a key, or keyless where AWS can reach the board's issuer |
| Model residency | Your geography: `eu.`, `us.` and the rest | In-Region only; or global, by choice |
| Sign-in | Any OIDC provider: Entra ID, Okta and others | Your own provider, by its issuer and groups claim |

## Known limits

- ② moves where packages and images come from, not what the network allows:
  the nodes still have their NAT, so an egress firewall on your own network
  is what keeps them to your caches. A network with no NAT adds interface
  endpoints for `ecr.api`, `ecr.dkr`, `codeartifact.api` and
  `codeartifact.repositories`, and a gateway endpoint for S3.
- A toolchain build on a cell with registries of its own builds from any
  base image or Dev Container Feature on a registry its Zot mirrors through
  the cache (Docker Hub, ghcr.io, quay.io, registry.k8s.io and public ECR),
  the Features those Features install after included. ECR caches no MCR
  image, so such a cell mirrors none: a check or build naming one is
  refused, and the toolchain build's error names the image and this limit.
  Copy the image into your own ECR, or use a base on a registry the cache
  serves.
- CodeArtifact here serves npm and PyPI. Other package registries (crates.io,
  RubyGems, the Go proxy), the toolchains' own downloads, OS package mirrors
  and GitHub stay on the gateway's list.
- afk's own images come from the registry the installation copies its
  release from, until ④ pulls signed releases into your ECR.

- Keyless Bedrock needs its issuer, the board, reachable by AWS: behind a
  closed network's internal door AWS can't fetch it. Use a key, or ③,
  there.
- AWS won't delete a load balancer an endpoint service fronts. Take the
  installation down in this order: the cell's fence, then the cell root,
  then the hub root with `door_host` unset, which removes the endpoint
  service, then the hub's chart, then the hub root.

- IAM Identity Center on its own can't sign people in to the board. Put
  Entra ID or Okta in front of it.
- The board's sign-in needs a stored client secret for your identity
  provider.

## The detail

An AFK (a hub, its cells and their infrastructure) is installed from a repo
of its own, never from afk's tree (AFK-1049). That repo holds only what makes
the installation itself: its env files, chart values and Terraform roots. It
runs afk's scripts, charts and modules at the commit of afk-releases/afk its
`afk.commit` names, a published version, and pulls the images and chart
afk published for it. This directory is the shape such a repo
takes, with placeholder values throughout.

```
afk.commit                  the published afk-releases/afk commit this installation runs
hub/release.json            the release it pulls: each image and the chart by digest, its signature and key (pull-release.py)
hub/hub.env                 the hub's context, Region, cluster, zone, seal key and backups
hub/values.yaml             the afk-hub chart's values
cells/<cell>/cell.env       a cell's name, context, Zot host, platform, cluster, and HUB
cells/<cell>/values.yaml    the afk-cell chart's values
terraform/bootstrap/hub/    the hub account's bootstrap: keys, state, backups, zone, roles, the image cache, budget
terraform/bootstrap/cell/   the cell account's: keys, state, roles, Bedrock's invoke-only user, the image cache, CodeArtifact, budget
terraform/hub/              the hub root: network, EKS, EFS, the door's endpoint service and a Bedrock endpoint; trial.tfvars adds a cell's pool
terraform/cell/             the cell root: network, EKS, the cell's records in the hub's zone, its door and Bedrock endpoints
terraform/*/job/spec.json   each root's job spec: its credential, protected types and burst pools
```

The modules are afk's, under `deploy/terraform/modules/`: `aws-bootstrap`,
`aws-network`, `aws-bedrock-endpoint`, `aws-registries`, `eks-cluster`,
`eks-hub` and `eks-cell`. A root names them as
`source = "../../afk/deploy/terraform/modules/<module>"`. The bootstrap is
the only root that makes IAM: each role trusts one workload, by EKS Pod
Identity's cluster, namespace and service account, or by a web identity's
audience and subject. A Terraform root runs afk's executor, as the Azure
pack's [*The detail*](../azure/README.md#the-detail) describes, with the
credential `{ "kind": "aws-web-identity", "roleArn": … }`.

The installation's delivery targets run afk's code from the pin, in the
installation's checkout:

| Target | Kind | What it runs |
|---|---|---|
| `hub` | helm | `deploy/hub/install.sh hub`, source `{ repo: afk, pin: afk.commit }` |
| `hub-bundle` | helm | `deploy/cluster-base/install.sh hub`, source `{ repo: afk, pin: afk.commit }` |
| `example-cell-fence` | helm | `deploy/cell/install.sh example` (cells/example), source `{ repo: afk, pin: afk.commit }`: the cell's fence |
| `hub-infra` | terraform-job | directory `terraform/hub`, context the delivering board's (below), namespace `afk-terraform-example-hub`, source `{ repo: afk, pin: afk.commit, paths: [deploy/terraform/modules] }` |
| `cell-infra` | terraform-job | directory `terraform/cell`, context the delivering board's, namespace `afk-terraform-example`, source `{ repo: afk, pin: afk.commit, paths: [deploy/terraform/modules] }` |

**Where the roots' jobs run.** Neither root's job runs in the hub's own
cluster: `hub/values.yaml` sets `terraformJob.namespace` empty, so the hub
chart makes no place for one. Each runs as a Job on the cluster of the board
that delivers it, whose issuer the bootstraps name as
`delivering_issuer_url`, as service account `terraform` in a namespace of
its own: `afk-terraform-example-hub` for the hub root (the hub bootstrap's
`terraform_service_account`) and `afk-terraform-example` for the cell root.
Each bootstrap's role trusts that one account, so keep each namespace the
root's alone. A board whose own hub root runs on its cluster runs it as
`afk-terraform/terraform`, the hub chart's default, and a role trusting that
account would trust both roots. Each target's `context` is that board's
kubectl context for its own cluster.

That board's installation gives them their place:

- its `hub/hub.env` names both namespaces in `AFK_TERRAFORM_JOB_NAMESPACES`,
  beside its own, so its cluster base makes each, enforcing Pod Security's
  restricted profile, and gives afk's terraform deliverer a Role there to
  start the root's Jobs. Their state is in each account's state bucket, so
  neither is a state namespace;
- a person makes, in each namespace, the service account `terraform`, with
  `automountServiceAccountToken: false` and no annotation (the job trades the
  pod's projected token at AWS's STS as the spec's `roleArn`), and a Role
  that lets it create Secrets, bound to it, where the job's save mode writes
  its saved plan. Make them after that board's cluster base and before the
  first `hub-infra` or `cell-infra` delivery, which is refused while the
  namespace has no `terraform` account. The Azure pack's
  `terraform/bootstrap/job/setup.sh` shows the shape.

A helm target reaches an EKS cluster as the bootstrap's deliverer user,
assuming the cluster's deliverer access role, and builds its kubeconfig from
EKS at each run, so a rebuilt cluster needs no new kubeconfig.

**Backups.** afk-pg archives its WAL and base backups to the hub's backup
bucket, at `hub/values.yaml`'s `backup.destinationPath`, in a folder named by
`backup.serverName`, as the bootstrap's `pg_backup` role. OpenBao's nightly
snapshots go to the same bucket under `AFK_SNAPSHOT_PREFIX`. Barman Cloud
won't archive into a folder that already holds an archive, so an
installation that rebuilds afk-pg against the bucket it kept, after a loss
or a restore, sets a new `backup.serverName` first. Otherwise afk-pg archives
nothing, its WAL disk fills, and Postgres stops. An installation that rebuilds
often can name `AFK_BACKUP_SERVER_PREFIX` in `hub/hub.env` instead: the
install then sets `backup.serverName` to that prefix and `AFK_VPC_ID`, which
is new at each rebuild.

**A cell's session budget.** `cells/example/values.yaml`'s `sessions.memory`
is 6144Mi: the largest job profile, a Do's 4608Mi, beside the 1536Mi
reserve, which one m7g.xlarge holds. A smaller budget never starts a Do.

**Packages and images** (②). The cell's agent trades its own Pod Identity
role for a CodeArtifact token, an hour at a time, and writes it where only
the gateway reads it; the gateway puts it in on the domain's host, which
reads and writes nothing else, and npm's tarballs come from the domain's own
S3 bucket by links CodeArtifact signs. The cell's values name the domain, so
the agent tells the hub, whose orders then send the cell afk's base list
without the public registries, and its pods' package managers point at the
domain. The cell's Zot mirrors each public registry through ECR's cache as
its own Pod Identity role, and the image mirror rewrites every other pod's
public image, a cell's clients' namespaces apart, where the cell's own
policies hold every image to its Zot. A toolchain build's BuildKit pulls
through Zot's mirrors too, and the devcontainers CLI in its builder reads a
base image and its Features there, through the cell agent's push forwarder.
