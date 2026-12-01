# afk's toolchain (AFK-1070): Node 24 on the base afk's checks run on, and pnpm at
# package.json's packageManager, ahead of the base image's own on PATH. Debian 13
# (trixie), by digest (AFK-4170), the same image as .afk/checks.yaml's: 5.2.5-24-trixie.
# By digest alone, since the devcontainers CLI the cell builds with can't parse a tag
# and a digest together (AFK-4649).
FROM mcr.microsoft.com/devcontainers/javascript-node@sha256:2015e2c863cb1e608bc0876860dd063cdb9e3d9a02dca63d1c2fce8fad02d088
ARG TARGETARCH
# kubectl within one minor of both clusters afk's sessions reach (AFK-1933): AKS
# on 1.36, an OVH cell on 1.35.
ARG KUBECTL_VERSION=v1.36.6
ARG HELM_VERSION=v4.3.1
# Playwright's headless shell for afk's e2e specs, run from a Do's pod against a
# pinned copy (AFK-5158): the version package.json pins for @playwright/test, as
# the e2e check's image in .afk/checks.yaml is, which a guard holds together
# (src/lib/playwright-versions.test.ts).
ARG PLAYWRIGHT_VERSION=1.64.1
SHELL ["/bin/bash", "-eo", "pipefail", "-c"]

RUN su node -c "npm install -g pnpm@10.34.9"

# kubectl and helm, for afk's sessions in a cell (AFK-1933), each checked
# against its publisher's checksum, as the shell image's are.
RUN cd /tmp \
  && curl -fsSLO "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/$TARGETARCH/kubectl" \
  && echo "$(curl -fsSL "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/$TARGETARCH/kubectl.sha256")  kubectl" | sha256sum -c - \
  && install -m 755 kubectl /usr/local/bin/kubectl \
  && curl -fsSLO "https://get.helm.sh/helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" \
  && echo "$(curl -fsSL "https://get.helm.sh/helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz.sha256")  helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" | sha256sum -c - \
  && tar -xzf "helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" && install -m 755 "linux-$TARGETARCH/helm" /usr/local/bin/helm \
  && rm -rf /tmp/*

# The headless shell only, as the runner image's for Playwright MCP, with the
# libraries it asks Debian for. In the image, not a pod's home, which is a disk
# of the pod's own. A session's commands and a person's terminal in a pod get
# the image's ENV (AFK-5869), so the path is set here alone.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npx -y "playwright@$PLAYWRIGHT_VERSION" install --with-deps --only-shell chromium \
  && chmod -R a+rX /opt/ms-playwright \
  && rm -rf /var/lib/apt/lists/* /root/.npm

# The upgrade takes trixie-security's fixes the pinned base predates (AFK-7781),
# as the hub stage's does (AFK-6164). devcontainer.json names the UTC day the
# cell's builder names in AFK_APT_DAY, which keys BuildKit's cache for this
# step to it, and the hub builds every toolchain again each day (AFK-10753),
# so a day's first build takes what Debian has shipped by then.
ARG AFK_APT_DAY=unknown
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*
