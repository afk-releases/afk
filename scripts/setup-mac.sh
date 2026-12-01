#!/usr/bin/env bash
#
# Make this Mac a member of afk's Mac pool (AFK-647). Re-runnable: each step
# checks before it acts, so a second run changes nothing, and the same command
# upgrades a Mac when a product's Xcode version moves.
#
#   scripts/setup-mac.sh                      provision this Mac
#   scripts/setup-mac.sh --check              change nothing; say what a run
#                                             would do, and exit 1 if anything
#   scripts/setup-mac.sh --xcode 26.6 …       also want this Xcode version
#   scripts/setup-mac.sh --join <url> <code>  also install the Mac service's
#                                             agent, joined to that coordinator
#     --build-slots N --sim-slots N           with --join: offer this many build
#                                             and simulator slots rather than the
#                                             agent's own count by memory
#     --door <join url>                       with --join: the coordinator is a
#                                             hub, reached through its door
#     --roles device,peripheral               with --join: the roles the agent
#                                             holds (vm, simulator, device,
#                                             peripheral); every one where none
#                                             is named
#
# Or, on a Mac with no afk checkout, as Settings' *Add a Mac…* shows it:
#
#   curl -fsSL <afk>/api/macs/setup.sh | bash -s -- --join <afk> <code>
#
# and on a hub (AFK-1931), whose door is its only way in:
#
#   curl -fsSL -H 'x-afk-join-code: <code>' <join url>/api/macs/setup.sh \
#     | bash -s -- --join <machines url> <code> --door <join url>
#
# What it puts on the Mac:
#
#   - Homebrew's xcodes (and aria2, which it downloads with), and the Mac-side
#     build tools products need: xcodegen, for a product's till app.
#   - The Xcode versions the products declare. A declaration is xcodes' own
#     convention, a `.xcode-version` file anywhere in a repo; this reads every
#     one in the product checkouts under $AFK_HOME/products. A version this
#     macOS can't run is reported and skipped, never downloaded. With none
#     declared, whatever Xcode is installed stays as it is. xcode-select is
#     never touched: it needs sudo, and a job picks its Xcode by DEVELOPER_DIR.
#   - An iOS simulator runtime for each of those Xcodes, and for the selected
#     one, where no Ready runtime matches its SDK.
#   - afk's pinned idb-companion, unpacked where the Mac service's agent
#     looks for it ($AFK_HOME/tools/idb-companion-<version>), against the
#     same sha256. setup-mac.test.ts keeps the two pins equal.
#   - afk's pinned Appium and its XCUITest driver (AFK-695), npm-installed
#     into their own APPIUM_HOME ($AFK_HOME/tools/appium-<version>), with
#     Appium's prebuilt simulator WebDriverAgent beside them, checked against
#     its sha256: what a lease leased with Appium runs. Pinned with the agent.
#   - afk's pinned pymobiledevice3 (AFK-645), pip-installed into a venv of its
#     own ($AFK_HOME/tools/pymobiledevice3-<version>): how a till lease takes
#     a paired till's screenshot with no root. Pinned with the agent.
#   - With --join, the Mac service's agent (AFK-646) as the LaunchAgent
#     com.laurence79.afk.mac-agent, downloaded from the coordinator into
#     $AFK_HOME/mac-agent/. The join code, single use and good for an hour,
#     is traded for the Mac's token, which goes into the login Keychain
#     (service afk-mac-agent, account the coordinator URL) through
#     `security -i` on a pipe: never on a command line, in output or in the
#     plist. A Mac whose stored token the coordinator still takes is not
#     joined again, so the command is re-runnable.
#   - With --door, the hub's client certificate for its machines hostname
#     (AFK-1931): a key made here with the Mac's own openssl, its request
#     traded with the join code on the door's join hostname, and the key and
#     the 48 h certificate kept in one mode-600 file,
#     $AFK_HOME/mac-agent/door/identity.pem, which the agent renews. A Mac
#     whose certificate has lapsed joins again with a new code.
#
# Downloading an Xcode needs an Apple ID sign-in, which xcodes asks for in the
# terminal and keeps in the Keychain after: once per Mac, and the user's to do.
# Without a terminal that step is reported as waiting and the rest goes on.
#
# Exit 0 when the Mac is as it should be, 1 when something is left (a
# sign-in, a failed download, or under --check anything a run would change).
set -euo pipefail

