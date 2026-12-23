# syntax=docker/dockerfile:1
#
# afk's toolchain builder (AFK-1070): the image a cell builds a product's
# toolchain with, from the devcontainer.json its toolchain repo names. It runs
# as a pod in the client's builds namespace (`<cell>-<client>-builds`), never
# in the cell agent, since a devcontainer build parses the product's own
# files and the agent holds the cell's identity. The pod holds one
# credential, a push sign-in for that build alone, which reaches only
# `products/<slug>/toolchain` through the agent's push forwarder.
#
# What it holds:
#   docker's CLI, with buildx and compose   buildx's remote driver on the cell's
#                                           BuildKit, and Compose's own resolution
#                                           of the files (`compose config`)
#   the devcontainers CLI                   Features and the lock file apply, as
#                                           AFK-641's builds on the M5 did
#   git, Node                               the CLI's own needs
#   /opt/afk-builder/                       images/builder/build.mts, with
#                                           src/lib/agent-images/devcontainer.ts,
#                                           what afk reads from a devcontainer.json,
#                                           and probe.ts, what it reads from the image,
#                                           and src/lib/gateway/base-list.ts, the
#                                           public image registries a registries
#                                           cell drops (AFK-14923)
#
# A platform image, built from a landed afk commit for arm64 and amd64 by
# deploy/cell/platform-images.sh, as the runner and default toolchain are.

# Debian 13 (trixie), by version and digest, the index for every platform
# (AFK-4170, AFK-4080): bookworm's open findings have no fix there.
ARG NODE_SLIM_IMAGE=node:24.22.2-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446
# Docker's CLI image by version and digest too (AFK-5743): its binaries ship
# in this image, so its stage counts as shipping. 29.x (AFK-6293): 28.5.2,
# the last 28.x, carries HIGH and CRITICAL Go findings that 29.x fixes.
ARG DOCKER_VERSION=29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439

FROM docker:${DOCKER_VERSION} AS docker

FROM ${NODE_SLIM_IMAGE}
ARG TARGETARCH
ARG BUILDARCH
# 0.90.0 reads a base named by tag and digest together (AFK-5048);
# src/lib/agent-images/toolchain-base.test.ts copies its image-name parser.
ARG DEVCONTAINERS_CLI_VERSION=0.90.0
# Debian's stable suite changes only at a point release, and so does its
# InRelease: BuildKit keys this ADD's cache to the file's content, so the
# upgrade and the install here rerun at the first release after each point
# release, taking main's fixes the pinned base predates (AFK-9643).
ADD https://deb.debian.org/debian/dists/trixie/InRelease /usr/local/share/afk/trixie.InRelease
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Static binaries: docker's CLI and its plugins need nothing from the image.
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/
# Go's runtime crashes under QEMU (`fatal error: taggedPointerPack`), so the
# binaries are run to check them only where the build isn't emulated, as the
# runner's CLI is.
RUN npm install -g --no-audit --no-fund "@devcontainers/cli@${DEVCONTAINERS_CLI_VERSION}" \
  && rm -rf /root/.npm \
  && if [ "$TARGETARCH" = "$BUILDARCH" ]; then docker buildx version && docker compose version && devcontainer --version; \
     else echo "built for $TARGETARCH on $BUILDARCH: its Go binaries are checked on a real $TARGETARCH node instead"; fi
# The upgrade takes trixie-security's and trixie-updates' fixes since the apt
# step above (AFK-8061), as the default and shell images' does (AFK-7781). The
# release train names the UTC day in AFK_APT_DAY, which keys BuildKit's cache
# for this step to it, so a day's first release upgrades and the rest that day
# reuse it (AFK-7910). It reads those two suites alone, since trixie's own
# moves only with the InRelease above (AFK-9643). Before afk's files, so a
# change to them leaves it cached.
ARG AFK_APT_DAY=unknown
RUN sed 's/^Suites: trixie trixie-updates$/Suites: trixie-updates/' /etc/apt/sources.list.d/debian.sources > /tmp/afk-fixes.sources \
  && test "$(grep '^Suites:' /tmp/afk-fixes.sources | sort | tr '\n' ' ')" = "Suites: trixie-security Suites: trixie-updates " \
  && mkdir /tmp/afk-no-parts \
  && fixes="-o Dir::Etc::SourceList=/tmp/afk-fixes.sources -o Dir::Etc::SourceParts=/tmp/afk-no-parts" \
  && apt-get $fixes update \
  && apt-get $fixes upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* /tmp/afk-fixes.sources /tmp/afk-no-parts
# At their paths in afk's tree, so build.mts imports them as it does there.
COPY src/lib/agent-images/devcontainer.ts src/lib/agent-images/probe.ts /opt/afk-builder/src/lib/agent-images/
COPY src/lib/gateway/base-list.ts /opt/afk-builder/src/lib/gateway/
COPY images/builder/build.mts images/builder/gateway.mts images/builder/registry-mirror.mts /opt/afk-builder/images/builder/
USER node
WORKDIR /home/node
CMD ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "/opt/afk-builder/images/builder/build.mts"]
