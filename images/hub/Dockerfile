# syntax=docker/dockerfile:1
#
# afk's hub image (AFK-810): afk's server as the `afk-hub` chart runs it, a
# Next standalone build, for linux/arm64 and linux/amd64 (AFK-12417). It runs with AFK_HUB=1 (src/lib/hub.ts):
# no sessions, nothing that shells out to a Mac's tools, and the front door as
# its only way in. git is here for afk's git remote (`git http-backend`) and
# its lander, and ssh-keygen (openssh-client) for the lander's signing key and
# signatures, whose checks run in cells (AFK-812). kubectl, helm, curl and
# python3 are a Helm target's tools, for the hub's own deliveries (AFK-1932).
# kiro-cli and its v3 engine run afk's own one-turn model calls on a Kiro
# account (AFK-7009, src/lib/one-turn.ts), at the runner image's pin, beside
# afk's scripted ACP agent, which stands in for it on a fixture board.
#
# It also holds the fixture board's seed (scripts/hub-seed.mts), bundled into
# seed/hub-seed.mjs beside the server's own node_modules, which the chart runs
# as the server's init step, and seed/cell-join-token.mjs, which mints a
# cell's join token for deploy/cell/install.sh (AFK-811).
#
# tini is the container's pid 1 and the server its child (AFK-6670), so an
# orphan the kernel hands to pid 1, such as a command of an exec relay that
# died first or a git that detached, is reaped rather than left a zombie.
# A container that names its own `command:` (the chart's init steps, a
# Job's) skips the ENTRYPOINT and runs as it did.
#
# Built from a landed commit, never a working tree, by deploy/hub/image.sh,
# which names the commit in AFK_BUILD_VERSION and pushes it to the hub's Zot. AFK-638 moves the build into Dev Squad's cell.
#
# Two platforms with one `next build` (AFK-12417): the `build` stage runs on
# the builder's own platform ($BUILDPLATFORM) and names no target, so
# BuildKit runs it once for both, never under QEMU. Its install holds both
# architectures' optional packages, and `server` takes the target's out of
# the standalone tree (images/hub/natives.mjs), with node-pty's binding
# compiled on the target's platform in `pty`. The base, its apt step,
# kubectl, helm and kiro-cli are taken per platform, as before.

# Debian 13 (trixie), by version and digest, the index for every platform
# (AFK-4170, AFK-4080): bookworm's open findings have no fix there.
ARG NODE_IMAGE=node:24.22.2-trixie@sha256:8c761eca2bf7eec965f946cf47b8090143cb41f45f2f8699af0cc0298d2d2d19
ARG KIRO_NODE_IMAGE=node:24.22.2-bookworm@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413
ARG NODE_SLIM_IMAGE=node:24.22.2-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446

# agent-sandbox's release manifest, at the pin deploy/integration/chart's
# values name (AFK-5995): integration's sandbox-install Job copies it from
# this image rather than fetching it at every install, and checks it against
# agentSandbox.sha256 there too. images/fetch.sh tries GitHub's 504s again
# for up to 30 minutes, beside the build stage, which takes longer.
FROM ${NODE_IMAGE} AS agent-sandbox
ARG AGENT_SANDBOX_VERSION=v1.0.13
ARG AGENT_SANDBOX_SHA256=3d474efa7e5b5dae38e912d72ee1da9168ca5accf4c4dd3b029de320c48d7a25
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
COPY images/fetch.sh /tmp/fetch.sh
RUN mkdir -p "/out/$AGENT_SANDBOX_VERSION" \
  && sh /tmp/fetch.sh "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/$AGENT_SANDBOX_VERSION/sandbox-with-extensions.yaml" \
       "/out/$AGENT_SANDBOX_VERSION/sandbox-with-extensions.yaml" "$AGENT_SANDBOX_SHA256" \
  && chmod -R a+rX /out

