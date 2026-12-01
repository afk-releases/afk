#!/bin/sh
# check-fetch.sh <url> <file> <sha256>: one pinned download in a check's
# command, into <file>, refused unless its digest is <sha256> (AFK-7448), by
# the rule Verification standard 1.1.5 sets for a check that fetches from
# outside its cell.
#
# A try that times out, can't connect, breaks off or is answered 408, 429 or
# 5xx is tried again, $CHECK_FETCH_GAPS seconds apart (5 10 20 40, the last
# repeating), each try held to $CHECK_FETCH_MAX_TIME seconds (120) or what is
# left, until $CHECK_FETCH_DEADLINE_S seconds (150) have passed since the
# first. Then it exits 75 (NETWORK_EXIT in src/lib/check-place/shared.ts),
# naming the URL, the tries and the last error, so the lander runs the
# landing again rather than failing the change. Anything else fails at once
# with 1: a 404, a digest that doesn't match, and a proxy's 4xx to the
# CONNECT, the cell gateway's 403 for a host off the allow-list, told from a
# broken connection by curl's %{http_connect}.
#
# The line before a new try names curl's exit status alone, never curl's own
# words: `networkFailure` reads `Connection timed out after …` from anywhere
# in a failed check's output, so a quoted one would make a later failure of
# the check's tests read as the network's.
set -eu

[ $# -eq 3 ] || { echo "usage: check-fetch.sh <url> <file> <sha256>" >&2; exit 2; }
url=$1
file=$2
sha=$3
deadline=${CHECK_FETCH_DEADLINE_S:-150}
cap=${CHECK_FETCH_MAX_TIME:-120}
gaps=${CHECK_FETCH_GAPS:-5 10 20 40}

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
  said=$(tail -n 1 "$file.err" 2>/dev/null || true)
  rm -f "$file.err"
  case "$connect" in
    4??) rm -f "$file"; echo "check-fetch: couldn't fetch $url: the proxy refused the CONNECT with $connect" >&2; exit 1 ;;
  esac
  if [ "$status" -eq 0 ]; then
    case "$code" in
      2??) break ;;
      408 | 429 | 5??) last="answered $code" ;;
      *) rm -f "$file"; echo "check-fetch: couldn't fetch $url: answered $code" >&2; exit 1 ;;
    esac
  else
    case "$status" in
      6 | 7 | 18 | 28 | 35 | 52 | 55 | 56 | 92) last="curl exit $status" ;;
      *) rm -f "$file"; echo "check-fetch: couldn't fetch $url: $said" >&2; exit 1 ;;
    esac
  fi
  rm -f "$file"
  gap=$(echo "$gaps" | tr -s ' ' '\n' | sed -n "${try}p")
  [ -n "$gap" ] || gap=$(echo "$gaps" | tr -s ' ' '\n' | tail -n 1)
  spent=$(($(date +%s) - started))
  if [ $((spent + gap)) -ge "$deadline" ]; then
    # curl's own words go on this last line alone.
    echo "check-fetch: couldn't fetch $url after $try tries over ${spent}s: $last${said:+ ($said)}" >&2
    exit 75
  fi
  echo "check-fetch: try $try fetching $url failed ($last), trying again in ${gap}s" >&2
  sleep "$gap"
  try=$((try + 1))
done

if ! echo "$sha  $file" | sha256sum -c --quiet - >/dev/null 2>&1; then
  echo "check-fetch: $url doesn't match its pinned sha256 $sha" >&2
  rm -f "$file"
  exit 1
fi
