# syntax=docker/dockerfile:1
#
# afk's runner image (AFK-641, part P23 of AFK-634's plan): everything a
# session's pod needs from afk, under /opt/afk, and nothing else. The lander
# builds it from the afk commit it lands (src/lib/agent-images/), so a pod's
# runner always speaks the protocol of the server built from that commit. A
# commit that changes none of what this file copies reuses the runner of the
# last commit that did (keyed by those files' git object ids, AFK-792).
#
# It is never a pod's own image. An init container copies /opt/afk into an
# emptyDir and the session runs in the product's toolchain image, so afk
# landing never rebuilds a product's image and a product's image never has to
# change for afk. To run on any product image (Debian, Ubuntu, Alpine),
# every binary here carries its own loader and libraries: relocate.sh points
# each ELF's interpreter at /opt/afk/lib's ld.so and its runpath at
# /opt/afk/lib, so nothing under /opt/afk reads the product's libc, and
# nothing the product runs reads ours (no LD_LIBRARY_PATH is set).
#
# What it holds is the session's side of the census in AFK-630's record:
#   bin/node, bin/claude          Node and the Agent SDK's Linux CLI
#   app/                          the runner (runner/, src/lib/), the SDK and node-pty
#   app/sealed.node               the runner's seal, PR_SET_DUMPABLE 0 (AFK-9773)
#   plugin/                       the afk plugin
#   bin/playwright-mcp            Playwright MCP, with Chromium and fonts
#   bin/ffmpeg, bin/ffprobe       recordings and clips
#   bin/idb                       the idb client, for the Mac service's simulators
#   bin/psql                      Postgres 18's client
#   bin/vips, bin/vipsthumbnail   the image tool, in place of macOS's sips
#   bin/mise                      each repo's pinned versions, into the product's cache
#   bin/kiro-cli, kiro/           kiro-cli and its v3 engine, unpacked (AFK-6739)
#   bin/kiro-scripted             afk's scripted ACP agent, in kiro-cli's place on a tier (AFK-6741)
#   bin/afk-tool                  afk's tools from a shell, through the session's runner (AFK-7502)
#   bin/buildctl                  the BuildKit client
#   bin/ps, bin/lsof              what the runner's process tree reads
#   bin/certutil                  NSS's, to put the cell gateway's CA where Chromium reads it
#   etc/ssl/certs/                a CA bundle, for images that have none
#
# No secret is built in, and the files are owned by root and readable by all:
# the pod runs as its image's own non-root user. Built for arm64 and amd64
# (AFK-811): Dev Squad's cell is Arm, and an OVH cell is x86.

# Each base by version and digest, the index for every platform (AFK-1149,
# AFK-4080). The build stays on bookworm (AFK-4170): what ships is busybox
# and /opt/afk, with no Debian package database, so trixie would clear no
# finding, and every binary here carries its own libraries anyway. BuildKit
# and uv are by digest too (AFK-5743): buildctl ships, and uv installs the
# Python that does.
ARG NODE_IMAGE=node:24.22.2-bookworm@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413
ARG MUSL_IMAGE=alpine:3.22@sha256:2e0b81d60597f449baa56dc25d355367869d2dca4cd57e866f1e2b52af3eb55f
ARG BUSYBOX_IMAGE=busybox:1.37-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478
ARG BUILDKIT_VERSION=v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
ARG UV_VERSION=0.13.0@sha256:cdc6093146eb3ff6a40107b38f008b789e050e77ad87865e381d9917da55a168

FROM moby/buildkit:${BUILDKIT_VERSION} AS buildkit
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv
FROM ${MUSL_IMAGE} AS musl

