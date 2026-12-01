#!/bin/sh
# fetch.sh <url> <file> <sha256>: one pinned release asset, fetched into
# <file> and refused unless its digest is <sha256> (AFK-5995). The runner
# image fetches mise with it and the hub image agent-sandbox's manifest, each
# in a build stage of its own.
#
# GitHub answered release downloads with 504s for 25 minutes at a stretch on
# 9 Nov 2026, with good answers either side, so a fetch that times out, can't
# connect, breaks off or is answered 408, 429 or 5xx is tried again until
# $FETCH_DEADLINE_S seconds (1800) have passed since the first try. Each try
# is held to $FETCH_MAX_TIME seconds (120), or to what is left of the
# deadline, and the tries are $FETCH_GAPS seconds apart (10 20 40 60 120, the
# last repeating). Any other answer, such as a 404, fails at once, and so does
# a proxy's 4xx refusal of the CONNECT: the cell gateway's 403 for a host off
# the allow-list, or its 407 with no token. curl's %{http_connect} is the
# proxy's answer to the CONNECT and %{http_code} the server's, so a refusal
# is told from a reset or a 504 by the first. The rule is
# scripts/diagrams.sh's (AFK-5238), with a deadline for its count of tries.
set -eu

[ $# -eq 3 ] || { echo "usage: fetch.sh <url> <file> <sha256>" >&2; exit 2; }
url=$1
file=$2
sha=$3
deadline=${FETCH_DEADLINE_S:-1800}
cap=${FETCH_MAX_TIME:-120}
gaps=${FETCH_GAPS:-10 20 40 60 120}

started=$(date +%s)
try=1
while :; do
  left=$((started + deadline - $(date +%s)))
  max=$cap
  [ "$left" -lt "$max" ] && max=$left
  [ "$max" -lt 1 ] && max=1
  status=0
  codes=$(curl -sSL --connect-timeout 15 --max-time "$max" -o "$file" -w '%{http_code} %{http_connect}' "$url" 2>"$file.err") || status=$?
  code=${codes% *}
  connect=${codes#* }
  last=$(tail -n 1 "$file.err" 2>/dev/null || true)
  rm -f "$file.err"
  case "$connect" in
    4??) rm -f "$file"; echo "fetch: couldn't fetch $url: the proxy refused the CONNECT with $connect" >&2; exit 1 ;;
  esac
  if [ "$status" -eq 0 ]; then
    case "$code" in
      2??) break ;;
      408 | 429 | 5??) last="answered $code" ;;
      *) rm -f "$file"; echo "fetch: couldn't fetch $url: answered $code" >&2; exit 1 ;;
    esac
  else
    case "$status" in
      6 | 7 | 18 | 28 | 35 | 52 | 55 | 56 | 92) ;;
      *) rm -f "$file"; echo "fetch: couldn't fetch $url: $last" >&2; exit 1 ;;
    esac
  fi
  rm -f "$file"
  gap=$(echo "$gaps" | tr -s ' ' '\n' | sed -n "${try}p")
  [ -n "$gap" ] || gap=$(echo "$gaps" | tr -s ' ' '\n' | tail -n 1)
  spent=$(($(date +%s) - started))
  if [ $((spent + gap)) -ge "$deadline" ]; then
    echo "fetch: couldn't fetch $url after $try tries over ${spent}s: $last" >&2
    exit 1
  fi
  echo "fetch: try $try fetching $url failed ($last), trying again in ${gap}s" >&2
  sleep "$gap"
  try=$((try + 1))
done

if ! echo "$sha  $file" | sha256sum -c --quiet - >/dev/null 2>&1; then
  echo "fetch: $url doesn't match its pinned sha256 $sha" >&2
  rm -f "$file"
  exit 1
fi
