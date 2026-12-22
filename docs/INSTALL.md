# Installing afk on Kubernetes

afk runs on Kubernetes as a **hub** and one or more **cells**, which is what
this guide installs. On a single machine `scripts/serve.sh` runs a dev server
for working on afk itself, which installs nothing (see the
[README](../README.md)). To try the Kubernetes shape on a laptop first, with nothing but
Docker, see [INSTALL-local.md](INSTALL-local.md): a hub and a cell in one kind
cluster, for trying afk rather than running it. How the pieces fit together is [afk on a page](store/architecture/afk-on-a-page-its-trust-boundaries-and-data-flows.md);
how a cell is made, joined and fenced is
[Cells](store/architecture/cells.md).

**Read this first.** afk is a reference implementation that changes quickly,
not a supported product. The charts and Terraform modules here are the ones
afk's own installation is built from. Several steps are a person's commands
run by hand, because they are the moments a root token or a recovery key
exists, or because the release train that would automate them is still being
built.

## The packs

Each cloud has a pack: a diagram, a TL;DR, and then the Terraform, env files
and chart values, which hold the detail. Start from your cloud's pack, then
come back here for the steps that are the same on every cloud.

| Cloud | Pack | What it is |
|---|---|---|
| Azure | [`examples/azure/`](../examples/azure/README.md) | The hub and a cell in one AKS cluster, and any further cell on a cluster of its own. It's the shape afk's own installation runs. |
| AWS | [`examples/aws/`](../examples/aws/README.md) | A hub and a cell, each on EKS in an AWS account of its own, with the steps designed beyond it drawn dashed. Its README says what a rehearsal has proven on AWS. |
| Azure, one VM | [`examples/vm/`](../examples/vm/README.md) | The hub and a cell together on one Azure VM running k3s, with swap, and evals under Kata on the same node, in place of an AKS cluster. |

## The shape of an installation

An installation (an *AFK*: a hub, its cells and their infrastructure) lives in
**a repo of its own**, never in afk's tree. That repo holds only what makes
the installation itself: env files, chart values and Terraform roots. It runs
afk's scripts, charts and modules at the afk commit it pins, and pulls the
images and the cell chart afk published for that commit. A pack is that
repo's shape, with placeholder ids and hosts throughout.

### The workflow

1. **Start the repo** from your cloud's pack: copy `examples/azure` or
   `examples/aws` into a private repo of your own, and fill in its
   placeholders as the pack's README says.
