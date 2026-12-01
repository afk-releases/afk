#!/bin/sh
#
# A saved plan held to a pinned list of changes (AFK-7276): the one check
# both of afk's Terraform executors run, entrypoint.sh for a delivery of a
# terraform-job target that names `expectedChanges`, and throwaway.sh for a
# terraform-throwaway call that names `expected_changes`.
#
#   sh expected-changes.sh <plan.json> <expected-changes>
#
# <plan.json> is `terraform show -json` of the saved plan. Its changes are
# listed one `<actions> <address>` line each, the actions joined by commas,
# with no-ops and reads left out, as afk-deploy's terraform/apply.sh writes
# them. An import (AFK-9338) leads with `import`: a clean import, a no-op
# with `importing`, is `import <address>`, and an import with an update is
# `import,update <address>`, so a plan of imports alone is held to the file.
# <expected-changes> is the file the root's commit pins, one such line per
# change, blank lines and `#` comments skipped. Both are sorted and
# compared as lists, so a change listed twice must be planned twice.
#
# A plan that changes no resource (outputs alone, or nothing) applies no
# change the list could name, so it is held to nothing and passes.
#
# Prints one line `AFK-EXPECTED: {...}` for the adapter: the file, how many
# lines it pins, how many changes the plan makes, and on a mismatch the
# lines the plan has that the file lacks (`extra`) and the lines the file
# lists that the plan lacks (`missing`). Names and actions only, never a value. Exits 0 on a match, 7
# on a mismatch (with a REFUSED line on stderr naming the lines that
# differ), and 2 where the file or the plan can't be read.
set -eu

PLAN_JSON="$1"
FILE="$2"
[ -s "$PLAN_JSON" ] || { echo "REFUSED: no saved plan to hold to $FILE, so nothing is applied." >&2; exit 2; }
[ -f "$FILE" ] || { echo "REFUSED: $FILE isn't in the root at this commit, so nothing is applied: pin it with the commit." >&2; exit 2; }
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT

jq -r '.resource_changes[]? | select((.change.actions != ["no-op"] or .change.importing) and .change.actions != ["read"])
  | "\((if .change.importing then ["import"] + (.change.actions - ["no-op"]) else .change.actions end) | join(",")) \(.address)"' "$PLAN_JSON" \
  | LC_ALL=C sort > "$W/got"
# Trailing blanks and a CR are dropped, so a file saved on Windows reads as written.
sed -e 's/\r$//' -e 's/[[:space:]]*$//' "$FILE" | grep -vE '^[[:space:]]*(#|$)' | LC_ALL=C sort > "$W/expected" || true

lines=$(wc -l < "$W/expected" | tr -d ' ')
changes=$(wc -l < "$W/got" | tr -d ' ')
if [ "$changes" = 0 ]; then
  echo "The plan changes no resource, so there is nothing to hold to $FILE."
  printf 'AFK-EXPECTED: '
  jq -cn --arg file "$FILE" --argjson lines "$lines" '{file: $file, lines: $lines, changes: 0, match: true}'
  exit 0
fi
LC_ALL=C comm -13 "$W/expected" "$W/got" > "$W/extra"
LC_ALL=C comm -23 "$W/expected" "$W/got" > "$W/missing"
if [ -s "$W/extra" ] || [ -s "$W/missing" ]; then
  printf 'AFK-EXPECTED: '
  jq -cn --arg file "$FILE" --argjson lines "$lines" --argjson changes "$changes" --rawfile extra "$W/extra" --rawfile missing "$W/missing" \
    '{file: $file, lines: $lines, changes: $changes, match: false, extra: ($extra | split("\n") | map(select(. != ""))), missing: ($missing | split("\n") | map(select(. != "")))}'
  {
    printf 'REFUSED: the plan differs from %s, so nothing is applied.' "$FILE"
    [ ! -s "$W/extra" ] || printf ' The plan has, and the file lacks: %s.' "$(paste -sd ';' "$W/extra" | sed 's/;/; /g')"
    [ ! -s "$W/missing" ] || printf ' The file lists, and the plan lacks: %s.' "$(paste -sd ';' "$W/missing" | sed 's/;/; /g')"
    echo
  } >&2
  exit 7
fi
printf 'AFK-EXPECTED: '
jq -cn --arg file "$FILE" --argjson lines "$lines" --argjson changes "$changes" '{file: $file, lines: $lines, changes: $changes, match: true}'