# kiro-cli and its v3 engine (AFK-7009): the runner image's kiro stage,
# line for line and on the same base image, so a build takes the layer the
# runner's build made rather than fetching kiro-cli again, which a fenced
# BuildKit can't (images/runner/kiro-cli.test.ts holds the two together).
# The hub is a glibc image, so the engine's Node runs as it is.
FROM ${KIRO_NODE_IMAGE} AS kiro
ARG TARGETARCH
ARG KIRO_VERSION=3.2.1
ARG KIRO_SHA256_ARM64=3bd5bf5d03c7163a777e7da013106e66330954c1b25821f281fa145faf7ba308
ARG KIRO_SHA256_AMD64=4678e10e71591a7ab43509ea0168922a94cc5d71a86646e19ff4c596d15f2038
ARG SSL_CERT_FILE
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
COPY images/fetch.sh /tmp/fetch.sh
RUN case "$TARGETARCH" in arm64) a=aarch64; sum=$KIRO_SHA256_ARM64 ;; amd64) a=x86_64; sum=$KIRO_SHA256_AMD64 ;; *) echo "no kiro-cli for $TARGETARCH" >&2; exit 1 ;; esac \
  && sh /tmp/fetch.sh "https://prod.download.cli.kiro.dev/stable/$KIRO_VERSION/kirocli-$a-linux-musl.tar.gz" /tmp/kiro.tgz "$sum" \
  && mkdir -p /tmp/kiro /kiro && tar -xzf /tmp/kiro.tgz -C /tmp/kiro \
  && grep -qx "BUILD_TARGET_TRIPLE=$a-unknown-linux-musl" /tmp/kiro/kirocli/BUILD-INFO \
  && install -m 755 /tmp/kiro/kirocli/bin/kiro-cli /kiro/kiro-cli \
  && /kiro/kiro-cli --version | grep -qx "kiro-cli $KIRO_VERSION" \
  && { env -u http_proxy -u https_proxy -u no_proxy -u NO_PROXY HOME=/tmp/kiro-home KIRO_API_KEY=ksk_unpack_only \
       HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 KIRO_DISABLE_TELEMETRY=1 \
       timeout 300 /kiro/kiro-cli acp </dev/null >/dev/null 2>&1 || true; } \
  && share=/tmp/kiro-home/.local/share/kiro-cli \
  && mv "$share/node" /kiro/node \
  && for d in "$share"/kas/"$KIRO_VERSION"-*; do if [ -d "$d" ]; then mv "$d" /kiro/kas; fi; done \
  && test -f /kiro/kas/node_modules/@kiro/agent/dist/server/acp-server.js \
  && rm -rf /tmp/kiro /tmp/kiro.tgz /tmp/kiro-home \
  && du -sh /kiro/kiro-cli /kiro/node /kiro/kas

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
# next build's own type check runs only where AFK_BUILD_SKIP_TYPES=0 asks for
# it, and then needs a bigger heap through NODE_OPTIONS (next.config.ts,
# AFK-12411): every commit on main has passed the lander's `types`. The
# release train still sets 1 (AFK-3133), which is now the default.
ARG AFK_BUILD_SKIP_TYPES=
ARG ESBUILD_VERSION=0.25.11
# A fenced build reaches out only through its proxy, which BuildKit passes as
# http(s)_proxy, and Node's own fetch (Corepack's download of pnpm) reads those
# only with NODE_USE_ENV_PROXY. Without a proxy it does nothing (AFK-1899).
ENV PNPM_HOME=/pnpm CI=1 NODE_USE_ENV_PROXY=1
# Node's own roots don't hold the installation's CA: images.sh names its file here where it gives one.
ARG NODE_EXTRA_CA_CERTS
# The installation's CA, where a proxy of its own inspects TLS (AFK-2633): a
# secret deploy/local/images.sh gives only where AFK_CA_BUNDLE names one, so
# an image built for that installation trusts it. Absent, nothing changes.
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
RUN corepack enable && npm install -g "esbuild@${ESBUILD_VERSION}"
WORKDIR /src
# patches/ holds afk's patch of postgres.js (AFK-10799), which the lockfile
# names and the install applies.
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
# Every platform's optional packages, the target's taken out in `server`
# (AFK-12417). next.config.ts traces each one installed beside sharp and the
# agent SDK.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --cpu=arm64 --cpu=x64 --os=linux --libc=glibc
# node-pty's source and node-addon-api beside it, which `pty` compiles for
# the target: the install compiled it for the builder's platform alone.
RUN mkdir -p /pty/node_modules && cp -rL "$(readlink -f node_modules/node-pty)/../." /pty/node_modules/ \
  && rm -rf /pty/node_modules/node-pty/build /pty/node_modules/node-pty/prebuilds
