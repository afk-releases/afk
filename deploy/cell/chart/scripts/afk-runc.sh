#!/bin/sh
# The fenced BuildKit's runc (AFK-1604), named by `--oci-worker-binary`. The
# unfenced BuildKit runs through it too where the installation's proxy
# inspects TLS with a CA of its own (AFK-3816), $AFK_CA_DIR then holding that
# CA and its bundle rather than the gateway's.
#
# A RUN step runs in the image being built, which trusts only its own bundle,
# so it would refuse the cell gateway's certificate for each host the gateway
# inspects (ADR 0072's AFK-1561 amendment). BuildKit has no setting that adds a
# CA to RUN containers. So before each `runc run` this edits the step's
# OCI spec, in the bundle BuildKit just wrote:
#
# - a read-only bind of $AFK_CA_DIR (the gateway's CA, `ca.crt`, and the
#   system's bundle with it, `bundle.crt`, which the pod's init container
#   writes) at /dev/afk-gateway, right after the spec's /dev tmpfs. Its
#   mountpoint is made in that tmpfs, so nothing reaches the snapshot or the
#   image, as BuildKit's own /dev/otel-grpc.sock;
# - the CA bundle variables, each only where the step's env doesn't already
#   set it, so an image naming its own bundle keeps it (and fails closed on an
#   inspected host);
# - NODE_USE_ENV_PROXY=1 (AFK-4984), where the step doesn't set it, to any
#   value, and its NO_PROXY (else its no_proxy) names localhost, 127.0.0.1 and
#   ::1, as a fenced build's does: with it on, Node sends loopback to the proxy
#   too unless NO_PROXY keeps it off. The step's proxy reaches it only as
#   BuildKit's predefined *_proxy args, and Node's own fetch, which corepack
#   uses since 0.35 dropped its proxy agent, honours them only with this
#   exactly 1: without it corepack looks the registry up itself and fails,
#   since a fenced step resolves no public name.
#
# - the gateway's CA appended to the image's own system bundle, for a step
#   `runc run` waits on, since GnuTLS (Debian's wget, apt) reads only that
#   file. A bind over it would fail any step that renames a new bundle onto
#   it (update-ca-certificates), so this edits the file in the step's root,
#   which BuildKit has mounted, and puts it back before BuildKit commits the
#   step: the original, with its times, and anything the step appended after
#   the CA. A step that rewrote the file keeps what it wrote. Only a regular
#   file reached through no symlink is touched, so nothing outside the root is.
#
# The spec is BuildKit's compact JSON: `"env":[` is the process's env, the
# first structural one, since a string's quotes are escaped inside it. Where
# the spec isn't the shape this expects the step fails, saying so, rather than
# running without the CA. Every other runc call passes through untouched.
real="${AFK_RUNC:-buildkit-runc}"
dir="${AFK_CA_DIR:-/opt/afk-gateway}"
at=/dev/afk-gateway

cmd=""
spec=""
detach=""
prev=""
for a in "$@"; do
  case "$prev" in --bundle | -b) spec="$a/config.json" ;; esac
  case "$a" in
    --bundle=*) spec="${a#--bundle=}/config.json" ;;
    -d | --detach) detach=1 ;;
    run | create) [ -z "$cmd" ] && cmd="$a" ;;
  esac
  prev="$a"
done

# Whether $1, under the step's root, is a regular file reached through no symlink.
plain() {
  p="$root"
  rest="$1"
  while [ -n "$rest" ]; do
    p="$p/${rest%%/*}"
    case "$rest" in */*) rest="${rest#*/}" ;; *) rest="" ;; esac
    [ -L "$p" ] && return 1
  done
  [ -f "$p" ]
}

if [ -n "$cmd" ] && [ -f "$spec" ] && [ -s "$dir/ca.crt" ]; then
  env=""
  for v in SSL_CERT_FILE=$at/bundle.crt CURL_CA_BUNDLE=$at/bundle.crt GIT_SSL_CAINFO=$at/bundle.crt REQUESTS_CA_BUNDLE=$at/bundle.crt CARGO_HTTP_CAINFO=$at/bundle.crt NODE_EXTRA_CA_CERTS=$at/ca.crt; do
    grep -q "[[,]\"${v%%=*}=" "$spec" || env="$env${env:+,}\"$v\""
  done
  no=$(grep -o '[[,]"NO_PROXY=[^"]*"' "$spec" | head -n 1)
  [ -n "$no" ] || no=$(grep -o '[[,]"no_proxy=[^"]*"' "$spec" | head -n 1)
  no="${no#*=}"
  no=",${no%\"},"
  case "$no" in *,localhost,*) case "$no" in *,127.0.0.1,*) case "$no" in *,::1,*)
    grep -q '[[,]"NODE_USE_ENV_PROXY=' "$spec" || env="$env${env:+,}\"NODE_USE_ENV_PROXY=1\""
  ;; esac ;; esac ;; esac
  mount="{\"destination\":\"$at\",\"type\":\"bind\",\"source\":\"$dir\",\"options\":[\"rbind\",\"ro\",\"nosuid\",\"nodev\",\"noexec\"]}"
  script=""
  if [ -n "$env" ]; then
    script="s#\"env\":\\[\\]#\"env\":[$env]#
t m
s#\"env\":\\[#&$env,#
:m
"
  fi
  script="${script}s#\\({\"destination\":\"/dev\",\"type\":\"tmpfs\"[^}]*}\\)#\\1,$mount#"
  if ! sed -e "$script" "$spec" > "$spec.afk" || ! grep -q "\"destination\":\"$at\"" "$spec.afk"; then
    rm -f "$spec.afk"
    echo "afk-runc: this step's spec has no /dev tmpfs to put the CA beside, so it doesn't run" >&2
    exit 1
  fi
  mv "$spec.afk" "$spec"

  root=$(sed -n 's#.*"root":{"path":"\([^"]*\)".*#\1#p' "$spec")
  case "$root" in /* | "") ;; *) root="${spec%/config.json}/$root" ;; esac
  keep="${spec%/config.json}/afk-ca"
  edited=""
  if [ "$cmd" = run ] && [ -z "$detach" ] && [ -d "$root" ]; then
    n=0
    for f in etc/ssl/certs/ca-certificates.crt etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem etc/pki/tls/certs/ca-bundle.crt; do
      plain "$f" || continue
      for e in $edited; do [ "$root/$f" -ef "$root/${e#*:}" ] && continue 2; done
      n=$((n + 1))
      cp -p "$root/$f" "$keep.$n" 2>/dev/null || continue
      { cat "$keep.$n" && { [ -z "$(tail -c 1 "$keep.$n")" ] || echo; } && cat "$dir/ca.crt"; } > "$keep.$n.ca" || continue
      cat "$keep.$n.ca" > "$root/$f" 2>/dev/null && edited="$edited $n:$f"
    done
  fi
  if [ -n "$edited" ]; then
    "$real" "$@"
    status=$?
    for e in $edited; do
      n="${e%%:*}"
      f="${e#*:}"
      plain "$f" || continue
      size=$(($(wc -c < "$keep.$n.ca")))
      head -c "$size" "$root/$f" | cmp -s - "$keep.$n.ca" || continue
      tail -c +$((size + 1)) "$root/$f" > "$keep.$n.after"
      cat "$keep.$n" "$keep.$n.after" > "$root/$f"
      [ -s "$keep.$n.after" ] || touch -r "$keep.$n" "$root/$f"
    done
    rm -f "$keep".*
    exit "$status"
  fi
fi
exec "$real" "$@"