# mise, from its GitHub release, in a stage of its own (AFK-5995): BuildKit
# starts it beside the build stage, caches it apart from the lockfile, and
# images/fetch.sh tries GitHub's 504s again for up to 30 minutes. It runs
# beside the build stage's installs, and what follows its COPY there (the
# copies, relocate.sh and the export) takes a few minutes, so the whole stays
# inside the 40 minutes buildctl has for an image (cell-agent/agent.mts).
FROM ${NODE_IMAGE} AS mise
ARG TARGETARCH
ARG MISE_VERSION=v2026.10.7
ARG MISE_SHA256_ARM64=e036eb7bd3ca63e8565497e597967484330a74ff24e9c4c9f2ac41824cbf4090
ARG MISE_SHA256_AMD64=fc5137a3147494e039c3d5fc3d84de354170d7d8dafdb0b5f0b6f3f19d1dd922
ARG SSL_CERT_FILE
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi
COPY images/fetch.sh /tmp/fetch.sh
RUN case "$TARGETARCH" in arm64) a=arm64; sum=$MISE_SHA256_ARM64 ;; amd64) a=x64; sum=$MISE_SHA256_AMD64 ;; *) echo "no mise for $TARGETARCH" >&2; exit 1 ;; esac \
  && sh /tmp/fetch.sh "https://github.com/jdx/mise/releases/download/$MISE_VERSION/mise-$MISE_VERSION-linux-$a-musl" /mise "$sum" \
  && chmod 755 /mise

# kiro-cli and its v3 engine (AFK-6739), from Kiro's release, in a stage of
# their own as mise is. The musl build is one static binary, so it runs on
# any image and relocate.sh leaves it alone. Its v3 engine, a Node and the
# server it runs, is a bundle inside that binary, which kiro-cli unpacks into
# ~/.local/share/kiro-cli at its first start. It is unpacked here instead, by
# starting `kiro-cli acp` once with no way out (a placeholder key, a proxy
# nobody listens on, and stdin closed), and moved to kiro/, so no session
# spends the unpack at its start; bin/kiro-cli points kiro-cli at it. The
# engine's Node is a glibc build (2.25 at the most), so it is relocated with
# the rest.
FROM ${NODE_IMAGE} AS kiro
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

FROM ${NODE_IMAGE} AS build
ARG TARGETARCH
ARG BUILDARCH
ARG IDB_VERSION=1.6.9
ARG PYTHON_VERSION=3.12
SHELL ["/bin/bash", "-eo", "pipefail", "-c"]
# Node's own fetch through a fenced build's proxy, as the hub image has it (AFK-1899).
ENV NODE_USE_ENV_PROXY=1
# Node's and uv's own roots don't hold the installation's CA: images.sh names the files here where it gives one.
ARG NODE_EXTRA_CA_CERTS
ARG SSL_CERT_FILE
# The installation's CA, where a proxy of its own inspects TLS (AFK-2633): a
# secret deploy/local/images.sh gives only where AFK_CA_BUNDLE names one, so
# an image built for that installation trusts it. Absent, nothing changes.
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi

# Postgres 18's client from PGDG, since bookworm's is 15; the rest from Debian.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg patchelf file \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
       ffmpeg postgresql-client-18 libvips-tools procps lsof libnss3-tools \
       fontconfig fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/afk/bin /opt/afk/app /opt/afk/share /opt/afk/etc/fonts

# Node, and the runner's packages from a lockfile of their own (AFK-6337):
# the Agent SDK and node-pty at the versions afk's own lockfile resolves, and
# Playwright MCP at the pin a local session's browser runs (session-specs.ts),
# with every package under them as images/runner/pnpm-lock.yaml has it, which
# afk's overrides and three-day release age resolved.
# images/runner/lockfile.test.ts holds the three files to afk's own. A frozen
# install fails a build whose lockfile no longer matches package.json, and
# pnpm checks each tarball against the lockfile's integrity.
# node-pty is for a person's shell in the pod (AFK-964, src/lib/pod-shell.ts),
# compiled here for this platform since it ships no Linux prebuild; this
# stage's image carries the compiler, and relocate.sh points pty.node at our
# own libraries.
COPY images/runner/package.json images/runner/pnpm-lock.yaml images/runner/pnpm-workspace.yaml /opt/afk/app/
RUN cp "$(command -v node)" /opt/afk/bin/node \
  && corepack enable \
  && cd /opt/afk/app \
  && CI=1 COREPACK_HOME=/tmp/corepack pnpm install --frozen-lockfile --prod --store-dir /tmp/pnpm-store \
  && rm -rf /tmp/corepack /tmp/pnpm-store /root/.cache /root/.local/share/pnpm pnpm-workspace.yaml

