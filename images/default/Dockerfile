# afk's default toolchain (AFK-641): Debian with the devcontainers' own user (vscode, uid 1000),
# and what every product's sessions reach for. See devcontainer.json beside it.
#
# Everything is here rather than in a devcontainer feature, so a cell's BuildKit builds it as a
# plain Dockerfile for arm64 and amd64 (AFK-811). A hub's release train builds it (src/lib/cells/release.ts);
# the Mac no longer does (AFK-2139).
# Debian 13 (trixie), by version and digest (AFK-4170): bookworm's open findings have no fix there.
FROM mcr.microsoft.com/devcontainers/base:2.2.5-trixie@sha256:71b6fe7c4e07ec747a94a72b2a17f2f8c286eaa7b1c59862888df764efb8b6c6

# The installation's CA, where a proxy of its own inspects TLS (AFK-2633): a
# secret deploy/local/images.sh gives only where AFK_CA_BUNDLE names one, so
# an image built for that installation trusts it. Absent, nothing changes.
RUN --mount=type=secret,id=afk-ca \
  if [ -s /run/secrets/afk-ca ]; then \
    mkdir -p /usr/local/share/ca-certificates && cp /run/secrets/afk-ca /usr/local/share/ca-certificates/afk-install.crt \
    && if command -v update-ca-certificates >/dev/null; then update-ca-certificates >/dev/null; fi; \
  fi

# Debian's stable suite changes only at a point release, and so does its
# InRelease: BuildKit keys this ADD's cache to the file's content, so the
# upgrade and the installs below rerun at the first release after each point
# release (AFK-9643). The upgrade takes main's fixes the pinned base predates,
# and gh comes at its maker's newest then, so the daily step at the end reads
# only the suites that move between point releases.
ADD https://deb.debian.org/debian/dists/trixie/InRelease /usr/local/share/afk/trixie.InRelease
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends \
       python3 python3-venv jq bind9-dnsutils whois openssl unzip zip xz-utils make build-essential \
  && rm -rf /var/lib/apt/lists/*

# The GitHub CLI, from GitHub's own apt repository (it was the github-cli feature),
# at or above GH_MIN, the shell image's floor: the build fails below it, and
# raising it runs this step again rather than reusing its cache (AFK-14352).
ARG GH_MIN=2.108.0
RUN install -d -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && v=$(dpkg-query -W -f='${Version}' gh) \
  && { dpkg --compare-versions "$v" ge "$GH_MIN" || { echo "gh $v is older than $GH_MIN" >&2; exit 1; }; } \
  && rm -rf /var/lib/apt/lists/*

# The upgrade takes trixie-security's and trixie-updates' fixes since the
# installs above (AFK-7781), as the hub stage's does (AFK-6164). The release
# train names the UTC day in AFK_APT_DAY, which keys BuildKit's cache for this
# step to it, so a day's first release upgrades and the rest that day reuse
# it: a fix Debian ships reaches the image by the next day's first release
# (AFK-7910). It reads those two suites alone (AFK-9643): trixie's own moves
# only with the InRelease above, and its 9.7 MB index is what an emulated
# amd64 build spent longest unpacking. gh's repository goes unread, so gh
# stays at its install step's. Last, so the installs above stay cached.
ARG AFK_APT_DAY=unknown
RUN sed 's/^Suites: trixie trixie-updates$/Suites: trixie-updates/' /etc/apt/sources.list.d/debian.sources > /tmp/afk-fixes.sources \
  && test "$(grep '^Suites:' /tmp/afk-fixes.sources | sort | tr '\n' ' ')" = "Suites: trixie-security Suites: trixie-updates " \
  && mkdir /tmp/afk-no-parts \
  && fixes="-o Dir::Etc::SourceList=/tmp/afk-fixes.sources -o Dir::Etc::SourceParts=/tmp/afk-no-parts" \
  && apt-get $fixes update \
  && apt-get $fixes upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* /tmp/afk-fixes.sources /tmp/afk-no-parts

# Its config names the user sessions run as, vscode's 1000:1000, which a pinned
# copy of afk reads from its release (AFK-4392); every session pod sets the same.
USER 1000:1000
