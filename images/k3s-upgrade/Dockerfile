# The k3s upgrade image (AFK-13696): the k3s binary at the version an
# installation's afk-deploy pins, and node.sh, which k3s's
# system-upgrade-controller runs on the node from a Plan, to put that binary
# in place of the node's own or to reboot the node. The release train builds
# it beside afk's other images, but only where afk-deploy's main pins k3s in
# `<release target dir>/k3s.env`, with these four args read from there
# (src/lib/cells/release.ts); a hub delivery publishes it as afk/k3s-upgrade.
#
# The binary comes from k3s's GitHub release through images/fetch.sh, which
# refuses one whose sha256 isn't the pin's, so a build never carries a k3s
# the pin didn't name. Built for the platforms the pin gives a checksum.

ARG NODE_IMAGE=node:24.22.2-bookworm@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413
ARG BUSYBOX_IMAGE=busybox:1.37-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478

FROM ${NODE_IMAGE} AS k3s
ARG TARGETARCH
ARG K3S_VERSION
ARG K3S_SHA256_AMD64
ARG K3S_SHA256_ARM64
COPY images/fetch.sh /tmp/fetch.sh
RUN case "$TARGETARCH" in amd64) a=k3s; sum=$K3S_SHA256_AMD64 ;; arm64) a=k3s-arm64; sum=$K3S_SHA256_ARM64 ;; *) echo "no k3s for $TARGETARCH" >&2; exit 1 ;; esac \
  && [ -n "$K3S_VERSION" ] && [ -n "$sum" ] || { echo "k3s.env pins no version or no sha256 for $TARGETARCH" >&2; exit 1; } \
  && sh /tmp/fetch.sh "https://github.com/k3s-io/k3s/releases/download/$(echo "$K3S_VERSION" | sed 's/+/%2B/')/$a" /k3s "$sum" \
  && chmod 755 /k3s

FROM ${BUSYBOX_IMAGE}
COPY --from=k3s /k3s /opt/k3s
COPY images/k3s-upgrade/node.sh /bin/node.sh
ENTRYPOINT ["/bin/sh", "/bin/node.sh"]