# The runner's seal (AFK-9773): a Node-API addon that makes the runner
# non-dumpable as it loads, since a pod's runner holds its session's gateway
# token for its forwarder. Compiled here for this platform, as pty.node is,
# against this Node's own headers, and loaded once, so an addon that doesn't
# load or doesn't seal fails the build rather than every session's start.
COPY images/runner/sealed.c /tmp/sealed.c
RUN gcc -shared -fPIC -O2 -I/usr/local/include/node -DNODE_GYP_MODULE_NAME=sealed -o /opt/afk/app/sealed.node /tmp/sealed.c \
  && /opt/afk/bin/node -e 'const m={exports:{}};process.dlopen(m,"/opt/afk/app/sealed.node");if(m.exports.sealed!==true)process.exit(1)' \
  && rm /tmp/sealed.c

# The CLI, exactly as the SDK's musl package publishes it (AFK-1052): the
# package the lockfile names, whose tarball pnpm checked against the
# lockfile's integrity, copied byte for byte, since Anthropic's terms for
# hosted use say the Claude Code binary must not be modified. Its musl build
# needs nothing but musl, whose loader is its libc, so it runs on any image
# that has musl's loader at the path the binary names,
# /lib/ld-musl-<arch>.so.1. A musl image has its own there; on any other, the
# session's pod mounts this image's lib/ld-musl.so at that path
# (cell-agent/templates.mts), so a musl image's own libc is never shadowed. It
# isn't relocated, and it isn't run through the loader either: that would
# make /proc/self/exe the loader, and a Bun executable reads its payload from
# there. The pod's runner points the SDK at /opt/afk/bin/claude.
COPY --from=musl /lib/ld-musl-*.so.1 /tmp/musl/
RUN case "$TARGETARCH" in arm64) m=aarch64; s=arm64 ;; amd64) m=x86_64; s=x64 ;; *) echo "no runner for $TARGETARCH" >&2; exit 1 ;; esac \
  && install -D /tmp/musl/ld-musl-$m.so.1 /opt/afk/lib/ld-musl.so \
  && cd /opt/afk/app \
  && install -m 755 node_modules/@anthropic-ai/claude-agent-sdk-linux-$s-musl/claude /opt/afk/bin/claude \
  && cmp node_modules/@anthropic-ai/claude-agent-sdk-linux-$s-musl/claude /opt/afk/bin/claude \
  && sha256sum /opt/afk/bin/claude \
  && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-* /tmp/musl \
  && if [ "$TARGETARCH" = "$BUILDARCH" ]; then ln -s /opt/afk/lib/ld-musl.so /lib/ld-musl-$m.so.1 && /opt/afk/bin/claude --version && rm /lib/ld-musl-$m.so.1; \
     else echo "built for $TARGETARCH on $BUILDARCH: the CLI (Bun) crashes under QEMU, so it is run on a real $TARGETARCH node instead"; fi