COPY . .
# The commit, which the server reports as its version. Declared here rather
# than at the top of the stage, since BuildKit keys every RUN after an ARG to
# it: the steps above stay cached until package.json or pnpm-lock.yaml
# change (AFK-7910), and every step from here runs at each commit.
ARG AFK_BUILD_VERSION=unknown
# HARNESS_DB=pglite: (AFK-638, AFK-794): a store in memory of its own, should
# a page-data worker send one a statement. None does, and with NEXT_PHASE set
# the worker opens no store until one is sent (AFK-4381). The image never
# reads it.
# AFK_BUILD_CPUS=1 (AFK-4216): one page-data worker, as e2e/serve.sh builds.
# Each worker is a Node process holding afk's server modules and a store, and
# with two the build passed the cell BuildKit's 10Gi in page data.
# AFK_BUILD_CACHE=0 (AFK-13158): no Turbopack filesystem cache, which this
# build, always from a fresh tree, never reads back, and which next.config.ts
# says held 1.3 to 1.6 GiB of its peak.
# build-memory.mjs logs the step's memory every 10 s and its peak at the end.
RUN NODE_ENV=production HARNESS_DB="pglite:" AFK_BUILD_CPUS=1 AFK_BUILD_CACHE=0 AFK_BUILD_VERSION="${AFK_BUILD_VERSION}" AFK_BUILD_SKIP_TYPES="${AFK_BUILD_SKIP_TYPES}" node images/hub/build-memory.mjs pnpm build
# The server chunks' source maps beside them in the standalone tree, which
# traces none: the stall profile names afk's own frames through them
# (src/lib/stall-profile.ts, AFK-6139). Each is stripped to the sources and
# mappings the profile reads, its names and sourcesContent gone, since the
# release-image scan read a map's names as a key (AFK-13722).
RUN cd .next && find server -name '*.js.map' -exec cp --parents {} standalone/.next/ \; && echo "server source maps: $(find standalone/.next/server -name '*.js.map' | wc -l)"
RUN node images/hub/strip-maps.mjs .next/standalone/.next/server
# The keys next build makes at random, zeroed, so a published release carries none (AFK-12416).
RUN node images/hub/zero-keys.mjs .next/standalone/.next
RUN esbuild scripts/hub-seed.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/hub-seed.mjs \
      --external:@anthropic-ai/claude-agent-sdk --external:sharp --external:node-pty \
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
# The kill switch for when the board is down (AFK-1062): kubectl exec it beside the server.
# The agent SDK is bundled in, not external: the standalone server's node_modules has no
# top-level link to it, and an ESM bundle imports every external at load (AFK-1476).
RUN esbuild scripts/kill-switch.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/kill-switch.mjs \
      --external:sharp --external:node-pty \
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
# Resting M5 sessions' transcripts into the hub's store at the switch (AFK-2539): kubectl exec -i it beside the server.
RUN esbuild scripts/carry-transcripts.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/carry-transcripts.mjs \
      --external:sharp --external:node-pty \
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
# afk's git remote into the hub's at the switch (AFK-3357): kubectl exec -i it beside the server.
RUN esbuild scripts/carry-git.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/carry-git.mjs \
      --external:sharp --external:node-pty \
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
# An installation's move archive (AFK-2636): the export Job's and the import pod's command, and export.sh --new-keys's beside the server.
RUN esbuild scripts/move-archive.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/move-archive.mjs
# A cell's join token, for an operator's install (AFK-811, deploy/cell/install.sh),
# which stores the cell's wildcard domain in the store where one is named
# (AFK-7716), so it is bundled as the seed is.
RUN esbuild scripts/cell-join-token.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/cell-join-token.mjs \
      --external:@anthropic-ai/claude-agent-sdk --external:sharp --external:node-pty \
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
# A release's copy from one Zot to another (AFK-9501), which the server starts beside itself for a full
# copy's images and a rehearsal hub's release, so no byte of it passes through the server's thread.
# It imports Node alone, so it bundles with no externals.
RUN esbuild scripts/release-copy.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/release-copy.mjs
# The release-image scan's reader (AFK-12416), as the copy is: Node and image-read.ts alone.
RUN esbuild scripts/image-scan.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/image-scan.mjs
# A released version's copy to an outside registry (AFK-12419), as the copy between Zots is: Node,
# zot-copy.ts and the registry-*.ts files it runs alone.
RUN esbuild scripts/registry-copy.mts --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/seed/registry-copy.mjs
# afk's scripted ACP agent, which a fixture board's Kiro stand-in runs in kiro-cli's place (AFK-7009): one file,
# at the path the server starts it from (runner/kiro-scripted.mjs beside the server).
RUN esbuild runner/kiro-scripted.mjs --bundle --platform=node --format=esm --target=node24 \
      --outfile=/src/hub-runner/kiro-scripted.mjs