AFK_HOME="${AFK_HOME:-$HOME/.afk}"
PRODUCTS_ROOT="$AFK_HOME/products"

# Pinned with src/lib/simulators.ts (IDB_COMPANION_VERSION and its sha256).
IDB_COMPANION_VERSION="1.6.6"
IDB_COMPANION_SHA256="ff580d1a533a0e2cdc3fdad4a98820b7e64a0f6ff84ae0e66d7758c7b82e1d54"
IDB_COMPANION_URL="https://github.com/facebook/idb/releases/download/v${IDB_COMPANION_VERSION}/idb-companion.macos-arm64.tar.gz"

# Pinned with mac-agent/agent.mts (APPIUM_VERSION, APPIUM_XCUITEST_VERSION, WDA_VERSION and its sha256).
APPIUM_VERSION="2.13.1"
# Pinned with mac-agent/agent.mts (PYMOBILEDEVICE3_VERSION).
PYMOBILEDEVICE3_VERSION="11.29.0"
APPIUM_XCUITEST_VERSION="9.10.5"
WDA_VERSION="9.15.3"
WDA_SHA256="39779667b0845bc4076bf4139ce9e343b723971bf7ce5168b08d3f836b664ea9"
WDA_URL="https://github.com/appium/WebDriverAgent/releases/download/v${WDA_VERSION}/WebDriverAgentRunner-Build-Sim-arm64.zip"

BREW_TOOLS=(xcodes aria2 xcodegen)

AGENT_LABEL="com.laurence79.afk.mac-agent"
AGENT_KEYCHAIN_SERVICE="afk-mac-agent"
AGENT_DIR="$AFK_HOME/mac-agent"
AGENT_ENTRY="$AGENT_DIR/agent.mts"
AGENT_PLIST="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
DOOR_DIR="$AGENT_DIR/door"
DOOR_PEM="$DOOR_DIR/identity.pem"