2. **Pin a published version.** `afk.commit` is one line: a full commit
   of [afk-releases/afk](https://github.com/afk-releases/afk) that a
   [published release](#afks-published-releases-on-ghcrio) names. The
   version index is tagged with the first 12 characters of it, so its tags
   list every version you can pin, and `pull-release.py` (step 4) names
   them where the pin isn't one.
3. **Check afk out at the pin** into `./afk` beside the installation's files
   (and ignore that directory), as [The pin](#the-pin) shows.
4. **Pull it.** `afk/deploy/hub/pull-release.py hub` reads the pin, finds the
   version index for it on ghcr.io, takes the release key from the index
   only where its fingerprint is the one `afk/docs/INSTALL.md` gives at the
   pin, and checks every image's and the cell chart's signature against it.
   Each signature must also be for the afk commit your pin's
   `Published-from:` trailer names, so a registry can't mix another
   release's images into yours; the cell chart and its agent image, which a
   release carries from the one that built them, may name any afk commit
   from the last that changed the chart up to that one, read from the
   checkout's history, so check it out whole, never shallow.
   Then it writes `hub/release.json`, naming each by digest with its
   signature, the afk commit that signature names, and the registry, and
   the hub's values that name the same digests. Commit both with `afk.commit`. The hub's install, by hand the
   first time and by its delivery after that, copies each artefact into the
   hub's Zot, by digest, every platform, with its signature, checking each
   signature again (`deploy/hub/publish-release.py`). Nothing of afk's is
   built.
5. **Check a pull yourself,** wherever you like, with the script under
   [afk's published releases](#afks-published-releases-on-ghcrio).
6. **Upgrade by moving the pin:** change `afk.commit` to a later published
   version, check `./afk` out at it, run `pull-release.py` again, and land
   the commit. Each delivery reads it, climbing your own staging and then
   production as your chains say.

An installation that builds afk itself, from a checkout of afk's own repo,
pins a commit on its `main` and skips step 4: its cells' release train
builds and signs each release, and Install now writes `hub/release.json`.

### The pin

afk's code is public at [afk-releases/afk](https://github.com/afk-releases/afk),
so the clone needs no account. That repository mirrors afk's `main`, and
the pin is one of its commits:

```bash
git clone https://github.com/afk-releases/afk afk
git -C afk checkout -q "$(cat afk.commit)" 2>/dev/null \
  || { echo "afk-releases/afk has no commit $(cat afk.commit): pin a published version" >&2; exit 1; }
```

Each public commit ends with a `Published-from:` trailer naming the commit
of afk's own `main` it mirrors. That is the commit a release is built at,
and the version index and each signature name it as `afk.commit`; the index
names the public commit too.

Every command below is run from the installation repo's root, and each script
takes the installation's directory as its first argument.

Once the hub is up, the installation changes only by **delivery**: afk's own
delivery targets run the same scripts and the same Terraform, judged against
the installation's accepted Ops policy. A target names where afk's code comes
from with a `source` field, `{ repo: afk, pin: afk.commit }`, so the delivery
record shows the afk commit that ran, and a pin that isn't on the `main` of
the repo the installation names `afk` (afk-releases/afk, for one that pulls
afk's releases) is refused. **Moving afk forward is a commit that changes `afk.commit`**, with
the `hub/release.json` and values `pull-release.py` writes for it; the next
delivery of each target reads it as part of its change set.

## What you need, whatever the cloud

- `kubectl`, `helm`, `terraform`, `python3`, `openssl` and `git`. An
  installation that builds afk itself also needs Docker with `buildx`, for
  the hub's first image. The pack names what its cloud adds.
- A DNS zone you can delegate, for the hub's hostnames and each cell's
  wildcard.
- An OpenID Connect provider for people's sign-in, with an app registration
  for afk.
- A model account for sessions: see [PROVIDERS.md](PROVIDERS.md). On a hub,
  that means an API key, a cloud provider, or a Team or Enterprise plan; a
  personal subscription or a Kiro seat serves only its holder's work.

### Behind a company's proxy

Where the clusters reach the internet only through a company's proxy, which
may inspect TLS with a CA of the company's own, name it in the values:

| Chart | Values | What they reach |
|---|---|---|
| afk-hub | `proxy.url`, `proxy.noProxy`, `trust.caConfigMap` | afk's server, as it reaches the model, GitHub and the registries it reads. Node trusts the CA beside the public ones; where the CA is set, git trusts the system's roots with the CA too (`GIT_SSL_CAINFO`), so it reaches a git of record through the proxy, as do OpenSSL's and Go's tools (`SSL_CERT_FILE`). |
| afk-hub | `shells.proxyEgress`, `shells.caBundle` | A person's terminal (its shell pod), which gets `proxy.url` and `proxy.noProxy` in its environment. Where the proxy sits in a private range, which the terminal is otherwise kept from, `shells.proxyEgress` names its one address and TCP port, and the terminal is let through to those alone; it then reaches whatever the proxy forwards, so a proxy that forwards to the hub's or a cell's private ranges opens them to every terminal. `shells.caBundle` is the CA as PEM certificates, which the terminal trusts beside the public roots, with or without a proxy: a value of its own, since `trust.caConfigMap` lives in the hub's namespace and not the terminals'. |
| afk-cell | `upstream.proxy`, `upstream.noProxy`, `upstream.caConfigMap` | The egress gateway, which chains through the proxy, so every session's, check's and fenced build's request does too, their pods trusting the CA; the cell's Zot, as it mirrors the public registries; and the unfenced BuildKit, both its own pulls and the steps of the delivery, environment and release builds it runs, which get the proxy as build args and trust the CA; and the cell agent's pull of the vcluster chart for an environment that declares `cluster: virtual`, which goes through the proxy and trusts the CA. A chart mirror inside the network is the other way: name it in `environments.vcluster.repo`, and its host in `upstream.noProxy`. |

`trust.caConfigMap` and `upstream.caConfigMap` each name a ConfigMap whose
`ca.crt` is the CA, in the hub's and the cell's namespace. A network that
re-signs TLS with no proxy to name takes the CA alone, the proxy left empty.
The proxy takes
no sign-in: where yours asks for one, run a relay that signs in with a
service identity your company issues for afk, never a person's.

Behind the proxy, afk's server may resolve no outside name, so a git host a
client's connection names is checked by name rather than by its addresses:
an inside address, and a local or cluster name, are still refused, and a name
the server can't resolve goes to the proxy, whose own rules decide whether
afk reaches it. A host in `proxy.noProxy` is resolved and pinned as on a hub
with no proxy. A `socks5://` proxy, unlike `socks5h://`, has afk's server
resolve the name itself, so a public name goes unpinned and a later change of
its address is left to the proxy's rules. A deploy key's connection never goes
through the proxy, since git's ssh doesn't: the hub must reach that host
itself, and a token over HTTPS is the way in where it can't.

## After the pack

Your cloud's pack ends with the hub installed: its infrastructure applied, the
cluster base up, and OpenBao and the afk-hub chart installed. What follows is
the same on every cloud.

### 1. Initialise OpenBao

Then initialise OpenBao, once. This is the one moment its recovery keys and a
root token exist in the clear, so it is a person's command: it prints the
recovery keys once, for your password manager, configures the mounts afk uses,
and revokes the root token. OpenBao unseals itself through the cloud's key
from then on.

```bash
python3 afk/deploy/hub/openbao/init.py --context <the hub's kube context>
afk/deploy/hub/check.sh hub
```

Then set OpenBao up for the board: the JWT auth `jwt-board` that afk's server
and its sessions sign in through, trusting the key the server made at its
first boot, and the policies that keep each session to its own product's and
client's working secrets. It takes two recovery keys, typed at a hidden
prompt, and prints every change before it writes. `--dry-run` prints them and
writes nothing. Run it again after a change to the board's policies lands; a
run with nothing to change says so.

```bash
python3 afk/deploy/hub/openbao/board.py --context <the hub's kube context>
```

Sign in at the hub's hostname as the Admin you named in `admins`. Afterwards
the hub changes only by delivery, through the `hub` target (`helm`, source
`{ repo: afk, pin: afk.commit }`).

A fresh board names nobody in its approver groups, Production, Policy and
Guardrail, and refuses every approval until each has someone. So name them
next, in **Settings** at All clients: map a group of your identity provider
to each on its groups card, or add each approver with that role.

### 2. A model account

Put an Anthropic API key or a Claude subscription's token where the hub
reads it, at a hidden prompt (never on a command line), then add the
account on the board in **Settings › Model accounts** with the same name
and provider:

```bash
afk/deploy/hub/put-claude-account.sh hub <slug> anthropic
```

### 3. A cell

A cell is where sessions, landing checks and environments run. It dials out
to its hub and holds the only link between them.

1. **Set OpenBao up for cells,** once per hub. Another person's command, since
   it takes two recovery keys:

   ```bash
   python3 afk/deploy/hub/openbao/cells.py --context <the hub's kube context>
   ```

2. **Publish the cell chart** to the hub's Zot, and name the version and
   digest `package.sh` prints in `hub/values.yaml`'s `cells.chart`. Cells
   upgrade themselves to the chart their hub names. An installation that
   pulls afk's releases skips this: the hub's install copied the release's
   chart, and `pull-release.py` named it.

   ```bash
   afk/deploy/cell/package.sh                  # prints "<version> sha256:<hex>"
   afk/deploy/cell/publish.sh hub
   ```

3. **Give a cluster of its own its base,** where the cell doesn't share the
   hub's cluster: cert-manager, External Secrets and the agent-sandbox
   controller, and on EKS the Cluster Autoscaler, at the versions the
   cluster base pins. It fetches each chart and manifest first and refuses
   one whose sha256 isn't the one afk pins, and runs every image by digest.
   Its `cell.env` names the cloud (`AFK_CLOUD`):

   ```bash
   afk/deploy/cell/base.sh cells/<cell>
   ```

4. **Install the cell,** with a join token from the board's
   **Settings › Cells › Add a cell…**:

   ```bash
   afk/deploy/cell/install.sh cells/<cell> <join token>
   ```

5. **Build the platform images** (afk's runner, the default toolchain and the
   builder) in the cell, for arm64 and amd64. An installation that pulls
   afk's releases skips this too: the hub's install copied them.

   ```bash
   afk/deploy/cell/platform-images.sh cells/<cell> "$(cat afk.commit)"
   ```

6. **Prove it from outside:**

   ```bash
   afk/deploy/cell/check.sh cells/<cell> joined
   afk/deploy/cell/check.sh cells/<cell> fence
   ```

7. **Assign clients to the cell** in each client's Settings, then probe a
   session's routes from inside it. `routes` refuses while the cell has no
   client's sessions namespace, so it comes after the assignment:

   ```bash
   afk/deploy/cell/check.sh cells/<cell> routes
   ```

   A cell starts paused at its first hello, and nothing starts in it,
   explorations included, until its fence is probed. Once `routes` ends in
   ✓, press **Resume** on the cell's row in **Settings › Cells**.

A cell on another cluster is installed the same way, against its own
`cell.env` context.

### 4. Deliveries from here on

Declare the installation's delivery targets on its product (`hub`,
`hub-bundle` and `hub-infra`, as the pack's README lists them) and
write the Ops policy that licenses them. From then on, a change to the
installation is a landed commit in its repo, delivered and judged; a change to
afk is a landed bump of `afk.commit`.

### 5. Checking a release before Install now

A release is checked against one of two keys. An installation that builds
afk itself, from a checkout, checks against its own hub's key, as this
section first describes. One that pulls afk's published releases from
ghcr.io checks against **afk's release key**, which
[afk's published releases](#afks-published-releases-on-ghcrio) below gives.

The release train signs what it builds (the hub, runner, default, builder
and shell images, and the cell chart) by digest. The key is an ECDSA P-256
key in the hub's OpenBao transit engine, `transit/keys/afk-release`, which
`cells.py` makes (step 3) and which never leaves OpenBao. Each signature is
cosign's, at `sha256-<digest>.sig` beside its image or chart, and its payload
names the afk commit the release was built from as `afk.commit`. Until the
key exists, the train builds releases unsigned, and the build's output says
why.

Install now's preparation writes all of it into the installation's
`hub/release.json`: each image and the chart by digest, each one's
`signature`, and the public `key` that verifies them. The delivery copies the
signatures into the hub's Zot with the images. To check a release, take the
key from `release.json` and verify each digest it names with
[cosign](https://github.com/sigstore/cosign) (v2.6 or v3.1), anywhere the
images are, such as the hub's Zot or your own mirror:

```bash
jq -r .key hub/release.json > afk-release.pub
commit=$(jq -r .commit hub/release.json)
jq -r '.images[], .chart // empty | "\(.to)@\(.digest)"' hub/release.json | while read -r ref; do
  cosign verify --key afk-release.pub --insecure-ignore-tlog=true \
    -a afk.commit="$commit" "<registry>/$ref"
done
```

`--insecure-ignore-tlog` is there because the signatures aren't written to a
public transparency log: the key is your hub's own, and its public half is in
your repo. A signature made with another key, for another commit, or over
another digest fails.

#### afk's published releases on ghcr.io

afk publishes each released version, the build its own staging soaked and
its own production ran, to `ghcr.io/afk-releases/afk`, unchanged and by
digest, with the signatures its hub made beside each artefact. Every
package is public and pulls with no sign-in, and each is listed beside the
code on [afk-releases/afk](https://github.com/afk-releases/afk).

| Package | What it is |
|---|---|
| `ghcr.io/afk-releases/afk/hub` | The hub |
| `ghcr.io/afk-releases/afk/runner` | The session runner |
| `ghcr.io/afk-releases/afk/default` | The default session image |
| `ghcr.io/afk-releases/afk/builder` | The builder |
| `ghcr.io/afk-releases/afk/shell` | The shell |
| `ghcr.io/afk-releases/afk/agent` | The cell agent |
| `ghcr.io/afk-releases/afk/charts/afk-cell` | The cell chart, an OCI Helm chart |
| `ghcr.io/afk-releases/afk/release` | The version index |

**The tags.** Each artefact is tagged with the first 12 characters of the
afk commit it was released from, and with the first 12 of the public
commit that mirrors it in [afk-releases/afk](https://github.com/afk-releases/afk)
(the one whose `Published-from:` trailer names it). The chart is also
tagged with its chart version. A tag is never moved: a version is copied
once, and nothing published is replaced. Each signature sits beside its
artefact at cosign's `sha256-<digest>.sig`.

**The version index** at `ghcr.io/afk-releases/afk/release:<commit>` is a
small JSON file naming, for that version, each image's and the chart's
repository, digest and signature digest, the chart's version, and both
commits. It carries the release key's public half too, as `key.pem`,
marked information only: a registry hands it to you, so trust it only once
its fingerprint matches the one below, from the public repo at your pin.

**afk's release key** is the public half of the `afk-release` key on the
hub that builds and publishes afk's releases, and every published signature
verifies with it. Its fingerprint, the SHA-256 of the key in DER form, is:

```
27b6e335f1fce1f565ed5d24b77feed55709af38d4284663f5975c1bd9850795
```

A change of that key changes this fingerprint in the same change.

To check a published version, with [oras](https://oras.land),
[cosign](https://github.com/sigstore/cosign) (v2.6 or v3.1), `jq` and
`openssl`, and no sign-in, save this as a script, set its `tag`, and run it
with `bash`:

```bash
fingerprint=27b6e335f1fce1f565ed5d24b77feed55709af38d4284663f5975c1bd9850795
tag=<the 12-character afk or public commit>
reg=ghcr.io/afk-releases/afk
layer=$(oras manifest fetch "$reg/release:$tag" | jq -r '.layers[0].digest')
oras blob fetch --output release-index.json "$reg/release@$layer"
jq -r '.key.pem' release-index.json > afk-release.pub
got=$(openssl pkey -pubin -in afk-release.pub -outform DER | openssl dgst -sha256 | sed 's/.*= //')
if [ "$got" != "$fingerprint" ]; then
  echo "the index's key isn't afk's release key: fingerprint $got" >&2
  exit 1
fi
echo "version: afk $(jq -r .commit release-index.json)"
failed=0
while read -r ref; do
  if out=$(cosign verify --key afk-release.pub --insecure-ignore-tlog=true "$ref"); then
    echo "verified $ref, built at afk $(jq -r '.[0].optional["afk.commit"]' <<<"$out")"
  else
    echo "NOT VERIFIED $ref"
    failed=1
  fi
done < <(jq -r '.images[], .chart // empty | "\(.repository)@\(.digest)"' release-index.json)
exit "$failed"
```

Each line prints `verified` with the digest it checked, and every pull by
that digest is the bytes the signature covers. The script exits non-zero
where any artefact fails its check. cosign also warns on stderr
that it skipped the transparency log, which the release key never writes
to. Each signature names the afk commit its artefact was built at. The hub,
runner, default, builder and shell images are built at the version's own
commit. The cell chart and the agent image name the commit the chart was
built at. That is the version's commit where the release rebuilt the chart,
and otherwise an earlier commit on afk's `main`, since a release that leaves
the cell chart alone runs the one before. The images carry their SBOM
and provenance as below. An installation that keeps its own registry copies
the images and the chart into it by these digests, with their signatures,
and checks them there the same way.

#### What every release carries, and how a cell checks it

This holds for both keys: a release an installation builds itself, and one
it pulls from ghcr.io.

**Each image carries its SBOM and provenance** inside its own index, beside
each platform's image, so the signature covers them and every copy by digest
carries them. The SBOM is SPDX, from BuildKit's Syft scanner. The provenance
is SLSA provenance v1 at `mode=max`, which is SLSA Build L1: the build
platform made it, and the release's signature covers it, but no separate
builder identity signs it. To read them:

```bash
docker buildx imagetools inspect <registry>/afk/default@sha256:<digest> \
  --format '{{ json (index .SBOM "linux/amd64").SPDX }}'
docker buildx imagetools inspect <registry>/afk/default@sha256:<digest> \
  --format '{{ json (index .Provenance "linux/amd64").SLSA }}'
```

The runner, default, builder and shell images are built for `linux/arm64`
and `linux/amd64`, so name the platform as above. The hub image is built for
the hub's own nodes' platform alone, and `index` fails on it with "can't index
item of type imagetools.sbomStub"; read its one SBOM and provenance without a
platform:

```bash
docker buildx imagetools inspect <registry>/afk/hub@sha256:<digest> \
  --format '{{ json .SBOM.SPDX }}'
docker buildx imagetools inspect <registry>/afk/hub@sha256:<digest> \
  --format '{{ json .Provenance.SLSA }}'
```

**The hub chart isn't a release artefact.** `deploy/hub/install.sh` installs
it from the afk commit `afk.commit` pins, so check that commit rather than a
package: that it is on afk's `main`, and that its signature verifies. afk
signs every commit it lands with SSH, and `git verify-commit` checks one
against the key your `gpg.ssh.allowedSignersFile` names.

**Each cell checks the signatures at admission.** A pod in one of a cell's
client namespaces that names an afk image in the cell's Zot (`afk/runner`,
`afk/default` or `afk/builder`, as a container, an init container or an image
volume) is refused unless it names the image by digest and that digest
carries a signature by the release key. The cell agent answers the check, at
a webhook its fence installs, with the same rules `cosign verify` keeps: the
signature's payload must name that very digest, and the key must be the
release's. The agent names afk images by digest while it checks, so a node
pulls exactly what was checked, and it upgrades only to an afk-cell chart
signed by the key, since its own code ships in that chart. The hub image
never runs in a cell; the `cosign verify` above is its check.

The setting is `releaseVerify.mode` in the cell's values file:

- **`auto`, the default.** The cell checks once afk's releases are signed,
  and never before. A fence delivery (`deploy/cell/install.sh`) reads the
  `key` from the installation's `hub/release.json`, but only where the hub
  runs that release's runner, so a release.json ahead of its hub never
  refuses the runner the hub still names. With no key, nothing is checked
  and nothing is refused, and the delivery's output says why.
- **`on`.** The same, except a delivery with no key refuses to install.
- **`off`.** Nothing is checked. Turn it off by setting `mode: off` and
  delivering the cell's fence.

A change to the setting, or to the key, reaches a cell only by a delivery of
its fence. Once a cell checks, a release the hub names unsigned is refused
there: its sessions don't start until a signed release is delivered or the
check is turned off. A `hub` delivery warns before that: where the
version's `hub/release.json` names no `key` and the one the hub last
received did, as when the release train built a release unsigned because
signing failed, its change set leads with *afk's release signatures*,
signed to unsigned, marked destructive, so whoever accepts Install now's
card sees that checking cells will refuse new session pods. While the cell agent restarts, about a minute at each
fence delivery, the cell's new pods that name an afk image wait.

### 6. Monitoring

afk can send its own health to the monitoring your platform team already
watches: OpenTelemetry metrics, once a minute, over OTLP/HTTP to a collector you
run, which forwards them to Prometheus, CloudWatch, Azure Monitor or anything
else. It is off by default. Turn it on at **Settings › Health metrics** at All
clients; on a hub a Guardrail approver approves it. The metrics name no client,
product, todo, session or person.

[Monitoring afk](store/architecture/monitoring-afk.md) lists each metric and
what it means, a starter set of alerts, and a collector's set-up for CloudWatch
and for Azure Monitor.

afk also watches itself for a product's ops manager: the cells' and the hub's
disks, the hub's server and its nightly backups, builds that keep failing, and
the cells' gateways, agents and webhooks. These readings cover the whole
installation, every client's cells included, so they go to one product's ops
manager. While every product on the board belongs to one client, that is the
oldest product with its ops manager on. Where several clients share the hub,
none hears them until you name the product: set `opsHome.product` in the hub
chart's values to its slug, which the chart renders as
`AFK_CELL_DISK_PRODUCT`. Once set, only the product it names hears them, and
a slug no active product has means nobody does.

### 7. A git of record

Products' repos live on the hub, in afk's own remote. A git of record is the
copy outside it, which afk pushes main to after every landing, fast-forward
only and never forcing. A push the host refuses fails the landing, and afk's
main is put back. It reaches one in either of two ways:

- **afk's GitHub App**, for repos on GitHub, made at **Settings › All
  clients › Apps and integrations**. Each installation of it belongs to one
  client:
  1. *Create on GitHub* makes the App.
  2. The client's Admin installs it on the owner of each repo afk will
     import, with access to that repo, from the client's **Settings ›
     Connections**, under *+ Connection › GitHub › afk's GitHub App*, and
     GitHub checks they reach it. Or an Admin at All clients installs it
     (*Install on GitHub*) and gives the installation to the client (*Give to
     a client…*). afk can't import a repo until then.
  3. Add the repo to its product.
  4. On the client's Connections, *Land through it* under the installation
     moves the repo's landings onto the App. Installing alone moves nothing.
- **A git connection of the client's**, for GitLab, Bitbucket, Azure DevOps,
  CodeCommit, Forgejo, or GitHub without the App. The client's Admin adds it
  at the client's **Settings › Connections**, under *+ Connection › Another
  git host*, with one credential:
  - **a token**, over HTTPS, so each repo's remote is `https://…`, with the
    user name the host asks for beside it;
  - **a deploy key**, over SSH, so each repo's remote is `git@…`. Give it
    write access on the host, and no passphrase.

  Then each product picks the repos that land through it, at its own
  **Settings › Connections**, under *+ Use a connection*: *Lands on* clones
  each repo through the connection and pushes main there after every landing;
  *Imports* only clones. The credential is kept on afk's server, in the hub's
  OpenBao under the client's path. afk never shows it again, and no session
  is handed it. A repo another client's product names is never reached with
  it. The host must be on the open web: afk refuses one that resolves to a
  loopback, private, link-local or cluster address, at save and before every
  fetch and push. A plain-HTTP fixture on the hub's own machine is only an
  Admin at All clients' to add.

  Over SSH, **Check** on the connection shows the host's key: compare its
  fingerprint with the one the host's administrator publishes, then *Confirm
  this key*. Nothing is fetched or pushed over SSH until you have. From then
  on, afk trusts that key alone, and refuses a host whose key has changed
  until you check it again and confirm the new one. The host's own push rules
  run only on a real push, so the first landing is where those refuse.

  Before this, such hosts were *Another host* entries at Settings › Git of
  record, for the whole installation. The hub moves each one to the client
  whose products name its repos, and lists one no product names at All
  clients › Connections under *No client's yet*, for an Admin there to give
  to a client. The old entry stays in afk's own secrets while the release
  that moved it runs, so a rollback still lands, and the next release
  deletes it; one under *No client's yet* goes once it is given.

**Protect main on the host**, so that only afk's identity updates it: that is
the host administrator's act. On GitHub with the App,
`scripts/git-of-record-rulesets.mts` sets the rules. Elsewhere, set these:

| Host | What to set on main |
|---|---|
| GitLab | *Settings › Repository › Protected branches*: *Allowed to merge* No one; *Allowed to push and merge* only afk's deploy key, or the project access token's bot user; *Allowed to force push* off. A deploy key needs *Grant write permissions* under *Deploy keys*. |
| Bitbucket Cloud | A repository access token with *Repositories: Write*, user name `x-token-auth`. *Repository settings › Branch restrictions*: write access to main only for the identity afk pushes as; history rewrites and deletion prevented. |
| Azure DevOps | A personal access token with *Code (Read & write)* for the account afk pushes as. *Repos › Branches › main › Branch security*: *Contribute* allowed for that account and denied to *Contributors*; *Force push* denied to all. A branch policy that requires pull requests refuses afk's push, so leave those off main. |
| AWS CodeCommit | An IAM user for afk, with HTTPS Git credentials or an SSH key. An IAM policy for everyone else that denies `codecommit:GitPush` where `codecommit:References` is `refs/heads/main`. |
| Forgejo or Gitea | *Settings › Branches*, a rule for main: *Enable push allowlist* with afk's user only, or *Allowlist deploy keys with push access*; force push off. |
| GitHub without the App | A ruleset on main: *Restrict updates* and *Block force pushes*, with afk's deploy key (*Deploy keys*) or its machine user as the only bypass. |

## Moving an installation

An installation can leave its cluster with everything it owns, and come up
on another one: a laptop's local sample into a hub on EKS, say, or one cloud
into another. `deploy/hub/export.sh` writes it all to one archive, and
`deploy/hub/import.sh` brings that into a freshly installed hub. Both are
your own commands, run in your own terminal.

The archive holds:

- **the board:** a consistent dump of afk-pg's store, with its todos,
  documents, designs, transcripts and the rest;
- **the hub's home volume:** products' git repos, the transcripts of rested
  sessions, credentials, accounts, and the secrets folder with the lander's
  signing key, the issuer's key and the build-secret key;
- **the hub's Secrets** that afk's server mounts: its model accounts
  (`server.claudeAccountsSecret`) and its GitHub App (`server.githubAppSecret`);
- **OpenBao:** a raft snapshot, and on a static seal the seal's key.

It holds no image. The hub's Zot refills from the hub's deliveries, Mac
build outputs stay on the Macs, and a cell's candidates stay in the cell's
own Zot. A cell that moves too rebuilds them on its next release train.

### The archive's two keys

An archive is encrypted to your **archive key** and signed by the exporting
hub's **signing key**. Make both once, against the hub you will export:

```bash
afk/deploy/hub/export.sh hub --new-keys
```

- **The archive key** is an RSA-4096 pair, made with your machine's
  openssl. Its private half is written once, as one line, to
  `afk-archive-key-<hub>.txt` (mode 600), and is never printed. Put that line
  in your password manager as "afk <hub> archive key", then delete the file.
  It is the only way to open the archive.
- **The signing key** is an Ed25519 pair, made inside afk's server pod. Its
  private half goes straight into the hub's OpenBao (`export/signing`, a KV mount of its own that only the export reads),
  and never leaves it. The command asks for two of OpenBao's recovery keys to
  put it there. Its public half is printed: keep it in your password manager
  beside the archive key. The import uses it to check the archive came from
  this hub. On a static seal, the same run copies the seal's key into
  OpenBao, where the export reads it.

Set both public halves in the hub's values, then deliver them:

```yaml
export:
  archiveKey: "<the archive key's public half>"
  signingKey: "<the signing key's public half>"
  schedule: ""          # e.g. "0 3 * * *" for an unattended export
```

Until both are set, the chart renders no export and an export refuses. An
export never needs a private half you hold. With `schedule`, the hub exports
on its own, to `export.hostPath` on the node, keeping `export.keep` archives.
Without it, only `export.sh` starts one.

### Export

```bash
afk/deploy/hub/export.sh hub --out ./hub.afkmove
```

This runs the hub's export Job once. It dumps the store first, then copies the
home volume, so no repo is ever behind the board. It leaves out the Claude
Code logs of afk's server's own one-shot calls (the classifiers and checks
it runs in its home), which nothing resumes. It takes OpenBao's snapshot,
then gzips, encrypts and signs everything inside the cluster. Only the
finished archive reaches your machine, written mode 600. The Job's own copy
is deleted once fetched. The Job reaches only OpenBao and afk-pg, and holds
no right in the cluster.

### Import

Install the new hub as this guide says, up to and including step 1:
initialise OpenBao, but add nothing to its board. It must use the same
`postgres.schema` as the old one. Then:

```bash
afk/deploy/hub/import.sh hub ./hub.afkmove
```

It asks for the archive key's private half, at a hidden prompt, and the
signing key's public half. It reads an archive an older afk wrote, whose
payload isn't gzipped (format `afk-move/1`), as well as a gzipped one
(`afk-move/2`); an import from an afk older than the export refuses a
gzipped archive as a format it doesn't know, so import with the exporting
hub's afk or a later one. In a pod of its own, it then:

1. Verifies the signature and the payload's hash. It refuses an unsigned or
   tampered archive, and one another hub signed.
2. Reads every entry. It refuses the whole archive if any entry would land
   outside its root: a `../`, an absolute path, or a link that points out.
   A refusal writes nothing to the hub.
3. Refuses if this hub's board already holds a product, unless you add
   `--replace`.
4. Stops afk's server, and replaces the store's schema, the home volume and
   the hub's Secrets with the archive's.
5. Force-restores OpenBao's snapshot. It asks for two of the new OpenBao's
   recovery keys for this. Then it restarts OpenBao on the old hub's seal.
6. Starts afk's server again, and deletes its pod and that pod's rights.

From then on, OpenBao's recovery keys are the old hub's. Then:

1. Run `python3 afk/deploy/hub/openbao/cells.py --context <the hub's>` with
   two of the old hub's recovery keys. It points OpenBao at the new server
   and re-applies every role.
2. Re-join each cell to the new hub. Its join is a first install's, so
   first uninstall its `afk-cell` release and delete its `afk-cell-identity`
   Secret. Then run `deploy/cell/install.sh` as in step 3, which joins it with
   a fresh token.
3. Sign in through the new hub's identity provider, and link each person to
   their recorded identity.
4. Start the rested sessions you want back. Each revives in a cell from the
   transcript the archive carried.

### The seals

- **Static seal to static seal** (a local sample into another): the
  archive carries the seal's key, and the import gives it to the new
  OpenBao's `openbao-seal` Secret.
- **Static seal into a hub whose OpenBao has a cloud key** (a laptop into a
  hub): install the new hub's OpenBao on a static seal first, by its
  `openbao-values.yaml` with a `seal "static"` stanza, as
  `deploy/local/hub/openbao-values.yaml` has it, and an `openbao-seal` Secret
  of any key. Import. Then migrate to the cloud's key with OpenBao's own seal
  migration: add the cloud's seal stanza, mark the static one
  `disabled = "true"`, restart, and run `bao operator unseal -migrate` with
  the recovery keys. Finally, remove the static stanza and the Secret.
- **A cloud key into another cluster:** the new OpenBao must start on the
  old hub's key. Your cloud administrator grants the new hub's OpenBao
  decrypt on that key for the move. Name it in the new hub's OpenBao values
  before the import, which then restores onto it. Afterwards, migrate to the
  new hub's own key as above, as AFK-2541 moved an OpenBao between Key
  Vaults. Neither cloud-key route has been run end to end.

The archive, the import's refusals and the keys are proven by test. The
whole move, a local sample into a fresh one, has not yet been run end to end:
AFK-3808 runs it. The cutover keeps its own route (AFK-815).

### Check what came across

A minute after afk's server boots, the server that leads looks for every file
the board's rows name on the home volume: journey clips, casts and HARs, demo
clips, stills, the transcripts of rested sessions, each repo's bare repo and
checkout, and credential and account key files kept as files. It logs one
line of counts, by kind:

```bash
kubectl -n afk logs -l app=afk-hub --prefix --tail=-1 | grep home-files
```

Every kind should read `0 missing`. Where one doesn't, a warning follows it
naming that kind's missing rows by id, and the archive, or whatever route
moved the board, left those files behind. Carry them from the old home before
you retire it. Do the same after any restore of afk-pg or of the home volume
on its own, since the two can come from different times.