# The image's own build context as a source archive (AFK-12618): a staging
# hub builds it as a release in its cell, under the cell agent this release
# brought (src/lib/soak-build.ts). The release train's context is the
# commit's tree with its chart stamped, so this is that tree; a build from a
# working tree leaves out its git, installs and builds. Made once, on the
# builder's platform.
FROM --platform=$BUILDPLATFORM ${NODE_SLIM_IMAGE} AS source
COPY . /source
RUN tar -C /source --exclude=./.git --exclude=./node_modules --exclude=./.next --sort=name --owner=0 --group=0 --numeric-owner -czf /source.tgz . \
  && ls -l /source.tgz

# node-pty's binding on the target's platform, under QEMU where that isn't
# the builder's: one C++ file, by the package's own node-gyp rebuild and the
# cleanup its install runs, against the base's own Node headers.
FROM ${NODE_IMAGE} AS pty
COPY --from=build /pty /pty
RUN cd /pty/node_modules/node-pty \
  && node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --nodedir=/usr/local >/dev/null \
  && node scripts/post-install.js >/dev/null && ls -l build/Release

# The standalone server for the target, made on the builder's platform:
# natives.mjs drops the packages for another cpu, swaps in `pty`'s binding,
# and fails where an ELF file for another machine is left.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS server
ARG TARGETARCH
COPY --from=build /src/.next/standalone /server
COPY --from=pty /pty/node_modules/node-pty/build/Release /pty-release
COPY images/hub/natives.mjs /tmp/natives.mjs
RUN node /tmp/natives.mjs "$TARGETARCH" /server /pty-release

