# syntax=docker/dockerfile:1
#
# A person's shell pod on a hub (AFK-1124, ADR 0083): the terminal's tools
# and the agent that holds its shells. The pod runs `node agent.mts serve` as
# uid 1000, with a memory-backed home at /home/afk and a read-only root; the
# hub's server reaches it only by exec (src/lib/shell-pods/).
#
# What a person reaches for there, signed in with their own device-code
# sign-ins: git, az with kubelogin, kubectl, helm, Terraform, gh, aws, the
# OpenBao CLI, python3, node and gcloud. No secret is built in. A click op's
# device-code run signs in with az, gh, aws or gcloud on this image too
# (AFK-10223, AFK-10227, AFK-11666). Built for arm64 and amd64 by
# deploy/cell/platform-images.sh, beside the runner and the default toolchain,
# and for the machine's own platform by deploy/local/images.sh (AFK-8591).

# Debian 13 (trixie), by version and digest, the index for every platform
# (AFK-4170, AFK-4080): bookworm's open findings have no fix there.
ARG NODE_SLIM_IMAGE=node:24.22.2-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446

# node-pty, compiled for this platform: it ships no Linux prebuild.
FROM ${NODE_SLIM_IMAGE} AS pty
# Node's own roots don't hold the installation's CA: images.sh names its file here where it gives one.
ARG NODE_EXTRA_CA_CERTS
# The installation's CA, where a proxy of its own inspects TLS (AFK-2633): a
# secret deploy/local/images.sh gives only where AFK_CA_BUNDLE names one, so
# an image built for that installation trusts it. Absent, as
# deploy/cell/platform-images.sh builds it, nothing changes.
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml /tmp/afk/
WORKDIR /opt/afk-shell
RUN v=$(sed -n "s#^  node-pty@\([0-9][^:]*\):.*#\1#p" /tmp/afk/pnpm-lock.yaml | head -1) \
  && test -n "$v" \
  && echo '{"name":"afk-shell","private":true,"type":"module"}' > package.json \
  && npm install --omit=dev --no-audit --no-fund --no-package-lock "node-pty@$v" \
  && rm -rf /root/.npm

FROM ${NODE_SLIM_IMAGE}
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.37.2
ARG HELM_VERSION=v4.3.1
ARG KUBELOGIN_VERSION=v0.2.22
ARG OPENBAO_VERSION=2.7.2
# The oldest az, gh and Terraform the apt step may install: each the release
# that cleared the monitor's findings (AFK-4169). The build fails below any of
# them, and raising one rebuilds the apt step rather than reusing its cache.
# aws is Debian's own awscli, at or above the trixie release whose
# `sso login` takes --use-device-code (2.22.0 added it), which a click op's
# AWS run signs in with (AFK-10227). gcloud is Google's google-cloud-cli,
# from Google's signed apt repository, at or above the release current when
# a click op's Google run first signed in with it (AFK-11666), whose
# `auth login --no-launch-browser` hands a code back.
ARG AZURE_CLI_MIN=2.92.0
ARG GH_MIN=2.103.3
ARG TERRAFORM_MIN=1.17.3
ARG AWSCLI_MIN=2.23.6
ARG GCLOUD_MIN=594.0.0
SHELL ["/bin/bash", "-eo", "pipefail", "-c"]
ARG SSL_CERT_FILE
# The installation's CA, where a proxy of its own inspects TLS (AFK-2633): a
# secret deploy/local/images.sh gives only where AFK_CA_BUNDLE names one, so
# an image built for that installation trusts it in the system roots that
# git, curl, gh and Terraform read. Absent, as
# deploy/cell/platform-images.sh builds it, nothing changes.
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
# Where the image has no ca-certificates yet, apt's install of it below picks the CA up.