CHECK=0
WANTED=()
JOIN_URL=""
JOIN_CODE=""
DOOR_URL=""
BUILD_SLOTS=""
SIM_SLOTS=""
ROLES=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK=1; shift ;;
    --xcode) [[ $# -ge 2 ]] || { echo "--xcode needs a version" >&2; exit 2; }
             WANTED+=("$2"); shift 2 ;;
    --join)  [[ $# -ge 3 ]] || { echo "--join needs <coordinator-url> <join code>" >&2; exit 2; }
             JOIN_URL="${2%/}"; JOIN_CODE="$3"; shift 3 ;;
    --door)  [[ $# -ge 2 ]] || { echo "--door needs the hub's join url" >&2; exit 2; }
             DOOR_URL="${2%/}"; shift 2 ;;
    --build-slots|--sim-slots)
             [[ $# -ge 2 && "$2" =~ ^[0-9]+$ && "$2" -ge 1 ]] || { echo "$1 needs a number of at least 1" >&2; exit 2; }
             if [[ "$1" == --build-slots ]]; then BUILD_SLOTS="$2"; else SIM_SLOTS="$2"; fi
             shift 2 ;;
    --roles) [[ $# -ge 2 && "$2" =~ ^(vm|simulator|device|peripheral)(,(vm|simulator|device|peripheral))*$ ]] \
               || { echo "--roles takes a comma-separated list of vm, simulator, device and peripheral" >&2; exit 2; }
             ROLES="$2"; shift 2 ;;
    *)       echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] \
  || { echo "setup-mac.sh is for Apple silicon Macs" >&2; exit 2; }

LEFT=0
ok()      { echo "✓ $*"; }
doing()   { echo "→ $*"; }
waiting() { echo "! $*" >&2; LEFT=1; }
# Under --check every change is reported instead of made, and counts as left.
would()   { if [[ "$CHECK" -eq 1 ]]; then echo "· would $*"; LEFT=1; return 1; fi; doing "$*"; }

# ── Homebrew tools ───────────────────────────────────────────────────────────
command -v brew >/dev/null || { echo "Homebrew is not installed: https://brew.sh" >&2; exit 2; }
for tool in "${BREW_TOOLS[@]}"; do
  if brew list --formula "$tool" >/dev/null 2>&1; then
    ok "$tool"
  elif would "brew install $tool"; then
    brew install "$tool"
  fi
done

# ── Xcode versions ───────────────────────────────────────────────────────────

# "26.6.0" and "26.6" are the same Xcode; xcodes names its apps the long way
# and Info.plist says the short one.
norm() { local v="$1"; while [[ "$v" == *.0 ]]; do v="${v%.0}"; done; printf %s "$v"; }

# The oldest Xcode major this macOS still runs. Each macOS ships with an Xcode
# of its own (14 → 15, 15 → 16, 26 → 26), and runs that one and the major
# before it; anything older fails to launch (a client iOS repo's 13.2.1 on 26).
min_xcode_major() {
  local mac paired
  mac=$(sw_vers -productVersion | cut -d. -f1)
  if [[ "$mac" -ge 26 ]]; then paired="$mac"; else paired=$((mac + 1)); fi
  if [[ "$paired" -eq 26 ]]; then echo 16; else echo $((paired - 1)); fi
}

# The installed Xcode app for a version, or nothing.
xcode_app() {
  local want app v
  want=$(norm "$1")
  for app in /Applications/Xcode*.app; do
    [[ -d "$app" ]] || continue
    v=$(defaults read "$app/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null) || continue
    [[ "$(norm "$v")" == "$want" ]] && { printf %s "$app"; return 0; }
  done
  return 1
}

if [[ -d "$PRODUCTS_ROOT" ]]; then
  while IFS= read -r f; do
    v=$(tr -d '[:space:]' < "$f")
    [[ -n "$v" ]] && WANTED+=("$v") && echo "  ${f#"$PRODUCTS_ROOT"/} declares Xcode $v"
  done < <(find "$PRODUCTS_ROOT" -mindepth 3 -maxdepth 6 -name .xcode-version \
             -not -path '*/node_modules/*' -not -path '*/.git/*' 2>/dev/null | sort)
fi

MIN_MAJOR=$(min_xcode_major)
XCODES=()   # the Xcode apps whose runtimes this Mac should hold
seen=" "
for v in ${WANTED[@]+"${WANTED[@]}"}; do
  n=$(norm "$v")
  [[ "$seen" == *" $n "* ]] && continue
  seen+="$n "
  if [[ "${n%%.*}" -lt "$MIN_MAJOR" ]]; then
    echo "  skipping Xcode $v: macOS $(sw_vers -productVersion) runs Xcode $MIN_MAJOR and later"
    continue
  fi
  if app=$(xcode_app "$v"); then
    ok "Xcode $v ($app)"
    XCODES+=("$app")
  elif would "install Xcode $v with xcodes"; then
    if [[ ! -t 0 && -z "${XCODES_USERNAME:-}" ]]; then
      waiting "Xcode $v needs an Apple ID sign-in: run scripts/setup-mac.sh in a terminal"
    elif xcodes install "$v" --experimental-unxip --empty-trash; then
      app=$(xcode_app "$v") && XCODES+=("$app")
    else
      waiting "Xcode $v did not install"
    fi
  fi
done

selected=$(xcode-select -p 2>/dev/null || true)
if [[ "$selected" == *.app/Contents/Developer ]]; then
  XCODES+=("${selected%/Contents/Developer}")
else
  waiting "no Xcode is selected (xcode-select -p says '$selected'); select one with sudo xcode-select -s"
fi

# ── Simulator runtimes ───────────────────────────────────────────────────────
# A runtime serves an SDK of the same major.minor: Xcode 26.6's iOS 26.5 SDK
# runs on the iOS 26.5 runtime whatever their build numbers.
ready_runtimes=$(xcrun simctl list runtimes -j 2>/dev/null | /usr/bin/python3 -c '
import json, sys
for r in json.load(sys.stdin).get("runtimes", []):
    if r.get("platform") == "iOS" and r.get("isAvailable"):
        print(".".join(r["version"].split(".")[:2]))' || true)
seen=" "
for app in ${XCODES[@]+"${XCODES[@]}"}; do
  [[ "$seen" == *" $app "* ]] && continue
  seen+="$app "
  sdk=$(DEVELOPER_DIR="$app/Contents/Developer" xcrun --sdk iphonesimulator --show-sdk-version 2>/dev/null) \
    || { waiting "$app has no iOS simulator SDK"; continue; }
  sdk=$(echo "$sdk" | cut -d. -f1-2)
  if grep -qxF "$sdk" <<<"$ready_runtimes"; then
    ok "iOS $sdk runtime (for $(basename "$app"))"
  elif would "download the iOS $sdk runtime for $(basename "$app")"; then
    DEVELOPER_DIR="$app/Contents/Developer" xcodebuild -downloadPlatform iOS \
      || waiting "the iOS $sdk runtime did not download"
  fi
done

# ── idb-companion ────────────────────────────────────────────────────────────
IDB_DIR="$AFK_HOME/tools/idb-companion-$IDB_COMPANION_VERSION"
if [[ -x "$IDB_DIR/idb_companion" && -e "$IDB_DIR/sim-video" ]]; then
  ok "idb-companion $IDB_COMPANION_VERSION ($IDB_DIR)"
elif would "fetch idb-companion $IDB_COMPANION_VERSION into $IDB_DIR"; then
  staging="$IDB_DIR.partial"
  rm -rf "$staging"; mkdir -p "$staging"
  curl -fsSL "$IDB_COMPANION_URL" -o "$staging/idb-companion.tar.gz"
  sum=$(shasum -a 256 "$staging/idb-companion.tar.gz" | cut -d' ' -f1)
  if [[ "$sum" != "$IDB_COMPANION_SHA256" ]]; then
    rm -rf "$staging"
    waiting "idb-companion $IDB_COMPANION_VERSION failed its checksum ($sum), so it was not unpacked"
  else
    /usr/bin/tar -xzf "$staging/idb-companion.tar.gz" -C "$staging"
    rm "$staging/idb-companion.tar.gz"
    rm -rf "$IDB_DIR"; mv "$staging" "$IDB_DIR"
  fi
fi

# ── Appium ───────────────────────────────────────────────────────────────────
APPIUM_DIR="$AFK_HOME/tools/appium-$APPIUM_VERSION"
WDA_DIR="$APPIUM_DIR/wda-$WDA_VERSION"
if [[ -e "$APPIUM_DIR/node_modules/appium/index.js" && -e "$APPIUM_DIR/node_modules/appium-xcuitest-driver/package.json" ]]; then
  ok "Appium $APPIUM_VERSION with XCUITest $APPIUM_XCUITEST_VERSION ($APPIUM_DIR)"
elif would "install Appium $APPIUM_VERSION and XCUITest $APPIUM_XCUITEST_VERSION into $APPIUM_DIR"; then
  mkdir -p "$APPIUM_DIR"
  printf '{\n  "name": "afk-appium",\n  "private": true,\n  "dependencies": {\n    "appium": "%s",\n    "appium-xcuitest-driver": "%s"\n  }\n}' \
    "$APPIUM_VERSION" "$APPIUM_XCUITEST_VERSION" >"$APPIUM_DIR/package.json"
  (cd "$APPIUM_DIR" && npm install --no-audit --no-fund --loglevel=error) || waiting "Appium did not install"
fi
if [[ -d "$WDA_DIR/WebDriverAgentRunner-Runner.app" ]]; then
  ok "WebDriverAgent $WDA_VERSION for the simulator ($WDA_DIR)"
elif would "fetch WebDriverAgent $WDA_VERSION for the simulator into $WDA_DIR"; then
  staging="$WDA_DIR.partial"
  rm -rf "$staging"; mkdir -p "$staging"
  curl -fsSL "$WDA_URL" -o "$staging/wda.zip"
  sum=$(shasum -a 256 "$staging/wda.zip" | cut -d' ' -f1)
  if [[ "$sum" != "$WDA_SHA256" ]]; then
    rm -rf "$staging"
    waiting "WebDriverAgent $WDA_VERSION failed its checksum ($sum), so it was not unpacked"
  else
    /usr/bin/ditto -x -k "$staging/wda.zip" "$staging"
    rm "$staging/wda.zip"
    rm -rf "$WDA_DIR"; mv "$staging" "$WDA_DIR"
  fi
fi

# ── pymobiledevice3 ──────────────────────────────────────────────────────────
PMD_DIR="$AFK_HOME/tools/pymobiledevice3-$PYMOBILEDEVICE3_VERSION"
if [[ -e "$PMD_DIR/.installed" ]]; then
  ok "pymobiledevice3 $PYMOBILEDEVICE3_VERSION ($PMD_DIR)"
elif would "install pymobiledevice3 $PYMOBILEDEVICE3_VERSION into $PMD_DIR"; then
  rm -rf "$PMD_DIR"
  if /usr/bin/python3 -m venv "$PMD_DIR" && "$PMD_DIR/bin/pip" install --quiet "pymobiledevice3==$PYMOBILEDEVICE3_VERSION"; then
    echo "$PYMOBILEDEVICE3_VERSION" >"$PMD_DIR/.installed"
  else
    rm -rf "$PMD_DIR"
    waiting "pymobiledevice3 did not install"
  fi
fi

# ── The Mac service's agent ──────────────────────────────────────────────────
render_agent_plist() {
  local node_bin="$1"
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_bin</string>
    <string>$AGENT_ENTRY</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AFK_COORDINATOR_URL</key><string>$JOIN_URL</string>${BUILD_SLOTS:+
    <key>AFK_MAC_BUILD_SLOTS</key><string>$BUILD_SLOTS</string>}${SIM_SLOTS:+
    <key>AFK_MAC_SIM_SLOTS</key><string>$SIM_SLOTS</string>}${ROLES:+
    <key>AFK_MAC_ROLES</key><string>$ROLES</string>}
    <key>AFK_MAC_KEYCHAIN_SERVICE</key><string>$AGENT_KEYCHAIN_SERVICE</string>
    <key>AFK_HOME</key><string>$AFK_HOME</string>
    <key>HOME</key><string>$HOME</string>
    <key>PATH</key><string>$PATH</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$AFK_HOME/logs/mac-agent.log</string>
  <key>StandardErrorPath</key><string>$AFK_HOME/logs/mac-agent.err.log</string>
</dict>
</plist>
PLIST
}

# The Mac's token, read back from the Keychain; empty where there is none.
stored_token() { security find-generic-password -s "$AGENT_KEYCHAIN_SERVICE" -a "$JOIN_URL" -w 2>/dev/null || true; }

# curl to the coordinator: through a hub's door with the Mac's certificate
# (AFK-1931), where it holds one.
coordinator_curl() {
  if [[ -n "$DOOR_URL" ]]; then
    [[ -s "$DOOR_PEM" ]] || return 1
    curl --cert "$DOOR_PEM" --key "$DOOR_PEM" "$@"
  else
    curl "$@"
  fi
}

# Whether the coordinator still takes a token, and on a hub the certificate
# beside it. The header goes to curl on its stdin, so the token is never on a
# command line.
token_good() {
  [[ -n "$1" ]] && printf 'Authorization: Bearer %s\n' "$1" \
    | coordinator_curl -fsS -o /dev/null -H @- "$JOIN_URL/api/macs/agent/whoami" 2>/dev/null
}

# Trade the join code for the Mac's token, and on a hub its first
# certificate, printing the coordinator's answer. The key is made in a
# mode-700 directory and kept only beside the certificate it was signed for.
trade_code() {
  if [[ -z "$DOOR_URL" ]]; then
    printf '{"code":"%s"}' "$JOIN_CODE" \
      | curl -sS -X POST -H 'content-type: application/json' --data-binary @- "$JOIN_URL/api/macs/agent/join"
    return
  fi
  local work answer
  work=$(mktemp -d)
  chmod 700 "$work"
  # A named curve: macOS's LibreSSL otherwise writes the curve's parameters
  # out in full, which a door's TLS refuses as no certificate at all.
  /usr/bin/openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes \
    -keyout "$work/key.pem" -subj "/CN=afk-mac:${JOIN_CODE%%.*}" -out "$work/req.csr" 2>/dev/null \
    || { rm -rf "$work"; echo '{"error":"openssl could not make the certificate request"}'; return; }
  answer=$(JOIN_CODE="$JOIN_CODE" /usr/bin/python3 -c 'import json,os,sys; print(json.dumps({"code": os.environ["JOIN_CODE"], "csr": open(sys.argv[1]).read()}))' "$work/req.csr" \
    | curl -sS -X POST -H 'content-type: application/json' --data-binary @- "$DOOR_URL/api/macs/agent/join") \
    || { rm -rf "$work"; return 1; }
  if /usr/bin/python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("certificate") else 1)' <<<"$answer" 2>/dev/null; then
    mkdir -p "$DOOR_DIR"
    chmod 700 "$DOOR_DIR"
    ( umask 077
      { cat "$work/key.pem"; /usr/bin/python3 -c 'import json,sys; sys.stdout.write(json.load(sys.stdin)["certificate"])' <<<"$answer"; } >"$DOOR_PEM.next" )
    mv "$DOOR_PEM.next" "$DOOR_PEM"
  fi
  rm -rf "$work"
  printf '%s' "$answer"
}

if [[ -n "$JOIN_URL" ]]; then
  node_bin=$(command -v node) || { echo "node is not on PATH" >&2; exit 2; }
  node_major=$("$node_bin" -p 'process.versions.node.split(".")[0]')
  [[ "$node_major" -ge 22 ]] || { echo "the Mac agent needs node 22.18 or later (this is $("$node_bin" -v))" >&2; exit 2; }

  if token_good "$(stored_token)"; then
    ok "joined to $JOIN_URL (its token is in the Keychain)"
  elif would "join $JOIN_URL with the join code, keeping the Mac's token in the login Keychain"; then
    answer=$(trade_code) || { echo "could not reach ${DOOR_URL:-$JOIN_URL}" >&2; exit 1; }
    token=$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("token",""))' <<<"$answer" 2>/dev/null || true)
    if [[ -z "$token" ]]; then
      why=$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("error",""))' <<<"$answer" 2>/dev/null || true)
      echo "afk refused the join: ${why:-$answer}" >&2
      exit 1
    fi
    printf 'add-generic-password -U -s %s -a %s -w %s\n' "$AGENT_KEYCHAIN_SERVICE" "$JOIN_URL" "$token" \
      | security -i >/dev/null
    unset token answer
    token_good "$(stored_token)" || { echo "the token did not reach the Keychain" >&2; exit 1; }
    ok "joined to $JOIN_URL"
  fi

  fresh_agent="$(mktemp)"
  if printf 'Authorization: Bearer %s\n' "$(stored_token)" \
       | coordinator_curl -fsS -H @- "$JOIN_URL/api/macs/agent-source" -o "$fresh_agent"; then
    if [[ -f "$AGENT_ENTRY" ]] && cmp -s "$fresh_agent" "$AGENT_ENTRY"; then
      ok "the Mac agent is $JOIN_URL's"
      rm -f "$fresh_agent"
    elif would "install the Mac agent from $JOIN_URL into $AGENT_DIR"; then
      mkdir -p "$AGENT_DIR"
      mv "$fresh_agent" "$AGENT_ENTRY"
      AGENT_CHANGED=1
    else
      rm -f "$fresh_agent"
    fi
  else
    rm -f "$fresh_agent"
    waiting "could not download the Mac agent from $JOIN_URL"
  fi

  if [[ -f "$AGENT_ENTRY" ]]; then
    if [[ -z "${AGENT_CHANGED:-}" && -f "$AGENT_PLIST" ]] && diff -q <(render_agent_plist "$node_bin") "$AGENT_PLIST" >/dev/null \
       && launchctl print "gui/$(id -u)/$AGENT_LABEL" >/dev/null 2>&1; then
      ok "$AGENT_LABEL loaded"
    elif would "install and load $AGENT_LABEL"; then
      mkdir -p "$AFK_HOME/logs" "$HOME/Library/LaunchAgents"
      render_agent_plist "$node_bin" > "$AGENT_PLIST"
      launchctl bootout "gui/$(id -u)/$AGENT_LABEL" 2>/dev/null || true
      for _ in $(seq 1 30); do
        launchctl print "gui/$(id -u)/$AGENT_LABEL" >/dev/null 2>&1 || break
        sleep 1
      done
      launchctl bootstrap "gui/$(id -u)" "$AGENT_PLIST"
    fi
  fi
fi

if [[ "$LEFT" -eq 0 ]]; then
  echo "✓ this Mac is set up for afk's Mac pool"
else
  echo "! this Mac is not fully set up: see the lines marked above" >&2
fi
exit "$LEFT"