# Chromium for Playwright MCP, with the libraries it asks Debian for: the
# headless shell only, since a session's browser is always `--headless` (the
# full build would add 400 MB to every pod). The fonts it renders with are
# copied below, with a fontconfig of their own.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/afk/ms-playwright
RUN cd /opt/afk/app \
  && core=$(dirname "$(node -e "console.log(require.resolve('playwright-core/package.json', {paths: [require.resolve('@playwright/mcp')]}))")") \
  && node "$core/cli.js" install --with-deps --only-shell chromium \
  && rm -rf /var/lib/apt/lists/*

# The idb client, on a Python of its own. Installed by uv, with no pip left
# in the Python or the venv (AFK-1150): idb never needs it, and pip's vendored
# urllib3, msgpack and setuptools carry advisories no pip release fixes yet.
COPY --from=uv /uv /usr/local/bin/uv
RUN UV_PYTHON_INSTALL_DIR=/opt/afk/python uv python install "$PYTHON_VERSION" \
  && py=$(UV_PYTHON_INSTALL_DIR=/opt/afk/python uv python find "$PYTHON_VERSION") \
  && uv pip uninstall --python "$py" --break-system-packages pip \
  && "$py" -m venv --without-pip /opt/afk/idb \
  && uv pip install --no-cache --python /opt/afk/idb/bin/python "fb-idb==$IDB_VERSION" \
  && ln -s ../idb/bin/idb /opt/afk/bin/idb

# mise and buildctl are static, and need nothing relocated.
COPY --from=mise /mise /opt/afk/bin/mise
COPY --from=buildkit /usr/bin/buildctl /opt/afk/bin/buildctl
# kiro-cli is static too; its engine's Node and native modules are relocated below.
COPY --from=kiro /kiro /opt/afk/kiro

# The rest of the binaries; the fonts, with a fontconfig that reads them
# (bin/playwright-mcp sets FONTCONFIG_FILE for its Chromium, and nothing else
# sees it); and a CA bundle, which a pod points SSL_CERT_FILE at only where
# its image has none (cell-agent/templates.mts).
RUN cp /usr/bin/ffmpeg /usr/bin/ffprobe /usr/bin/vips /usr/bin/vipsthumbnail /usr/bin/ps /usr/bin/lsof /usr/bin/certutil /opt/afk/bin/ \
  && cp /usr/lib/postgresql/18/bin/psql /opt/afk/bin/psql \
  && cp -r /usr/share/fonts /opt/afk/share/fonts \
  && install -D -m 644 /etc/ssl/certs/ca-certificates.crt /opt/afk/etc/ssl/certs/ca-certificates.crt \
  && printf '%s\n' '<?xml version="1.0"?>' '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">' '<fontconfig>' \
       '  <dir>/opt/afk/share/fonts</dir>' '  <cachedir>/tmp/afk-fontconfig</cachedir>' \
       '  <include ignore_missing="yes">/etc/fonts/conf.d</include>' '</fontconfig>' > /opt/afk/etc/fonts/fonts.conf

# Make it all run from /opt/afk, then check that it does.
COPY images/runner/relocate.sh /tmp/relocate.sh
RUN sh /tmp/relocate.sh /opt/afk \
  && chmod -R a+rX /opt/afk

# afk's own files, in a stage of their own, so they are their own layer in
# the image (AFK-792). Everything above is about 600 MB compressed and the
# same from one landing to the next, so Zot stores it once; afk's files are
# a few MB, and they are all a landing adds. Before, one COPY of all of
# /opt/afk made every landing's runner a new 600 MB blob.
FROM ${BUSYBOX_IMAGE} AS own
COPY runner /own/app/runner
COPY src/lib /own/app/src/lib
COPY design-fonts /own/app/design-fonts
COPY plugin /own/plugin
COPY images/runner/bin/playwright-mcp images/runner/bin/afk-runner-selftest images/runner/bin/claude-scripted images/runner/bin/kiro-cli images/runner/bin/kiro-scripted images/runner/bin/afk-tool /own/bin/
RUN chmod -R a+rX /own \
  && find /own/app/src/lib -name '*.test.ts' -delete

# The image itself: /opt/afk and a shell to copy from it with. A cell's
# session pod mounts it as an image volume and takes its opt/afk, copying
# only the musl loader out of it (AFK-1609, cell-agent/templates.mts's
# runnerTree). Where there are no image volumes (Docker's CRI, a Kata cell),
# an init container runs `cp -RP /opt/afk/. /mnt/afk/` from it, as the pod's
# own user, so nothing tries to keep root's ownership
# (cell-agent/templates.mts).
FROM ${BUSYBOX_IMAGE}
COPY --from=build /opt/afk /opt/afk
COPY --from=own /own/ /opt/afk/
# The CLI's loader where it looks, for the image's own self-test; a pod
# never reads it from here.
COPY --from=musl /lib/ld-musl-*.so.1 /lib/
USER 65534:65534
ENTRYPOINT ["/opt/afk/bin/afk-runner-selftest"]
