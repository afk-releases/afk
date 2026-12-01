# The local sample over the tailnet (AFK-8589), sourced by up.sh, stop.sh and
# down.sh with LOCAL set: Tailscale Serve, never Funnel, puts the sample on
# this Mac's tailnet name, with the certificate Tailscale issues and renews.
#
#   https://<name>        the board  → 127.0.0.1:9443, the door's board listener
#   https://<name>:8443   designs    → 127.0.0.1:5556, the door's designs listener
#   https://<name>:5556   Dex        → 127.0.0.1:5556, the same listener's /dex/ route
#
# Serve's hop to 127.0.0.1 carries no SNI, so each of the door's two alias
# listeners takes a connection with none (door.alias), and the Host header,
# which Serve passes on, picks the routes. The door matches a host without its
# port, so designs and Dex share a listener of their own, told apart by the
# X-Forwarded-Host that Serve sets on every request. In this mode the hub's
# door takes Dex's node port, 30556, so kind's two loopback mappings carry it
# all, and a cluster made before this needs no new one.
#
# This Mac keeps https://afk.localhost:9443 and Dex's own name (AFK-8628):
# some Macs can't reach their own tailnet address.
#
# What up.sh switched on is kept in .state/tailnet, the name it served, so
# up.sh --start serves it again after stop.sh has taken it off.

TAILNET_STATE="$LOCAL/.state/tailnet"
# Each of Serve's HTTPS ports on the name, and where it sends what it takes.
TAILNET_SERVES="443=https+insecure://127.0.0.1:9443 8443=https+insecure://127.0.0.1:5556 5556=https+insecure://127.0.0.1:5556"

# The Tailscale CLI: on PATH, or inside the Mac's app.
tailscale_cli() {
  if command -v tailscale >/dev/null 2>&1; then
    command -v tailscale
  elif [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
    echo /Applications/Tailscale.app/Contents/MacOS/Tailscale
  fi
}

# This Mac's tailnet name, once Tailscale is up on it, the tailnet issues it
# HTTPS certificates and Funnel is off for it. Otherwise it says why on
# stderr and fails. The capability is read from the node's status rather
# than by `tailscale cert`, which writes a key into the working directory.
tailnet_name() {
  local ts status serve
  ts=$(tailscale_cli)
  [ -n "$ts" ] || { echo "AFK_LOCAL_TAILNET=1, but Tailscale isn't installed: docs/INSTALL-local.md, Over your tailnet, says what it needs" >&2; return 1; }
  status=$("$ts" status --json 2>/dev/null) || { echo "Tailscale isn't answering: start it and sign in, then run this again" >&2; return 1; }
  serve=$("$ts" serve status --json 2>/dev/null) || serve='{}'
  python3 -I -c '
import json, sys
status, serve = json.loads(sys.argv[1]), json.loads(sys.argv[2] or "{}")
if status.get("BackendState") != "Running":
    sys.exit("Tailscale is " + str(status.get("BackendState") or "not running") + " on this Mac: sign in to it, then run this again")
me = status.get("Self") or {}
name = (me.get("DNSName") or "").rstrip(".").lower()
if not name:
    sys.exit("Tailscale gives this Mac no DNS name: turn MagicDNS on at https://login.tailscale.com/admin/dns, then run this again")
caps = set(me.get("Capabilities") or []) | set((me.get("CapMap") or {}).keys())
# A client that reports no capabilities at all is left to Serve to judge.
if caps and "https" not in caps:
    sys.exit("Your tailnet issues no HTTPS certificates, so Serve has none for " + name + ". Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns, then run this again")
on = [k for k, v in (serve.get("AllowFunnel") or {}).items() if v and k.rsplit(":", 1)[0].lower() == name]
if on:
    sys.exit("Funnel is on for " + ", ".join(sorted(on)) + ", which would put the sample on the internet. The sample is only ever served on the tailnet: turn Funnel off (tailscale funnel reset), then run this again")
print(name)
' "$status" "$serve"
}

# Serve the sample on the tailnet: Serve alone, never Funnel.
tailnet_serve() {
  local ts entry
  ts=$(tailscale_cli)
  for entry in $TAILNET_SERVES; do
    "$ts" serve --bg --https="${entry%%=*}" "${entry#*=}" >/dev/null
  done
}

# Take the sample's Serve settings off, where up.sh made them: each of its
# ports, and nothing else Serve does on this Mac.
tailnet_off() {
  local ts entry
  [ -f "$TAILNET_STATE" ] || return 0
  ts=$(tailscale_cli)
  if [ -z "$ts" ]; then
    echo "  Tailscale isn't installed any more, so the sample's Serve settings can't be taken off here" >&2
    return 0
  fi
  for entry in $TAILNET_SERVES; do
    "$ts" serve --https="${entry%%=*}" off >/dev/null 2>&1 || true
  done
  echo "✓ the sample is off $(cat "$TAILNET_STATE")"
}