FROM ${NODE_SLIM_IMAGE} AS hub
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.37.4
ARG HELM_VERSION=v4.3.3
# The installation's CA, where a proxy of its own inspects TLS (AFK-2633): a
# secret deploy/local/images.sh gives only where AFK_CA_BUNDLE names one, so
# an image built for that installation trusts it. Absent, nothing changes.
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
# Where the image has no ca-certificates yet, apt's install of it picks the CA up.
# The upgrade takes trixie-security's fixes the pinned base predates, such as
# zlib's and apt's (AFK-6164). The release train names the UTC day in
# AFK_APT_DAY, which keys BuildKit's cache for this step and those after it to
# the day, as the default and shell images' upgrades are (AFK-7910): a day's
# first build upgrades, and takes a fix Debian has shipped by then, at the cost
# of the apt step and the kubectl and helm fetches once a day. Not the commit,
# which would run them at every build for nothing Debian ships.
ARG AFK_APT_DAY=unknown
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends git ca-certificates openssl openssh-client curl python3 tini \
  && rm -rf /var/lib/apt/lists/*
# A Helm target's tools (AFK-1932): the hub evaluates and verifies its own
# `hub` and `hub-bundle` deliveries here, and applies them in a Job on this
# image (src/lib/delivery/helm.ts). The install scripts run kubectl, helm,
# curl and python3. Each binary is checked against its publisher's checksum,
# at the versions the shell image pins.
RUN cd /tmp \
  && curl -fsSLO "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/$TARGETARCH/kubectl" \
  && echo "$(curl -fsSL "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/linux/$TARGETARCH/kubectl.sha256")  kubectl" | sha256sum -c - \
  && install -m 755 kubectl /usr/local/bin/kubectl \
  && curl -fsSLO "https://get.helm.sh/helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" \
  && echo "$(curl -fsSL "https://get.helm.sh/helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz.sha256")  helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" | sha256sum -c - \
  && tar -xzf "helm-$HELM_VERSION-linux-$TARGETARCH.tar.gz" && install -m 755 "linux-$TARGETARCH/helm" /usr/local/bin/helm \
  && rm -rf /tmp/*
WORKDIR /app
COPY --from=server --chown=node:node /server ./
COPY --from=build --chown=node:node /src/.next/static ./.next/static
COPY --from=build /src/public ./public
COPY --from=build /src/seed ./seed
COPY --from=build /src/hub-runner/kiro-scripted.mjs ./runner/kiro-scripted.mjs
# kiro-cli, through the runner image's own wrapper, at the path afk's server starts it from (AFK-7009).
COPY --from=kiro /kiro /opt/afk/kiro
COPY images/runner/bin/kiro-cli /opt/afk/bin/kiro-cli
RUN chmod -R a+rX /opt/afk/kiro && /opt/afk/bin/kiro-cli --version && /opt/afk/kiro/node --version
COPY images/hub/console-json.mjs ./console-json.mjs
# The source a staging hub builds as a release (AFK-12618, the `source` stage above).
COPY --from=source /source.tgz ./source.tgz
COPY --from=agent-sandbox /out/ ./agent-sandbox/
# The cell agent's source, which integration's slim cell runs from this image
# (deploy/integration/chart, AFK-4569): its imports beyond these are types.
COPY --from=build /src/cell-agent/*.mts ./cell-agent/
# A seed command that cannot load beside the server fails the build, not the operator (AFK-1476).
RUN node seed/kill-switch.mjs --help >/dev/null && node seed/carry-transcripts.mjs --help >/dev/null && node seed/carry-git.mjs --help >/dev/null && node seed/move-archive.mjs --help >/dev/null && node seed/release-copy.mjs --help >/dev/null && node seed/image-scan.mjs --help >/dev/null && node seed/registry-copy.mjs --help >/dev/null
# HOSTNAME: Kubernetes sets it to the pod's name, which Next would bind.
# KEEP_ALIVE_TIMEOUT: Next's server keeps an idle connection past the door's
# 60 s, so the door closes it first (SERVER_KEEP_ALIVE_MS, src/lib/door-idle.ts, AFK-5409).
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=2350 SHELL=/bin/bash AFK_HUB=1 KEEP_ALIVE_TIMEOUT=75000
# The whole commit, which a cell's release build of source.tgz names (AFK-12618):
# AFK_BUILD_VERSION holds its first 12 characters alone. Last, so nothing
# above is keyed to it.
ARG AFK_BUILD_COMMIT=
ENV AFK_BUILD_COMMIT=${AFK_BUILD_COMMIT}
USER node
EXPOSE 2350 2354
# tini reaps what the server inherits as pid 1 would (AFK-6670, above).
ENTRYPOINT ["/usr/bin/tini", "--"]
# Next's first lines as JSON where the chart asks for JSON logs (AFK-2224).
CMD ["node", "--import", "./console-json.mjs", "server.js"]