# git, python3, aws and the everyday tools from Debian; az, gh, Terraform
# and gcloud from their makers' signed apt repositories, gcloud pinned to
# google-cloud-cli alone, as az is, so nothing else comes from Google's. Microsoft's azure-cli repository has
# no trixie suite yet, so az alone comes from its bookworm suite: the deb
# bundles its own Python, and the pin lets nothing else come from that source.
# Move it to trixie once Microsoft publishes one (AFK-4170).
# Debian's stable suite changes only at a point release, and so does its
# InRelease: BuildKit keys this ADD's cache to the file's content, so the
# upgrade and the installs here rerun at the first release after each point
# release (AFK-9643). The upgrade takes main's fixes the pinned base predates,
# and az, gh and Terraform come at their makers' newest then, at or above the
# floors, so the daily step below reads only the suites that move between
# point releases.
ADD https://deb.debian.org/debian/dists/trixie/InRelease /usr/local/share/afk/trixie.InRelease
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg git python3 jq less unzip procps bash-completion awscli \
  && install -d -m 755 /etc/apt/keyrings \
  && curl -fsSL https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor -o /etc/apt/keyrings/microsoft.gpg \
  && echo "deb [arch=$TARGETARCH signed-by=/etc/apt/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli/ bookworm main" > /etc/apt/sources.list.d/azure-cli.list \
  && printf '%s\n' 'Package: *' 'Pin: origin "packages.microsoft.com"' 'Pin-Priority: -1' '' \
       'Package: azure-cli' 'Pin: origin "packages.microsoft.com"' 'Pin-Priority: 500' > /etc/apt/preferences.d/azure-cli \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
  && echo "deb [arch=$TARGETARCH signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && curl -fsSL https://apt.releases.hashicorp.com/gpg | gpg --dearmor -o /etc/apt/keyrings/hashicorp.gpg \
  && echo "deb [arch=$TARGETARCH signed-by=/etc/apt/keyrings/hashicorp.gpg] https://apt.releases.hashicorp.com trixie main" > /etc/apt/sources.list.d/hashicorp.list \
  && curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | gpg --dearmor -o /etc/apt/keyrings/cloud.google.gpg \
  && echo "deb [arch=$TARGETARCH signed-by=/etc/apt/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" > /etc/apt/sources.list.d/google-cloud-sdk.list \
  && printf '%s\n' 'Package: *' 'Pin: origin "packages.cloud.google.com"' 'Pin-Priority: -1' '' \
       'Package: google-cloud-cli' 'Pin: origin "packages.cloud.google.com"' 'Pin-Priority: 500' > /etc/apt/preferences.d/google-cloud-cli \
  && apt-get update \
  && apt-get install -y --no-install-recommends azure-cli gh terraform google-cloud-cli \
  && for p in "azure-cli $AZURE_CLI_MIN" "gh $GH_MIN" "terraform $TERRAFORM_MIN" "awscli $AWSCLI_MIN" "google-cloud-cli $GCLOUD_MIN"; do \
       set -- $p; v=$(dpkg-query -W -f='${Version}' "$1"); \
       dpkg --compare-versions "$v" ge "$2" || { echo "$1 $v is older than $2" >&2; exit 1; }; done \
  && rm -rf /var/lib/apt/lists/*

# kubectl, helm, kubelogin and bao, each checked against its publisher's checksum.
RUN cd /tmp \
  && curl -fsSLO "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/$TARGETARCH/kubectl" \
  && echo "$(curl -fsSL "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/$TARGETARCH/kubectl.sha256")  kubectl" | sha256sum -c - \
  && install -m 755 kubectl /usr/local/bin/kubectl \
  && curl -fsSLO "https://get.helm.sh/helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" \
  && echo "$(curl -fsSL "https://get.helm.sh/helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz.sha256")  helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" | sha256sum -c - \
  && tar -xzf "helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" && install -m 755 "linux-$TARGETARCH/helm" /usr/local/bin/helm \
  && curl -fsSLO "https://github.com/Azure/kubelogin/releases/download/$KUBELOGIN_VERSION/kubelogin-linux-$TARGETARCH.zip" \
  && echo "$(curl -fsSL "https://github.com/Azure/kubelogin/releases/download/$KUBELOGIN_VERSION/kubelogin-linux-$TARGETARCH.zip.sha256" | cut -d' ' -f1)  kubelogin-linux-$TARGETARCH.zip" | sha256sum -c - \
  && unzip -q "kubelogin-linux-$TARGETARCH.zip" && install -m 755 "bin/linux_$TARGETARCH/kubelogin" /usr/local/bin/kubelogin \
  && curl -fsSLO "https://github.com/openbao/openbao/releases/download/v$OPENBAO_VERSION/openbao_${OPENBAO_VERSION}_linux_$TARGETARCH.tar.gz" \
  && curl -fsSL "https://github.com/openbao/openbao/releases/download/v$OPENBAO_VERSION/checksums.txt" | grep " openbao_${OPENBAO_VERSION}_linux_$TARGETARCH.tar.gz\$" | sha256sum -c - \
  && tar -xzf "openbao_${OPENBAO_VERSION}_linux_$TARGETARCH.tar.gz" bao && install -m 755 bao /usr/local/bin/bao \
  && rm -rf /tmp/*

# The upgrade takes trixie-security's and trixie-updates' fixes since the
# apt step above (AFK-7781), as the hub stage's does (AFK-6164). The release
# train names the UTC day in AFK_APT_DAY, which keys BuildKit's cache for this
# step to it, so a day's first release upgrades and the rest that day reuse
# it: a fix Debian ships reaches the image by the next day's first release
# (AFK-7910). It reads those two suites alone (AFK-9643): trixie's own moves
# only with the InRelease above, and the makers' repositories go unread, so
# az, gh and Terraform stay at the apt step's. Before the agent's files, so a
# change to them leaves it cached.
ARG AFK_APT_DAY=unknown
RUN sed 's/^Suites: trixie trixie-updates$/Suites: trixie-updates/' /etc/apt/sources.list.d/debian.sources > /tmp/afk-fixes.sources \
  && test "$(grep '^Suites:' /tmp/afk-fixes.sources | sort | tr '\n' ' ')" = "Suites: trixie-security Suites: trixie-updates " \
  && mkdir /tmp/afk-no-parts \
  && fixes="-o Dir::Etc::SourceList=/tmp/afk-fixes.sources -o Dir::Etc::SourceParts=/tmp/afk-no-parts" \
  && apt-get $fixes update \
  && apt-get $fixes upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* /tmp/afk-fixes.sources /tmp/afk-no-parts

# The person's user: uid 1000, the node image's own, renamed, with the
# pod's memory-backed home.
RUN usermod -l afk -d /home/afk node && groupmod -n afk node

# The agent and every file it imports, run by Node as they stand. A new import
# of the agent's comes here too: src/lib/shell-image.test.ts fails until it does.
COPY --from=pty /opt/afk-shell /opt/afk-shell
COPY shell-agent/agent.mts /opt/afk-shell/shell-agent/agent.mts
COPY src/lib/shell-host.ts src/lib/shell-wire.ts src/lib/shell-agent-core.ts src/lib/remove-tree.ts src/lib/work-class.ts /opt/afk-shell/src/lib/
# The exec call in the installation's kube contexts (AFK-4805): signs the
# person in by device code on their first kubectl call, then hands kubectl
# kubelogin's token. flock, which it locks with, is util-linux's.
COPY --chmod=755 images/shell/afk-kube-signin /usr/local/bin/afk-kube-signin
# Readline's settings for every bash in the pod: bracketed paste on, its
# highlight off, so Enter never writes a placed command again (AFK-6417).
# Appended, so Debian's own lines stay; a person's ~/.inputrc still wins.
COPY images/shell/inputrc /tmp/afk-inputrc
RUN cat /tmp/afk-inputrc >> /etc/inputrc && rm /tmp/afk-inputrc
# Each tool runs once, whole: no `| head`, which pipefail fails as SIGPIPE.
RUN chmod -R a+rX /opt/afk-shell \
  && git --version && az version -o tsv >/dev/null && gh --version >/dev/null && aws --version >/dev/null && gcloud --version >/dev/null && command -v awk >/dev/null && terraform version >/dev/null \
  && kubectl version --client && helm version --short && kubelogin --version >/dev/null && flock --version && test -x /usr/local/bin/afk-kube-signin && bao version && python3 --version && node --version

ENV HOME=/home/afk SHELL=/bin/bash LANG=C.UTF-8
USER 1000:1000
WORKDIR /home/afk
CMD ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "/opt/afk-shell/shell-agent/agent.mts", "serve"]
