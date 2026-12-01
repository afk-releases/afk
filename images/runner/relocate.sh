#!/bin/sh
# Make every ELF under ROOT run from there on any Linux of its architecture
# (AFK-641). Run in the runner image's build stage, after everything is in
# place:
#
#   1. every shared library any ELF under ROOT needs is copied into ROOT/lib,
#      glibc and its loader included, with NSS's softoken modules that
#      Chromium loads by name;
#   2. every executable's interpreter becomes ROOT/lib's loader, and every
#      ELF's runpath becomes ROOT/lib plus its own directory ($ORIGIN, which
#      Chromium's own libraries beside it need);
#   3. each binary is run once, with the build stage's own libraries moved out
#      of the way, so a library left out fails the build here, not in a pod.
#
# ROOT's path is fixed (/opt/afk in every pod), so the runpath is absolute.
set -eu
ROOT=${1:-/opt/afk}
LIB=$ROOT/lib
mkdir -p "$LIB"

# Every ELF under ROOT outside ROOT/lib, found once by one process (AFK-5146):
# a head and a grep for each of its 16,000 files took 22 minutes in the
# amd64 build, where every process runs under QEMU. perl is perl-base's,
# which every Debian has.
ELVES=$(mktemp)
find "$ROOT" -path "$LIB" -prune -o -type f -print0 \
  | perl -0ne 'chomp; open(my $h, "<", $_) or next; read($h, my $m, 4); print "$_\n" if $m eq "\x7fELF"' > "$ELVES"
elves() { cat "$ELVES"; }

# Static binaries (mise, buildctl, kiro-cli) are left alone, and so are the
# CLI, which runs as published on musl's loader (see the Dockerfile), and that
# loader.
skip() {
  case "$1" in
    "$ROOT"/bin/mise | "$ROOT"/bin/buildctl | "$ROOT"/kiro/kiro-cli | "$ROOT"/bin/claude | "$ROOT"/lib/ld-musl.so) return 0 ;;
  esac
  return 1
}

echo "relocate: collecting libraries"
for f in $(elves); do
  ldd "$f" 2>/dev/null | awk '/=>/ && $3 ~ /^\// {print $3} /^\t\/.*ld-linux/ {print $1}' || true
done | sort -u | while read -r lib; do
  base=$(basename "$lib")
  [ -e "$LIB/$base" ] || cp -L "$lib" "$LIB/$base"
done
# What Chromium's NSS dlopens by name, which ldd cannot see.
# The multiarch directory for this machine: aarch64-linux-gnu or x86_64-linux-gnu.
MULTIARCH="$(uname -m)-linux-gnu"
for d in "/usr/lib/$MULTIARCH/nss" "/usr/lib/$MULTIARCH"; do
  for m in libsoftokn3.so libfreebl3.so libfreeblpriv3.so libnssckbi.so libnssdbm3.so; do
    [ -e "$d/$m" ] && [ ! -e "$LIB/$m" ] && cp -L "$d/$m" "$LIB/$m"
  done
done
# Their own dependencies, once more, now they are in.
for f in "$LIB"/*; do
  ldd "$f" 2>/dev/null | awk '/=>/ && $3 ~ /^\// {print $3}' || true
done | sort -u | while read -r lib; do
  base=$(basename "$lib")
  [ -e "$LIB/$base" ] || cp -L "$lib" "$LIB/$base"
done

LOADER=$(ls "$LIB"/ld-linux-*.so.* | head -1)
echo "relocate: loader $LOADER"

echo "relocate: patching"
for f in $(elves) $(find "$LIB" -type f); do
  skip "$f" && continue
  case "$(basename "$f")" in ld-linux-* | libc.so.*) continue ;; esac
  # Static: nothing to point anywhere.
  patchelf --print-rpath "$f" >/dev/null 2>&1 || continue
  if patchelf --print-interpreter "$f" >/dev/null 2>&1; then
    patchelf --set-interpreter "$LOADER" "$f"
  fi
  if [ "$(dirname "$f")" = "$LIB" ]; then
    patchelf --set-rpath "$LIB" "$f"
  else
    patchelf --set-rpath "$LIB:\$ORIGIN" "$f"
  fi
done

echo "relocate: checking, with the build stage's libraries out of the way"
# ldd through our own loader: anything "not found" is a library left out.
missing=$(for f in $(elves); do
  skip "$f" && continue
  patchelf --print-interpreter "$f" >/dev/null 2>&1 || continue
  "$LOADER" --list "$f" 2>&1 | grep 'not found' | sed "s#^#$f: #" || true
done)
if [ -n "$missing" ]; then
  echo "$missing" >&2
  echo "relocate: libraries missing" >&2
  exit 1
fi
rm -f "$ELVES"
echo "relocate: done, $(ls "$LIB" | wc -l) libraries, $(du -sh "$ROOT" | cut -f1)"
