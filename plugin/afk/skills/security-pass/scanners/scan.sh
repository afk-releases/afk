#!/bin/sh
# scan.sh <clone> <out>: the security pass's four scanners over <clone>, each
# report written to <out>, where no container runtime runs them, as in a cell
# pod (AFK-6886). The same versions as the skill's pinned images, as release
# binaries the runner's mise installs from mise.toml beside this file: its
# mise.lock pins each download's SHA-256, and Semgrep's Python packages by
# hash, and mise refuses anything that doesn't match. The first run installs
# them, in a minute or two.
#
# Semgrep's rules are semgrep-rules at $RULES, never the registry's moving
# p/default: name that SHA and $SEMGREP_DIRS in the pass's record. The rules
# and Trivy's database go under $HOME, on the pod's disk, since /tmp is
# capped at 4 GiB. Semgrep runs on one job, under two thirds of the memory
# the pod has free as it starts (AFK-5722, AFK-8997, semgrep-memory.sh):
# 716 MiB in a 1.5 GiB role pod holding the session's 0.45 GiB, more in a
# larger one.
set -u

[ $# -eq 2 ] || { echo "usage: scan.sh <clone> <out>" >&2; exit 2; }
S=$(cd "$(dirname "$0")" && pwd)
C=$(cd "$1" && pwd)
mkdir -p "$2"
O=$(cd "$2" && pwd)
RULES=a5ad1714f00c9f7fde980cab0ea1d6dc6d414fd2
R="$HOME/.cache/semgrep-rules"
SEMGREP_DIRS=${SEMGREP_DIRS:-generic bash dockerfile yaml json terraform javascript typescript python go}

# mise -C runs each from this directory, so every path above is absolute.
x() { mise -C "$S" exec -- "$@"; }

# Dependencies: every lockfile, against osv.dev. It exits 1 when it finds
# some, and 128 where there is no lockfile.
x osv-scanner scan source -r "$C" --format json --output-file "$O/osv.json"
echo "osv-scanner exited $?"

# Static analysis: Semgrep CE, no metrics sent.
[ -d "$R" ] || git clone -q --filter=blob:none https://github.com/semgrep/semgrep-rules "$R"
git -C "$R" checkout -q "$RULES"
configs=""
for d in $SEMGREP_DIRS; do configs="$configs --config $R/$d"; done
# Free memory read now from the pod's cgroup; with no limit to read, Semgrep's
# own default, none.
. "$S/semgrep-memory.sh"
mem=$(semgrep_memory)
echo "semgrep: ${mem:-no --max-memory, the pod has no limit to read}"
# shellcheck disable=SC2086 # one word per --config and directory, and the memory flag
x semgrep scan -j 1 $mem --metrics off --json --output "$O/semgrep.json" $configs "$C"
echo "semgrep exited $?"

# Secrets, across the whole history, redacted so none reaches a transcript.
x gitleaks git "$C" --redact --no-banner --report-format json --report-path "$O/gitleaks.json" --exit-code 0
echo "gitleaks exited $?"

# Infrastructure as code and Dockerfiles. Trivy's database is fetched first,
# from Google's mirror and then GitHub's until one answers (AFK-11215):
# Trivy itself asks GitHub's only on the mirror's own temporary error, so a
# proxy that refuses the mirror failed the scan. A fresh one in the cache is
# kept. `trivy fs` reads no JAR, so it never needs the Java DB.
T="$HOME/.cache/trivy"
for r in mirror.gcr.io/aquasec/trivy-db:2 ghcr.io/aquasecurity/trivy-db:2; do
  x trivy fs --quiet --cache-dir "$T" --download-db-only --db-repository "$r" && break
done &&
  x trivy fs --cache-dir "$T" --skip-db-update --scanners misconfig,vuln --format json --output "$O/trivy.json" "$C"
echo "trivy exited $?"
