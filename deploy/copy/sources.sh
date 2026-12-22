# shellcheck shell=bash
#
# The sources a copy's install Job is handed (AFK-3161): afk packs the charts,
# manifests and binaries a commit's sources lists name into ConfigMaps
# (full-copies.ts's packInstall), a file past one ConfigMap's worth as
# ordered `<name>.part<i>`, each mounted under ${AFK_COPY_SOURCES:-/src}/<map>/.
# Sourced by install.sh and kind.sh, and, for fetch_source, by
# ../cluster-base/install.sh and ../cell/base.sh (AFK-14793) and
# ../hub/install.sh (AFK-14803).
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

# fetch_source <directory> <name> <sources.json>...: the file the first list
# naming <name> names, into <directory>/<name>, from AFK_CHARTS_DIR where that
# names a directory, as a copy's install hands it, otherwise from the URL the
# list names; refused unless it hashes to the sha256 the list names. <name>
# carries the version, so a version moved with no entry for it is refused too
# (AFK-14781, AFK-14793).
fetch_source() {
  local out=$1 name=$2 entry url sha got
  shift 2
  entry=$(python3 -I - "$name" "$@" <<'PY'
import json, sys
for listed in sys.argv[2:]:
    for s in json.load(open(listed)):
        if s["name"] == sys.argv[1]:
            print(s["url"], s["sha256"])
            sys.exit()
sys.exit(f"✗ no sources list names {sys.argv[1]}: pin its sha256 in deploy/copy/sources.json or deploy/cluster-base/sources.json (AFK-14793)")
PY
  )
  url=${entry% *} sha=${entry#* }
  if [ -n "${AFK_CHARTS_DIR:-}" ]; then
    [ -f "$AFK_CHARTS_DIR/$name" ] || { echo "✗ $AFK_CHARTS_DIR holds no $name" >&2; return 1; }
    cp "$AFK_CHARTS_DIR/$name" "$out/$name"
  else
    case "$url" in
      oci://*)
        mkdir "$out/.pull"
        helm pull "${url%:*}" --version "${url##*:}" -d "$out/.pull" >/dev/null
        mv "$out"/.pull/*.tgz "$out/$name" && rmdir "$out/.pull" ;;
      *) curl -fsSL -o "$out/$name" "$url" ;;
    esac
  fi
  got=$( (if command -v sha256sum >/dev/null; then sha256sum "$out/$name"; else shasum -a 256 "$out/$name"; fi) | cut -d' ' -f1)
  [ "$got" = "$sha" ] || { echo "✗ $name hashes $got, not the $sha its sources list names (AFK-14793)" >&2; return 1; }
}
