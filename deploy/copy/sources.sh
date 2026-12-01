# shellcheck shell=bash
#
# The sources a copy's install Job is handed (AFK-3161): afk packs the charts,
# manifests and binaries a commit's sources lists name into ConfigMaps
# (full-copies.ts's packInstall), a file past one ConfigMap's worth as
# ordered `<name>.part<i>`, each mounted under ${AFK_COPY_SOURCES:-/src}/<map>/.
# Sourced by install.sh and kind.sh.
#
# unpack_sources <directory> <sources.json>...: every packed file in
# <directory>, a file in parts put back together, each listed file checked
# against the sha256 its list names.
unpack_sources() {
  local out=$1 src=${AFK_COPY_SOURCES:-/src} f name first i parts
  shift
  mkdir -p "$out"
  for f in "$src"/*/*; do
    name=$(basename "$f")
    case "$name" in
      tree.tgz) ;;
      *.part[0-9]*) ;;
      *) cp "$f" "$out/$name" ;;
    esac
  done
  for first in "$src"/*/*.part0; do
    [ -e "$first" ] || continue
    name=$(basename "${first%.part0}")
    i=0
    : > "$out/$name"
    while parts=("$src"/*/"$name.part$i") && [ -e "${parts[0]}" ]; do
      cat "${parts[0]}" >> "$out/$name"
      i=$((i + 1))
    done
  done
  python3 -I - "$out" "$@" <<'PY'
import hashlib, json, os, sys
for listed in sys.argv[2:]:
    for s in json.load(open(listed)):
        path = os.path.join(sys.argv[1], s["name"])
        got = hashlib.sha256(open(path, "rb").read()).hexdigest()
        if got != s["sha256"]:
            sys.exit(f"{s['name']} hashes {got}, not the {s['sha256']} {os.path.basename(listed)} names")
PY
}
