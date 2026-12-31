#!/usr/bin/env bash
#
# Make this Mac a dedicated host for afk's Mac service (AFK-1005): nothing
# from a repo runs in a person's account or the agent's. Run as root, from a
# checkout of afk at the commit its coordinator runs:
#
#   sudo scripts/setup-mac-host.sh --join <afk> <code> [--door <join url>] [--roles simulator,peripheral] [--allow <addresses>]
#                                  [--printers "Receipt=192.168.1.50:9100,…"]   printers that don't advertise
#                                  [--vm-image ghcr.io/cirruslabs/macos-tahoe-xcode:26.5] [--vm-tools "xcodegen node pnpm"]
#                                  [--tart /opt/homebrew/bin/tart]   else Homebrew's Tart, or /Applications/tart.app's
#                                  [--upkeep git@github.com:<owner>/afk.git]   the host's upkeep follows the hub (AFK-2892)
#   sudo scripts/setup-mac-host.sh --check     change nothing; say what a run would do, exit 1 if anything
#
# Re-runnable: each step checks before it acts. What it puts on the Mac:
#
#   - `afk-agent`, a dedicated, hidden, non-admin user with no password and no
#     login shell, in a group of its own: the Mac service's agent runs as it.
#   - The group `afk-lease`, which every lease user is in.
#   - Where the Mac holds the simulator or VM role, `afk-console`: a hidden,
#     non-admin user that holds nothing, logged in to the GUI at every boot
#     and its screen locked at once (AFK-1821). WebDriverAgent can't start UI
#     testing, nor Virtualization.framework a VM, with nobody logged in to the
#     GUI. Its password is random, made here and kept only in /etc/kcpassword,
#     which auto-login needs; FileVault refuses auto-login, so such a Mac
#     runs without it. The login takes effect at the next boot.
#   - afk's pinned idb-companion in /opt/afk, root's, where a lease user can
#     run it: the agent's own copy is under its home, which no lease user
#     can enter.
#   - afk's pinned Appium, its XCUITest driver and Appium's prebuilt
#     simulator WebDriverAgent (checked against its sha256) in /opt/afk too,
#     root's, for a lease leased with Appium (AFK-1762). npm installs it as
#     `nobody`, never as root, and it is root's once it has.
#   - afk's pinned static ffmpeg (checked against its sha256) and sharp in
#     /opt/afk, root's, which a simulator journey's recording is composed
#     with inside its job, as the job's own user, never as root (AFK-3651).
#     A VM takes them in on its read-only mount.
#   - mac-agent/lease-run.mts at /opt/afk/lease-run.mts, with its wrapper
#     /opt/afk/lease-run: what runs a lease's Appium, and reaches its web
#     inspector, as its lease user (AFK-1762), and every command of a build
#     or test as its repo's build user (`exec`, AFK-2409), so no repo's code
#     runs as afk-agent, which holds the Mac's token and the door's
#     certificate. Its `simctl` runs a lease's recording and the log stream
#     beside it, turning the SIGTERM sudo relays into the SIGINT simctl
#     stops whole on (AFK-2687): a host set up before it leases no
#     simulator until this runs again.
#   - The root helper (mac-agent/helper.mts) at /opt/afk/mac-helper.mts, as
#     the LaunchDaemon com.laurence79.afk.mac-helper, with its socket
#     /var/run/afk-mac-helper.sock open to afk-agent's group alone. It makes
#     and deletes the one-shot lease users simulator leases run as, and the
#     build user each repo's builds run as (AFK-2409). Its plist declares the
#     Mac a helper host (AFK-2568): from then on its agent never builds or
#     leases as itself, and waits for the helper's socket if it starts first.
#   The helper, lease-run and the VM runner each answer `hello` with their
#   version and verbs (AFK-2550). One older than this Mac's agent, or lacking
#   a verb a role needs, fails that role closed, and the Macs card says so,
#   naming this script: run it again.
#   - Where the Mac holds the VM role (AFK-1682): the VM runner
#     (mac-agent/vm-runner.mts) at /opt/afk/vm-runner.mts, root's, run as
#     afk-console in its GUI session, since Virtualization.framework starts a
#     VM only from one, by the LaunchDaemon com.laurence79.afk.vm-runner
#     through `launchctl asuser`. Its socket and
#     each job's mounts are in /Users/Shared/afk-vm, afk-console's in
#     afk-agent's group, mode 750. Builds and tests then run in throwaway Tart
#     VMs it clones per job from a golden image, afk-xcode-<version>, which
#     --vm-image makes: Cirrus Labs' image with afk's layer, the Homebrew tools
#     products' steps run (--vm-tools) that the image lacks: Cirrus's already
#     carries node and pnpm, and a brew-installed node would clash with them. The image is made once the
#     helper is loaded, and its brew gets out through the helper's fence by a way out of its own (AFK-3446).
#     Tart is FSL-1.1, so it is the admin's
#     to install, from its release tarball checked against TART_SHA256 (the tap's formula fails on current
#     Homebrew, AFK-2504), and never part of afk.
#   - Apple's WWDR intermediates (mac-agent/apple-wwdr/, checked against
#     their sha256) in the System keychain, with no trust setting of their
#     own: codesign, run as a user that never logs in, builds an identity's
#     chain to Apple's root from there alone (AFK-11379).
#   - /etc/sudoers.d/afk-agent: afk-agent may run xcrun, the pinned
#     companion and lease-run as a member of `afk-lease`, and nothing else, with no
#     password and umask 007 so what a lease user makes in its staging
#     directory the agent can read.
#   - With --upkeep, the host's upkeep (AFK-2892): scripts/mac-host-upkeep.sh
#     at /opt/afk/host-upkeep.sh, root's, as the LaunchDaemon
#     com.laurence79.afk.host-upkeep, every ten minutes. It moves the helper,
#     lease-run and the VM runner to the commit the hub runs, fetched from the
#     git of record that --upkeep names, forward along main only, draining the
#     Mac first where that commit's --check lists a change. Its state is in
#     /var/db/afk-host-upkeep, root's, mode 700: a bare clone, a read-only
#     deploy key made here (its public half printed, for the repo's admin to
#     add), GitHub's host key, the commit installed, and this run's
#     arguments, which it runs setup with. Once set up, every run keeps it.
#   - With --join, the agent as the LaunchDaemon com.laurence79.afk.mac-agent
#     running as afk-agent, downloaded from the coordinator into
#     /Users/afk-agent/.afk/mac-agent/. The join code is traded for the
#     Mac's token, kept in a mode-600 file of afk-agent's, never on a command
#     line or in the plist. A user that never logs in has no login Keychain.
#     Joining a hub, --door names its join hostname (AFK-2201), as Add a Mac
#     shows it: the code also buys the door's first client certificate, signed
#     for a key made here, and the two are kept in one mode-600 file of
#     afk-agent's, /Users/afk-agent/.afk/mac-agent/door/identity.pem, which
#     the agent presents on every request and renews.
#
# The helper is root's code, so it is installed from this checkout and never
# fetched from the coordinator, and the node it runs on must be root's too:
# Node's own installer puts one at /usr/local/bin/node. Xcode, its licence
# and its simulator runtimes are the Mac's admin's (scripts/setup-mac.sh).
#
# Exit 0 when the Mac is as it should be, 1 when something is left.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
# This run's own arguments, which --upkeep keeps for the host's upkeep to run with (AFK-2892).
GIVEN=("$@")
UPKEEP_REMOTE=""
CHECK=0
JOIN_URL=""
JOIN_CODE=""
DOOR_URL=""
ROLES=""
ALLOW=""
PRINTERS=""
NODE_BIN="/usr/local/bin/node"
VM_IMAGE=""
VM_TOOLS="xcodegen node pnpm"
TART_BIN=""
# The Tart release the hint below names. Cirrus's Homebrew formula is stuck at 2.32.1 and fails on current
# Homebrew, and the tap ships no cask, so the admin takes the release tarball, which is all the formula installs.
TART_VERSION="2.41.1"
TART_SHA256="e680a734febccfce7d4e910c1f7f13fc3b00f19a181c945e2d746de3214c32c2"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK=1; shift ;;
    --join)  [[ $# -ge 3 ]] || { echo "--join needs <coordinator-url> <join code>" >&2; exit 2; }
             JOIN_URL="${2%/}"; JOIN_CODE="$3"; shift 3 ;;
    --door)  [[ $# -ge 2 && "$2" == https://* ]] || { echo "--door needs the hub's join URL (https://join.…)" >&2; exit 2; }
             DOOR_URL="${2%/}"; shift 2 ;;
    --roles) [[ $# -ge 2 && "$2" =~ ^(vm|simulator|device|peripheral)(,(vm|simulator|device|peripheral))*$ ]] \
               || { echo "--roles takes a comma-separated list of vm, simulator, device and peripheral" >&2; exit 2; }
             ROLES="$2"; shift 2 ;;
    --allow) [[ $# -ge 2 && "$2" =~ ^[0-9a-fA-F.:/,]+$ ]] || { echo "--allow takes addresses, comma-separated (17.0.0.0/8,10.0.0.4)" >&2; exit 2; }
             ALLOW="$2"; shift 2 ;;
    --printers) [[ $# -ge 2 && "$2" =~ ^[A-Za-z0-9\ ._-]+=[0-9A-Za-z.:-]+(,[A-Za-z0-9\ ._-]+=[0-9A-Za-z.:-]+)*$ ]] \
               || { echo "--printers takes Name=host[:port], comma-separated" >&2; exit 2; }
             PRINTERS="$2"; shift 2 ;;
    --vm-image) [[ $# -ge 2 && "$2" =~ ^[a-z0-9.-]+(/[a-z0-9._-]+)+:[0-9]+(\.[0-9]+){0,2}$ ]] \
               || { echo "--vm-image takes an image whose tag is its Xcode's version (ghcr.io/cirruslabs/macos-tahoe-xcode:26.5)" >&2; exit 2; }
             VM_IMAGE="$2"; shift 2 ;;
    --vm-tools) [[ $# -ge 2 && "$2" =~ ^[a-z0-9@._/-]+(\ [a-z0-9@._/-]+)*$ ]] || { echo "--vm-tools takes Homebrew formulae, space-separated" >&2; exit 2; }
             VM_TOOLS="$2"; shift 2 ;;
    --tart)  [[ $# -ge 2 ]] || { echo "--tart needs a path" >&2; exit 2; }
             TART_BIN="$2"; shift 2 ;;
    --node)  [[ $# -ge 2 ]] || { echo "--node needs a path" >&2; exit 2; }
             NODE_BIN="$2"; shift 2 ;;
    --upkeep) [[ $# -ge 2 && "$2" =~ ^git@[A-Za-z0-9.-]+:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.git$ ]] \
               || { echo "--upkeep takes the git of record's SSH URL (git@github.com:<owner>/afk.git)" >&2; exit 2; }
             UPKEEP_REMOTE="$2"; shift 2 ;;
    *)       echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Without --tart, Homebrew's Tart, else the one the hint below installs into /Applications (AFK-4870).
TART_PLACES=(/opt/homebrew/bin/tart /Applications/tart.app/Contents/MacOS/tart)
pick_tart() { local t; for t in "$@"; do [[ -x "$t" ]] && { echo "$t"; return 0; }; done; return 0; }
TART_GIVEN="$TART_BIN"
[[ -n "$TART_BIN" ]] || TART_BIN=$(pick_tart "${TART_PLACES[@]}")
TART_BIN="${TART_BIN:-${TART_PLACES[0]}}"

[[ -z "$DOOR_URL" || -n "$JOIN_URL" ]] || { echo "--door goes with --join <machines url> <code>" >&2; exit 2; }
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || { echo "setup-mac-host.sh is for Apple silicon Macs" >&2; exit 2; }
[[ "$(id -u)" -eq 0 ]] || { echo "setup-mac-host.sh runs as root: sudo $0 …" >&2; exit 2; }

AGENT_USER="afk-agent"
LEASE_GROUP="afk-lease"
AGENT_HOME="/Users/$AGENT_USER"
AFK_HOME="$AGENT_HOME/.afk"
TOOLS="/opt/afk"
HELPER_LABEL="com.laurence79.afk.mac-helper"
HELPER_PLIST="/Library/LaunchDaemons/$HELPER_LABEL.plist"
HELPER_ENTRY="$TOOLS/mac-helper.mts"
HELPER_SOCKET="/var/run/afk-mac-helper.sock"
AGENT_LABEL="com.laurence79.afk.mac-agent"
AGENT_PLIST="/Library/LaunchDaemons/$AGENT_LABEL.plist"
AGENT_ENTRY="$AFK_HOME/mac-agent/agent.mts"
TOKEN_FILE="$AFK_HOME/mac-agent.token"
# Where the agent looks for the hub door's certificate (AFK-1931): its AFK_HOME's mac-agent/door.
DOOR_DIR="$AFK_HOME/mac-agent/door"
DOOR_PEM="$DOOR_DIR/identity.pem"
SUDOERS="/etc/sudoers.d/afk-agent"

# Pinned with mac-agent/agent.mts and scripts/setup-mac.sh.
IDB_COMPANION_VERSION="1.6.6"
IDB_COMPANION_SHA256="ff580d1a533a0e2cdc3fdad4a98820b7e64a0f6ff84ae0e66d7758c7b82e1d54"
IDB_COMPANION_URL="https://github.com/facebook/idb/releases/download/v${IDB_COMPANION_VERSION}/idb-companion.macos-arm64.tar.gz"
IDB_DIR="$TOOLS/idb-companion-$IDB_COMPANION_VERSION"
# Pinned with mac-agent/agent.mts (APPIUM_VERSION, APPIUM_XCUITEST_VERSION, WDA_VERSION and its sha256),
# mac-agent/lease-run.mts and scripts/setup-mac.sh.
APPIUM_VERSION="2.13.1"
APPIUM_XCUITEST_VERSION="9.10.5"
WDA_VERSION="9.15.3"
WDA_SHA256="39779667b0845bc4076bf4139ce9e343b723971bf7ce5168b08d3f836b664ea9"
WDA_URL="https://github.com/appium/WebDriverAgent/releases/download/v${WDA_VERSION}/WebDriverAgentRunner-Build-Sim-arm64.zip"
APPIUM_DIR="$TOOLS/appium-$APPIUM_VERSION"
WDA_DIR="$APPIUM_DIR/wda-$WDA_VERSION"
# Pinned with mac-agent/agent.mts (FFMPEG_VERSION and its sha256, SHARP_VERSION): what a simulator
# journey's recording is composed with inside its own job (AFK-3651). Martin Riedl's static macOS arm64
# release build of ffmpeg, build 1789931890, whose versions.txt beside it lists what it was built from;
# sharp at afk's own lockfile's version, which pins its prebuilt binary. Root's, run only as a job's user.
FFMPEG_VERSION="9.0.2"
FFMPEG_SHA256="c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924"
FFMPEG_URL="https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_${FFMPEG_VERSION}/ffmpeg.zip"
# Its ffprobe, from the same build: the composer reads each clip's length with it (AFK-3514).
FFPROBE_SHA256="fcbe839537485eaee7a7a8bc5cbc0f90d53617e80943e8a5b2e31cb851197ea6"
FFPROBE_URL="https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_${FFMPEG_VERSION}/ffprobe.zip"
FFMPEG_DIR="$TOOLS/ffmpeg-$FFMPEG_VERSION"
SHARP_VERSION="0.35.5"
SHARP_DIR="$TOOLS/sharp-$SHARP_VERSION"
# Apple's Worldwide Developer Relations intermediates that have not expired, from
# https://www.apple.com/certificateauthority/, each by its sha256: one of them issued every signing identity.
WWDR_CERTS=(
  "G2 9ED4B3B88C6A339CF1387895BDA9CA6EA31A6B5CE9EDF7511845923B0C8AC94C"
  "G3 DCF21878C77F4198E4B4614F03D696D89C66C66008D4244E1B99161AAC91601F"
  "G4 EA4757885538DD8CB59FF4556F676087D83C85E70902C122E42C0808B5BCE14C"
  "G5 53FD008278E5A595FE1E908AE9C5E5675F26243264A5A6438C023E3CE2870760"
  "G6 BDD4ED6E74691F0C2BFD01BE0296197AF1379E0418E2D300EFA9C3BEF642CA30"
)
LEASE_RUN_ENTRY="$TOOLS/lease-run.mts"
LEASE_RUN="$TOOLS/lease-run"

LEFT=0
ok()      { echo "✓ $*"; }
doing()   { echo "→ $*"; }
waiting() { echo "! $*" >&2; LEFT=1; }
would()   { if [[ "$CHECK" -eq 1 ]]; then echo "· would $*"; LEFT=1; return 1; fi; doing "$*"; }

# ── node, root's ─────────────────────────────────────────────────────────────
real_node=$(/usr/bin/python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$NODE_BIN" 2>/dev/null || true)
[[ -x "$real_node" ]] || { echo "no node at $NODE_BIN: install Node's own macOS package, or name one with --node" >&2; exit 2; }
if [[ "$(stat -f %u "$real_node")" != 0 || -n "$(find "$real_node" -perm -0022 2>/dev/null)" ]]; then
  echo "$real_node is not root's alone, and the helper runs on it as root: install Node's own macOS package (/usr/local/bin/node)" >&2
  exit 2
fi
node_major=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')
[[ "$node_major" -ge 22 ]] || { echo "the helper and the agent need node 22.18 or later" >&2; exit 2; }
ok "node $("$NODE_BIN" -v) ($real_node, root's)"

# ── Groups and the agent's user ─────────────────────────────────────────────
# The next free id at or above $1 among users' and groups' ids alike.
free_id() {
  local id="$1"
  while dscl . -search /Users UniqueID "$id" | grep . >/dev/null || dscl . -search /Groups PrimaryGroupID "$id" | grep . >/dev/null; do id=$((id + 1)); done
  echo "$id"
}

ensure_group() {
  local name="$1"
  if dscl . -read "/Groups/$name" PrimaryGroupID >/dev/null 2>&1; then
    ok "group $name"
  elif would "make the group $name"; then
    local gid; gid=$(free_id 400)
    dscl . -create "/Groups/$name"
    dscl . -create "/Groups/$name" PrimaryGroupID "$gid"
    dscl . -create "/Groups/$name" RealName "afk $name"
  fi
}
ensure_group "$AGENT_USER"
ensure_group "$LEASE_GROUP"

if dscl . -read "/Users/$AGENT_USER" UniqueID >/dev/null 2>&1; then
  ok "user $AGENT_USER"
  if dseditgroup -o checkmember -m "$AGENT_USER" admin >/dev/null 2>&1; then
    waiting "$AGENT_USER is an admin, and must not be: dseditgroup -o edit -d $AGENT_USER -t user admin"
  fi
elif would "make $AGENT_USER, a hidden non-admin user with no password and no login shell"; then
  uid=$(free_id 400)
  gid=$(dscl . -read "/Groups/$AGENT_USER" PrimaryGroupID | awk '{print $2}')
  dscl . -create "/Users/$AGENT_USER"
  dscl . -create "/Users/$AGENT_USER" UniqueID "$uid"
  dscl . -create "/Users/$AGENT_USER" PrimaryGroupID "$gid"
  dscl . -create "/Users/$AGENT_USER" UserShell /usr/bin/false
  dscl . -create "/Users/$AGENT_USER" NFSHomeDirectory "$AGENT_HOME"
  dscl . -create "/Users/$AGENT_USER" RealName "afk agent"
  dscl . -create "/Users/$AGENT_USER" Password '*'
  dscl . -create "/Users/$AGENT_USER" IsHidden 1
fi
if [[ "$CHECK" -eq 0 ]] && dscl . -read "/Users/$AGENT_USER" UniqueID >/dev/null 2>&1; then
  mkdir -p "$AFK_HOME/logs" "$AFK_HOME/mac-agent"
  chown -R "$AGENT_USER:$AGENT_USER" "$AGENT_HOME"
  chmod 700 "$AGENT_HOME"
fi

# ── The console: afk-console, logged in to the GUI and locked (AFK-1821) ────
# WebDriverAgent fails to start UI testing (AXDisableAccessibilityOnTermination:
# kAXErrorCannotComplete) where nobody is logged in to the GUI, and
# Virtualization.framework refuses a VM from loginwindow. So a simulator or VM
# host keeps one GUI session, of a user that holds nothing: never a person's,
# and never afk-agent's, whose token and keychains auto-login would expose.
CONSOLE_USER="afk-console"
CONSOLE_HOME="/Users/$CONSOLE_USER"
CONSOLE_LOCK="$TOOLS/console-lock"
CONSOLE_LOCK_LABEL="com.laurence79.afk.console-lock"
# A LaunchDaemon, root's, that waits for afk-console at the console and runs the lock as it, in its own
# domain. Background Task Management refuses a LaunchAgent no person approved ("Unable to verify trusted
# spawn … BTM policy"), in /Library or the user's own LaunchAgents, but runs a daemon root bootstrapped.
CONSOLE_LOCK_AT_LOGIN="$TOOLS/console-lock-at-login"
CONSOLE_LOCK_PLIST="/Library/LaunchDaemons/$CONSOLE_LOCK_LABEL.plist"
CONSOLE_LOCK_OLD_AGENT="/Library/LaunchAgents/$CONSOLE_LOCK_LABEL.plist"
CONSOLE_LOCK_LOG="/var/log/afk-console-lock.log"
CONSOLE_SSHD="/etc/ssh/sshd_config.d/050-afk-console.conf"
# loginwindow's PAM refuses a shell /etc/shells does not list (/usr/bin/false), and Open Directory checks a
# password only where the record names ShadowHash.
CONSOLE_SHELL="/bin/zsh"
CONSOLE_AUTHORITY=";ShadowHash;HASHLIST:<SALTED-SHA512-PBKDF2,SRP-RFC5054-4096-SHA512-PBKDF2>"
LOGINWINDOW="/Library/Preferences/com.apple.loginwindow"
if [[ -z "$ROLES" || "$ROLES" =~ (^|,)(simulator|vm)(,|$) ]]; then
  ensure_group "$CONSOLE_USER"
  if fdesetup isactive >/dev/null 2>&1; then
    waiting "FileVault is on, and it refuses auto-login: $CONSOLE_USER can't be logged in to the GUI until it is off (fdesetup disable)"
  fi

  if dscl . -read "/Users/$CONSOLE_USER" UniqueID >/dev/null 2>&1; then
    ok "user $CONSOLE_USER"
    if dseditgroup -o checkmember -m "$CONSOLE_USER" admin >/dev/null 2>&1; then
      waiting "$CONSOLE_USER is an admin, and must not be: dseditgroup -o edit -d $CONSOLE_USER -t user admin"
    fi
  elif would "make $CONSOLE_USER, a hidden non-admin user that only ever logs in to the GUI"; then
    uid=$(free_id 400)
    gid=$(dscl . -read "/Groups/$CONSOLE_USER" PrimaryGroupID | awk '{print $2}')
    dscl . -create "/Users/$CONSOLE_USER"
    dscl . -create "/Users/$CONSOLE_USER" UniqueID "$uid"
    dscl . -create "/Users/$CONSOLE_USER" PrimaryGroupID "$gid"
    dscl . -create "/Users/$CONSOLE_USER" UserShell "$CONSOLE_SHELL"
    dscl . -create "/Users/$CONSOLE_USER" NFSHomeDirectory "$CONSOLE_HOME"
    dscl . -create "/Users/$CONSOLE_USER" RealName "afk console"
    dscl . -create "/Users/$CONSOLE_USER" IsHidden 1
    dscl . -create "/Users/$CONSOLE_USER" AuthenticationAuthority "$CONSOLE_AUTHORITY"
    CONSOLE_MADE=1
  fi
  if dscl . -read "/Users/$CONSOLE_USER" UniqueID >/dev/null 2>&1; then
    if [[ "$(dscl . -read "/Users/$CONSOLE_USER" UserShell 2>/dev/null)" == "UserShell: $CONSOLE_SHELL" \
          && "$(dscl . -read "/Users/$CONSOLE_USER" AuthenticationAuthority 2>/dev/null)" == *";ShadowHash;"* ]]; then
      ok "$CONSOLE_USER may log in to the GUI (shell $CONSOLE_SHELL, a ShadowHash password)"
    elif would "give $CONSOLE_USER the shell $CONSOLE_SHELL and a ShadowHash authority, which loginwindow needs"; then
      dscl . -create "/Users/$CONSOLE_USER" UserShell "$CONSOLE_SHELL"
      dscl . -create "/Users/$CONSOLE_USER" AuthenticationAuthority "$CONSOLE_AUTHORITY"
    fi
  fi
  # A login shell would let it in over SSH too, were its password known: sshd refuses it outright.
  if [[ -f "$CONSOLE_SSHD" && "$(cat "$CONSOLE_SSHD")" == "DenyUsers $CONSOLE_USER" ]]; then
    ok "sshd refuses $CONSOLE_USER ($CONSOLE_SSHD)"
  elif would "have sshd refuse $CONSOLE_USER ($CONSOLE_SSHD)"; then
    install -d -o root -g wheel -m 755 /etc/ssh/sshd_config.d
    echo "DenyUsers $CONSOLE_USER" >"$CONSOLE_SSHD"
    chown root:wheel "$CONSOLE_SSHD"; chmod 644 "$CONSOLE_SSHD"
  fi

  if [[ "$CHECK" -eq 0 ]] && dscl . -read "/Users/$CONSOLE_USER" UniqueID >/dev/null 2>&1; then
    [[ -d "$CONSOLE_HOME/Library" ]] || (cd / && createhomedir -c -u "$CONSOLE_USER" >/dev/null)
    chmod 700 "$CONSOLE_HOME"
    # Its first login would otherwise stop at Setup Assistant's panes.
    sa="$CONSOLE_HOME/Library/Preferences/com.apple.SetupAssistant"
    for key in DidSeeCloudSetup DidSeePrivacy DidSeeSiriSetup DidSeeTouchIDSetup DidSeeScreenTime \
               DidSeeAppearanceSetup DidSeeAccessibility DidSeeActivationLock DidSeeIntelligence SkipFirstLoginOptimization; do
      defaults write "$sa" "$key" -bool true
    done
    defaults write "$sa" LastSeenCloudProductVersion "$(sw_vers -productVersion)"
    defaults write "$sa" LastSeenBuddyBuildVersion "$(sw_vers -buildVersion)"
    chown "$CONSOLE_USER:$CONSOLE_USER" "$sa.plist"
  fi

  # The lock, compiled from this checkout; root's, so afk-console only runs it.
  if [[ -x "$CONSOLE_LOCK" && -f "$CONSOLE_LOCK.swift" ]] && cmp -s "$HERE/mac-agent/console-lock.swift" "$CONSOLE_LOCK.swift"; then
    ok "console-lock is this checkout's ($CONSOLE_LOCK)"
  elif would "compile console-lock from this checkout at $CONSOLE_LOCK"; then
    install -d -o root -g wheel -m 755 "$TOOLS"
    built=$(mktemp -d)
    if xcrun swiftc -O -o "$built/console-lock" "$HERE/mac-agent/console-lock.swift" >/dev/null 2>&1; then
      install -o root -g wheel -m 755 "$built/console-lock" "$CONSOLE_LOCK"
      install -o root -g wheel -m 644 "$HERE/mac-agent/console-lock.swift" "$CONSOLE_LOCK.swift"
    else
      waiting "console-lock did not compile (xcrun swiftc): is Xcode selected?"
    fi
    rm -rf "$built"
  fi
  render_console_lock_at_login() {
    cat <<SCRIPT
#!/bin/sh
# afk's Mac service (AFK-1821), from scripts/setup-mac-host.sh: at boot, wait for $CONSOLE_USER's
# auto-login, then lock its screen as it, in its own launchd domain.
for _ in \$(seq 1 600); do
  if [ "\$(stat -f %Su /dev/console)" = $CONSOLE_USER ]; then break; fi
  sleep 1
done
if [ "\$(stat -f %Su /dev/console)" != $CONSOLE_USER ]; then echo "\$(date -u) $CONSOLE_USER never reached the console"; exit 1; fi
sleep 3
/bin/launchctl asuser "\$(id -u $CONSOLE_USER)" /usr/bin/sudo -n -u $CONSOLE_USER $CONSOLE_LOCK
said=\$?
echo "\$(date -u) console-lock exited \$said"
exit \$said
SCRIPT
  }
  render_console_lock_plist() {
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$CONSOLE_LOCK_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$CONSOLE_LOCK_AT_LOGIN</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$CONSOLE_LOCK_LOG</string>
  <key>StandardErrorPath</key><string>$CONSOLE_LOCK_LOG</string>
</dict>
</plist>
PLIST
  }
  if [[ -f "$CONSOLE_LOCK_OLD_AGENT" ]] && would "remove the old LaunchAgent $CONSOLE_LOCK_OLD_AGENT, which Background Task Management refuses"; then
    rm -f "$CONSOLE_LOCK_OLD_AGENT"
  fi
  if [[ -f "$CONSOLE_LOCK_AT_LOGIN" && -f "$CONSOLE_LOCK_PLIST" ]] && diff -q <(render_console_lock_at_login) "$CONSOLE_LOCK_AT_LOGIN" >/dev/null \
     && diff -q <(render_console_lock_plist) "$CONSOLE_LOCK_PLIST" >/dev/null && launchctl print "system/$CONSOLE_LOCK_LABEL" >/dev/null 2>&1; then
    ok "$CONSOLE_USER's screen is locked at every boot ($CONSOLE_LOCK_LABEL)"
  elif would "lock $CONSOLE_USER's screen at every boot (the LaunchDaemon $CONSOLE_LOCK_LABEL)"; then
    install -d -o root -g wheel -m 755 "$TOOLS"
    fresh=$(mktemp)
    render_console_lock_at_login >"$fresh"
    install -o root -g wheel -m 755 "$fresh" "$CONSOLE_LOCK_AT_LOGIN"
    rm -f "$fresh"
    render_console_lock_plist >"$CONSOLE_LOCK_PLIST"
    chown root:wheel "$CONSOLE_LOCK_PLIST"; chmod 644 "$CONSOLE_LOCK_PLIST"
    # Loading it runs it now too, which locks a console afk-console already holds.
    launchctl bootout "system/$CONSOLE_LOCK_LABEL" 2>/dev/null || true
    launchctl bootstrap system "$CONSOLE_LOCK_PLIST"
  fi

  # Auto-login reads the password from /etc/kcpassword, so the user has one: random, made here, set through
  # dscl's stdin and encoded into the file, never in argv or on screen, and nobody keeps it anywhere else.
  # A user made afresh gets a fresh one. It logs in only once its lock is in place, so a host never comes up
  # logged in and unlocked.
  if [[ -z "${CONSOLE_MADE:-}" && -f /etc/kcpassword && "$(stat -f %u%Lp /etc/kcpassword)" == 0600 \
        && "$(defaults read "$LOGINWINDOW" autoLoginUser 2>/dev/null)" == "$CONSOLE_USER" ]]; then
    ok "$CONSOLE_USER logs in to the GUI at boot (/etc/kcpassword)"
  elif ! [[ -x "$CONSOLE_LOCK" && -f "$CONSOLE_LOCK_AT_LOGIN" && -f "$CONSOLE_LOCK_PLIST" ]]; then
    waiting "$CONSOLE_USER is not logged in at boot until console-lock is in place"
  elif dscl . -read "/Users/$CONSOLE_USER" UniqueID >/dev/null 2>&1 && would "give $CONSOLE_USER a random password, kept only in /etc/kcpassword, and log it in at boot"; then
    password=$(openssl rand -hex 16)
    printf 'passwd /Users/%s %s\n' "$CONSOLE_USER" "$password" | TERM=dumb dscl . >/dev/null 2>&1
    rm -f /etc/kcpassword
    # The cipher macOS reads kcpassword with: XOR with its fixed key, NUL-terminated and padded to 12 bytes.
    ( umask 077
      printf '%s' "$password" | /usr/bin/python3 -c '
import sys
key = [0x7D, 0x89, 0x52, 0x23, 0xD2, 0xBC, 0xDD, 0xEA, 0xA3, 0xB9, 0x1F]
data = sys.stdin.buffer.read() + b"\0"
data += b"\0" * (-len(data) % 12)
sys.stdout.buffer.write(bytes(b ^ key[i % len(key)] for i, b in enumerate(data)))' >/etc/kcpassword )
    unset password
    chown root:wheel /etc/kcpassword; chmod 600 /etc/kcpassword
    defaults write "$LOGINWINDOW" autoLoginUser "$CONSOLE_USER"
  fi

  if [[ "$(stat -f %Su /dev/console)" == "$CONSOLE_USER" ]]; then
    ok "$CONSOLE_USER is logged in to the GUI"
    if ioreg -n Root -d1 -a | plutil -extract IOConsoleUsers xml1 -o - - 2>/dev/null | grep -A1 CGSSessionScreenIsLocked | grep '<true/>' >/dev/null; then
      ok "its screen is locked"
    else
      waiting "$CONSOLE_USER's screen is not locked: console-lock did not run at boot (see $CONSOLE_LOCK_LOG)"
    fi
  else
    waiting "$CONSOLE_USER is not logged in to the GUI yet: it is at the next boot (sudo shutdown -r now)"
  fi
fi

# ── /opt/afk: the pinned companion and the helper, root's ───────────────────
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
    chown -R root:wheel "$IDB_DIR"; chmod -R go-w "$IDB_DIR"
  fi
fi

if [[ -f "$HELPER_ENTRY" ]] && cmp -s "$HERE/mac-agent/helper.mts" "$HELPER_ENTRY"; then
  ok "the helper is this checkout's ($HELPER_ENTRY)"
elif would "install the helper from this checkout at $HELPER_ENTRY"; then
  install -d -o root -g wheel -m 755 "$TOOLS"
  install -o root -g wheel -m 644 "$HERE/mac-agent/helper.mts" "$HELPER_ENTRY"
  HELPER_CHANGED=1
fi

# Appium as `nobody` in its final directory, since its manifest records where its driver is; root's once it has.
# Priming it as nobody writes that manifest and its package hash, so a lease user's Appium only reads them:
# it refuses to start where it would have to write either (AFK-1762).
if [[ -f "$APPIUM_DIR/.installed" && "$(cat "$APPIUM_DIR/.installed")" == "$APPIUM_VERSION $APPIUM_XCUITEST_VERSION" ]]; then
  ok "Appium $APPIUM_VERSION with XCUITest $APPIUM_XCUITEST_VERSION ($APPIUM_DIR)"
elif would "install Appium $APPIUM_VERSION and XCUITest $APPIUM_XCUITEST_VERSION into $APPIUM_DIR, as nobody"; then
  install -d -o root -g wheel -m 755 "$TOOLS"
  rm -rf "$APPIUM_DIR"
  install -d -o nobody -g nobody -m 755 "$APPIUM_DIR"
  printf '{\n  "name": "afk-appium",\n  "private": true,\n  "dependencies": {\n    "appium": "%s",\n    "appium-xcuitest-driver": "%s"\n  }\n}' \
    "$APPIUM_VERSION" "$APPIUM_XCUITEST_VERSION" >"$APPIUM_DIR/package.json"
  chown nobody:nobody "$APPIUM_DIR/package.json"
  as_nobody() { sudo -n -u nobody env -i HOME="$APPIUM_DIR/.home" npm_config_cache="$APPIUM_DIR/.home/npm" \
    PATH="$(dirname "$real_node"):/usr/bin:/bin:/usr/sbin:/sbin" APPIUM_HOME="$APPIUM_DIR" "$@"; }
  # `driver list` writes the manifest; a start after it writes the package hash beside it.
  prime_appium() {
    local port pid
    as_nobody "$real_node" "$APPIUM_DIR/node_modules/appium/index.js" driver list --installed >/dev/null 2>&1 || return 1
    port=$(/usr/bin/python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
    sudo -n -u nobody env -i HOME="$APPIUM_DIR/.home" PATH="$(dirname "$real_node"):/usr/bin:/bin:/usr/sbin:/sbin" APPIUM_HOME="$APPIUM_DIR" \
      "$real_node" "$APPIUM_DIR/node_modules/appium/index.js" --address 127.0.0.1 --port "$port" >/dev/null 2>&1 &
    pid=$!
    for _ in $(seq 1 60); do curl -fsS -o /dev/null "http://127.0.0.1:$port/status" 2>/dev/null && break; sleep 1; done
    # sudo passes the signal on to Appium.
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    [[ -f "$APPIUM_DIR/node_modules/.cache/appium/extensions.yaml" && -f "$APPIUM_DIR/node_modules/.cache/appium/package.hash" ]]
  }
  # nobody may not read the checkout this runs from, so it works from the install.
  pushd "$APPIUM_DIR" >/dev/null
  if as_nobody "$(dirname "$real_node")/npm" install --no-audit --no-fund --loglevel=error && prime_appium; then
    rm -rf "$APPIUM_DIR/.home"
    echo "$APPIUM_VERSION $APPIUM_XCUITEST_VERSION" >"$APPIUM_DIR/.installed"
  else
    waiting "Appium did not install"
  fi
  popd >/dev/null
  chown -R root:wheel "$APPIUM_DIR"; chmod -R go-w "$APPIUM_DIR"
fi
if [[ -d "$WDA_DIR/WebDriverAgentRunner-Runner.app" ]]; then
  ok "WebDriverAgent $WDA_VERSION for the simulator ($WDA_DIR)"
elif [[ -d "$APPIUM_DIR" ]] && would "fetch WebDriverAgent $WDA_VERSION for the simulator into $WDA_DIR"; then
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
    chown -R root:wheel "$WDA_DIR"; chmod -R go-w "$WDA_DIR"
  fi
fi

# ffmpeg and sharp for composing a recording in its job (AFK-3651): ffmpeg checked against its sum,
# sharp installed as nobody, as Appium is, then both root's.
if [[ -x "$FFMPEG_DIR/ffmpeg" && -x "$FFMPEG_DIR/ffprobe" ]]; then
  ok "ffmpeg and ffprobe $FFMPEG_VERSION ($FFMPEG_DIR)"
elif would "fetch ffmpeg and ffprobe $FFMPEG_VERSION into $FFMPEG_DIR"; then
  staging="$FFMPEG_DIR.partial"
  rm -rf "$staging"; mkdir -p "$staging"
  failed=""
  for pair in "ffmpeg $FFMPEG_URL $FFMPEG_SHA256" "ffprobe $FFPROBE_URL $FFPROBE_SHA256"; do
    read -r name url pinned <<<"$pair"
    curl -fsSL "$url" -o "$staging/$name.zip"
    sum=$(shasum -a 256 "$staging/$name.zip" | cut -d' ' -f1)
    if [[ "$sum" != "$pinned" ]]; then failed="$name $FFMPEG_VERSION failed its checksum ($sum)"; break; fi
    /usr/bin/ditto -x -k "$staging/$name.zip" "$staging"
    rm "$staging/$name.zip"
  done
  if [[ -n "$failed" ]]; then
    rm -rf "$staging"
    waiting "$failed, so neither was unpacked"
  else
    install -d -o root -g wheel -m 755 "$TOOLS"
    rm -rf "$FFMPEG_DIR"; mv "$staging" "$FFMPEG_DIR"
    chown -R root:wheel "$FFMPEG_DIR"; chmod -R go-w "$FFMPEG_DIR"; chmod 755 "$FFMPEG_DIR/ffmpeg" "$FFMPEG_DIR/ffprobe"
  fi
fi
if [[ -f "$SHARP_DIR/.installed" && "$(cat "$SHARP_DIR/.installed")" == "$SHARP_VERSION" ]]; then
  ok "sharp $SHARP_VERSION ($SHARP_DIR)"
elif would "install sharp $SHARP_VERSION into $SHARP_DIR, as nobody"; then
  install -d -o root -g wheel -m 755 "$TOOLS"
  rm -rf "$SHARP_DIR"
  install -d -o nobody -g nobody -m 755 "$SHARP_DIR"
  printf '{\n  "name": "afk-sharp",\n  "private": true,\n  "dependencies": {\n    "sharp": "%s"\n  }\n}' "$SHARP_VERSION" >"$SHARP_DIR/package.json"
  chown nobody:nobody "$SHARP_DIR/package.json"
  pushd "$SHARP_DIR" >/dev/null
  if sudo -n -u nobody env -i HOME="$SHARP_DIR/.home" npm_config_cache="$SHARP_DIR/.home/npm" PATH="$(dirname "$real_node"):/usr/bin:/bin:/usr/sbin:/sbin" \
    "$(dirname "$real_node")/npm" install --no-audit --no-fund --loglevel=error; then
    rm -rf "$SHARP_DIR/.home"
    echo "$SHARP_VERSION" >"$SHARP_DIR/.installed"
  else
    waiting "sharp did not install"
  fi
  popd >/dev/null
  chown -R root:wheel "$SHARP_DIR"; chmod -R go-w "$SHARP_DIR"
fi

render_lease_run() {
  cat <<WRAPPER
#!/bin/sh
# afk's Mac service (AFK-1762), from scripts/setup-mac-host.sh: what the agent
# runs as a lease user besides xcrun and the companion.
exec $real_node $LEASE_RUN_ENTRY "\$@"
WRAPPER
}
if [[ -f "$LEASE_RUN_ENTRY" ]] && cmp -s "$HERE/mac-agent/lease-run.mts" "$LEASE_RUN_ENTRY" \
   && [[ -f "$LEASE_RUN" ]] && diff -q <(render_lease_run) "$LEASE_RUN" >/dev/null; then
  ok "lease-run is this checkout's ($LEASE_RUN)"
elif would "install lease-run from this checkout at $LEASE_RUN"; then
  install -d -o root -g wheel -m 755 "$TOOLS"
  install -o root -g wheel -m 644 "$HERE/mac-agent/lease-run.mts" "$LEASE_RUN_ENTRY"
  fresh=$(mktemp)
  render_lease_run >"$fresh"
  install -o root -g wheel -m 755 "$fresh" "$LEASE_RUN"
  rm -f "$fresh"
fi

# ── VMs: the VM runner in afk-console's session, and the golden image (AFK-1682) ──
VM_ROOT="/Users/Shared/afk-vm"
VM_RUNNER_ENTRY="$TOOLS/vm-runner.mts"
VM_RUNNER_LABEL="com.laurence79.afk.vm-runner"
# A LaunchDaemon that starts the runner in afk-console's GUI session, not a LaunchAgent: Background Task
# Management lets launchd start a legacy agent in /Library/LaunchAgents only where it holds a record of it, and
# on macOS 26 it refused this runner, as it did console-lock, at boot and after ("Unable to verify trusted
# spawn … BTM policy", 0xa1). It records a daemon root bootstraps, as it does the helper's and the agent's.
VM_RUNNER_PLIST="/Library/LaunchDaemons/$VM_RUNNER_LABEL.plist"
VM_RUNNER_OLD_PLIST="/Library/LaunchAgents/$VM_RUNNER_LABEL.plist"
if [[ -z "$ROLES" || "$ROLES" =~ (^|,)vm(,|$) ]]; then
  console_uid=$(dscl . -read "/Users/$CONSOLE_USER" UniqueID 2>/dev/null | awk '{print $2}')
  # Tart is FSL-1.1 (OpenAI): the Mac's admin installs it, and afk never ships it.
  if [[ -x "$TART_BIN" ]]; then
    ok "Tart $("$TART_BIN" --version 2>/dev/null | head -1) ($TART_BIN, $([[ -n "$TART_GIVEN" ]] && echo "named by --tart" || echo "found without --tart"))" # pipefail-ok: inside ok's argument, whose status nothing reads
  else
    if [[ -n "$TART_GIVEN" ]]; then
      waiting "there is no Tart at $TART_BIN, which --tart names"
    else
      waiting "there is no Tart at ${TART_PLACES[0]} or ${TART_PLACES[1]}: the Mac's admin installs it, or names another with --tart"
    fi
    echo "  curl -fsSLo /tmp/tart.tar.gz https://github.com/openai/tart/releases/download/$TART_VERSION/tart.tar.gz && echo \"$TART_SHA256  /tmp/tart.tar.gz\" | shasum -a 256 -c && sudo tar -xzf /tmp/tart.tar.gz -C /Applications tart.app" >&2
    echo "  then run this again with --tart /Applications/tart.app/Contents/MacOS/tart" >&2
  fi

  agent_gid=$(dscl . -read "/Groups/$AGENT_USER" PrimaryGroupID 2>/dev/null | awk '{print $2}')
  if [[ -d "$VM_ROOT" && "$(stat -f %Su:%Sg:%Lp "$VM_ROOT")" == "$CONSOLE_USER:$AGENT_USER:750" ]]; then
    ok "$VM_ROOT ($CONSOLE_USER's, group $AGENT_USER, mode 750)"
  elif [[ -n "$console_uid" && -n "$agent_gid" ]] && would "make $VM_ROOT, $CONSOLE_USER's in $AGENT_USER's group, mode 750"; then
    install -d -o "$CONSOLE_USER" -g "$AGENT_USER" -m 750 "$VM_ROOT"
  fi

  if [[ -f "$VM_RUNNER_ENTRY" ]] && cmp -s "$HERE/mac-agent/vm-runner.mts" "$VM_RUNNER_ENTRY"; then
    ok "the VM runner is this checkout's ($VM_RUNNER_ENTRY)"
  elif would "install the VM runner from this checkout at $VM_RUNNER_ENTRY"; then
    install -d -o root -g wheel -m 755 "$TOOLS"
    install -o root -g wheel -m 644 "$HERE/mac-agent/vm-runner.mts" "$VM_RUNNER_ENTRY"
    VM_RUNNER_CHANGED=1
  fi
  if [[ -f "$VM_RUNNER_OLD_PLIST" ]] && would "remove the VM runner's LaunchAgent, which macOS refuses ($VM_RUNNER_OLD_PLIST)"; then
    [[ -n "$console_uid" ]] && launchctl bootout "gui/$console_uid/$VM_RUNNER_LABEL" 2>/dev/null || true
    rm -f "$VM_RUNNER_OLD_PLIST"
  fi
  # As afk-console, with nothing of root's environment, in its GUI session: launchd restarts it until that session is
  # there, and the runner itself exits for anyone but afk-console.
  render_vm_runner_plist() {
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$VM_RUNNER_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/launchctl</string>
    <string>asuser</string>
    <string>$console_uid</string>
    <string>/usr/bin/sudo</string>
    <string>-n</string>
    <string>-u</string>
    <string>$CONSOLE_USER</string>
    <string>-H</string>
    <string>/usr/bin/env</string>
    <string>-i</string>
    <string>HOME=$CONSOLE_HOME</string>
    <string>PATH=$(dirname "$TART_BIN"):/usr/bin:/bin:/usr/sbin:/sbin</string>
    <string>AFK_TART=$TART_BIN</string>
    <string>$real_node</string>
    <string>$VM_RUNNER_ENTRY</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>/var/log/afk-vm-runner.log</string>
  <key>StandardErrorPath</key><string>/var/log/afk-vm-runner.log</string>
</dict>
</plist>
PLIST
  }
  console_logged_in() { [[ -n "$console_uid" && "$(stat -f %Su /dev/console)" == "$CONSOLE_USER" ]]; }
  if [[ -z "$console_uid" ]]; then
    waiting "the VM runner waits for $CONSOLE_USER"
  elif [[ -z "${VM_RUNNER_CHANGED:-}" && -f "$VM_RUNNER_PLIST" ]] && diff -q <(render_vm_runner_plist) "$VM_RUNNER_PLIST" >/dev/null \
       && launchctl print "system/$VM_RUNNER_LABEL" >/dev/null 2>&1; then
    ok "$VM_RUNNER_LABEL loaded, running the VM runner as $CONSOLE_USER in its session"
  elif would "install and load $VM_RUNNER_LABEL, running the VM runner as $CONSOLE_USER in its session"; then
    render_vm_runner_plist >"$VM_RUNNER_PLIST"
    chown root:wheel "$VM_RUNNER_PLIST"; chmod 644 "$VM_RUNNER_PLIST"
    launchctl bootout "system/$VM_RUNNER_LABEL" 2>/dev/null || true
    for _ in $(seq 1 30); do launchctl print "system/$VM_RUNNER_LABEL" >/dev/null 2>&1 || break; sleep 1; done
    launchctl bootstrap system "$VM_RUNNER_PLIST"
  fi
  if console_logged_in; then
    for _ in $(seq 1 20); do [[ -S "$VM_ROOT/runner.sock" ]] && break; sleep 0.5; done
    if [[ -S "$VM_ROOT/runner.sock" ]]; then ok "the VM runner listens on $VM_ROOT/runner.sock"
    else waiting "the VM runner is not listening: see /var/log/afk-vm-runner.log"; fi
  else
    waiting "the VM runner starts VMs only once $CONSOLE_USER is logged in to the GUI, at the next boot"
  fi

  # Tart as afk-console, whose VMs and images they are; `run` only in its GUI session, where a VM may start.
  as_console() { sudo -n -u "$CONSOLE_USER" -H env -i HOME="$CONSOLE_HOME" PATH="$(dirname "$TART_BIN"):/usr/bin:/bin:/usr/sbin:/sbin" "$@"; }
  in_console_session() { launchctl asuser "$console_uid" sudo -n -u "$CONSOLE_USER" -H env -i HOME="$CONSOLE_HOME" PATH="$(dirname "$TART_BIN"):/usr/bin:/bin:/usr/sbin:/sbin" "$@"; }
fi

# ── The golden image's layer, through the helper's fence (AFK-3446) ──────────
# The helper's anchor drops everything a VM sends but DHCP and its job's own ports, DNS included, so the
# layering VM's brew gets out only by name: through the VM runner's proxy in its `layer` mode, run as
# afk-console from the copy installed under /opt/afk, for that VM's address alone at port 3129, with
# Homebrew's hosts alone. The helper's `vmlayer` passes that address to that port and nothing else, beside
# the agent's own fence, and closes itself within the hour. The script closes both straight after brew,
# and again on any exit. It never boots out the helper or flushes the anchor.
# The helper's answer to one request, a JSON line on its socket; fails on an error or no answer.
helper_say() {
  "$real_node" -e '
    const s = require("node:net").connect(process.argv[1]);
    let b = "";
    s.setTimeout(30000, () => { console.error("the helper did not answer"); process.exit(1); });
    s.on("data", (d) => { b += d; });
    s.on("error", (e) => { console.error(e.message); process.exit(1); });
    s.on("close", () => {
      let r; try { r = JSON.parse(b); } catch { console.error("the helper did not answer"); process.exit(1); }
      if (r.error) { console.error(r.error); process.exit(1); }
      process.stdout.write(JSON.stringify(r.ok));
    });
    s.write(process.argv[2] + "\n");
  ' "$HELPER_SOCKET" "$1"
}
layer_ip=""; layer_pid=""; layer_log=""
layer_close() {
  if [[ -n "$layer_ip" ]]; then
    helper_say '{"verb":"vmlayer"}' >/dev/null || waiting "the helper did not close the layer for $layer_ip: it closes itself within the hour"
    layer_ip=""
  fi
  if [[ -n "$layer_pid" ]]; then
    kill "$layer_pid" 2>/dev/null || true
    wait "$layer_pid" 2>/dev/null || true
    layer_pid=""
  fi
}
# The VMs running now, the agent's and any other: a Mac runs two at once at most (VM_SLOTS).
vms_running() {
  as_console "$TART_BIN" list --format json 2>/dev/null \
    | /usr/bin/python3 -c 'import json,sys; print(sum(1 for r in json.load(sys.stdin) if r.get("State")=="running"))' 2>/dev/null || echo 0
}
# Boot `$1`, a clone of the pulled image, and put afk's layer onto it through the layer's proxy.
layer_onto() {
  local layering="$1" run_pid up="" ip="" out="" i
  in_console_session "$TART_BIN" run --no-graphics --no-clipboard "$layering" >/dev/null 2>&1 &
  run_pid=$!
  for _ in $(seq 1 90); do
    as_console "$TART_BIN" exec "$layering" /usr/bin/true >/dev/null 2>&1 && { up=1; break; }
    sleep 2
  done
  [[ -n "$up" ]] && ip=$(as_console "$TART_BIN" ip "$layering" --wait 60 2>/dev/null || true)
  if [[ -n "$ip" ]]; then
    layer_log=$(mktemp "${TMPDIR:-/tmp}/afk-layer.XXXXXX")
    # sudo itself, not a function in a subshell, so `$!` is a pid whose SIGTERM reaches the proxy.
    sudo -n -u "$CONSOLE_USER" -H env -i HOME="$CONSOLE_HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin "$real_node" "$VM_RUNNER_ENTRY" layer "$ip" >"$layer_log" 2>&1 &
    layer_pid=$!
    for _ in $(seq 1 120); do
      out=$(sed -n '/.* layer: .* out through \([0-9.]*:[0-9]*\)$/{s//\1/p;q;}' "$layer_log")
      [[ -n "$out" ]] && break
      kill -0 "$layer_pid" 2>/dev/null || break
      sleep 0.25
    done
  fi
  if [[ -n "$out" ]] && helper_say "{\"verb\":\"vmlayer\",\"ip\":\"$ip\"}" >/dev/null; then
    layer_ip="$ip"
    # The proxy in brew's environment alone, never the guest's system settings, which the image would keep.
    if as_console "$TART_BIN" exec "$layering" /bin/bash -lc "export HTTPS_PROXY=http://$out HTTP_PROXY=http://$out https_proxy=http://$out http_proxy=http://$out && eval \"\$(/opt/homebrew/bin/brew shellenv)\" && for t in $VM_TOOLS; do command -v \"\$t\" >/dev/null || brew install \"\$t\" || exit 1; done"; then
      i=1
    fi
  fi
  layer_close
  [[ -n "$layer_log" ]] && { sed 's/^/  layer proxy: /' "$layer_log" >&2; rm -f "$layer_log"; layer_log=""; }
  if [[ -n "${i:-}" ]]; then
    # Shut down from inside, so the guest writes its disk out: `tart stop` lost the layer to a cut-off guest.
    as_console "$TART_BIN" exec "$layering" /usr/bin/sudo -n /sbin/shutdown -h now >/dev/null 2>&1 || true
    for _ in $(seq 1 90); do kill -0 "$run_pid" 2>/dev/null || break; sleep 2; done
    as_console "$TART_BIN" stop "$layering" >/dev/null 2>&1 || true
    wait "$run_pid" 2>/dev/null || true
    return 0
  fi
  [[ -z "$out" && -n "$ip" ]] && waiting "the layer's proxy did not start for $ip"
  as_console "$TART_BIN" stop "$layering" >/dev/null 2>&1 || true
  wait "$run_pid" 2>/dev/null || true
  return 1
}
# The golden image `afk-xcode-<version>` from $VM_IMAGE, once the helper that fences its layer answers.
golden_image() {
  local images name layering
  images=$( { [[ -x "$TART_BIN" && -n "$console_uid" ]] && as_console "$TART_BIN" list --format json 2>/dev/null; } \
    | /usr/bin/python3 -c 'import json,re,sys; print(" ".join(r["Name"] for r in json.load(sys.stdin) if r.get("Source")=="local" and re.match(r"^afk-xcode-\d", r["Name"])))' 2>/dev/null || true)
  if [[ -n "$VM_IMAGE" ]]; then
    name="afk-xcode-${VM_IMAGE##*:}"
    if [[ " $images " == *" $name "* ]]; then
      ok "the golden image $name"
    elif ! console_logged_in || [[ ! -x "$TART_BIN" ]]; then
      waiting "$name can be made only with Tart installed and $CONSOLE_USER logged in to the GUI"
    elif ! helper_say '{"verb":"hello"}' 2>/dev/null | grep '"vmlayer"' >/dev/null; then
      waiting "$name can be made only once the helper answers with vmlayer, which fences its layer: see /var/log/afk-mac-helper.log"
    elif [[ "$(vms_running)" -ge 2 ]]; then
      waiting "$name can't be made while two VMs run, a Mac's most: run this again once a job ends"
    elif would "make the golden image $name: $VM_IMAGE with afk's layer ($VM_TOOLS), about 70 GB"; then
      layering="$name-layering"
      as_console "$TART_BIN" delete "$layering" >/dev/null 2>&1 || true
      # The pull runs on the host, outside the anchor.
      if as_console "$TART_BIN" clone "$VM_IMAGE" "$layering"; then
        trap 'layer_close' EXIT
        trap 'layer_close; exit 130' INT TERM HUP
        if layer_onto "$layering"; then
          as_console "$TART_BIN" rename "$layering" "$name"
          # The pulled image's cache is as large again, and nothing clones from it once the golden image is made.
          as_console "$TART_BIN" delete "$VM_IMAGE" >/dev/null 2>&1 || true
          ok "the golden image $name"
        else
          as_console "$TART_BIN" delete "$layering" >/dev/null 2>&1 || true
          waiting "afk's layer did not go onto $VM_IMAGE ($VM_TOOLS)"
        fi
        trap - EXIT INT TERM HUP
      else
        waiting "Tart could not pull $VM_IMAGE"
      fi
    fi
  elif [[ -n "$images" ]]; then
    ok "golden images: $images"
  else
    waiting "there is no golden image for builds to run in: run this again with --vm-image ghcr.io/cirruslabs/macos-tahoe-xcode:<Xcode version>"
  fi
}
# ── end of the golden image's layer ──────────────────────────────────────────

for dir in /var/db/afk-mac-helper:700 /Users/Shared/afk-leases:711; do
  path="${dir%%:*}"; mode="${dir##*:}"
  if [[ -d "$path" && "$(stat -f %Lp "$path")" == "$mode" && "$(stat -f %u "$path")" == 0 ]]; then
    ok "$path"
  elif would "make $path, root's, mode $mode"; then
    install -d -o root -g wheel -m "$mode" "$path"
  fi
done

# ── Apple's intermediates, for codesign (AFK-11379) ─────────────────────────
SYSTEM_KEYCHAIN="/Library/Keychains/System.keychain"
wwdr_held() { security find-certificate -a -Z "$SYSTEM_KEYCHAIN" 2>/dev/null | grep -F "SHA-256 hash: $1" >/dev/null; }
for cert in "${WWDR_CERTS[@]}"; do
  gen="${cert%% *}"; want="${cert##* }"
  if wwdr_held "$want"; then
    ok "Apple's WWDR intermediate $gen in the System keychain"
  elif would "add Apple's WWDR intermediate $gen to the System keychain"; then
    file="$HERE/mac-agent/apple-wwdr/$gen.cer"
    sum=$(/usr/bin/openssl x509 -in "$file" -outform DER 2>/dev/null | shasum -a 256 | cut -d' ' -f1 | tr 'a-f' 'A-F' || true)
    if [[ "$sum" != "$want" ]]; then
      waiting "$file failed its checksum ($sum), so it was not added"
    elif ! security add-certificates -k "$SYSTEM_KEYCHAIN" "$file" || ! wwdr_held "$want"; then
      waiting "Apple's WWDR intermediate $gen did not reach the System keychain, and a build signed by it fails"
    fi
  fi
done

# ── sudoers ──────────────────────────────────────────────────────────────────
render_sudoers() {
  cat <<SUDOERS
# afk's Mac service (AFK-1005), from scripts/setup-mac-host.sh: the agent runs
# a lease's simulators as its lease user, and nothing else as anyone.
Defaults:$AGENT_USER umask=0007, umask_override
$AGENT_USER ALL=(%$LEASE_GROUP) NOPASSWD: /usr/bin/xcrun, $IDB_DIR/idb_companion, $IDB_DIR/sim-video, $LEASE_RUN
SUDOERS
}
if [[ -f "$SUDOERS" ]] && diff -q <(render_sudoers) "$SUDOERS" >/dev/null; then
  ok "$SUDOERS"
elif would "write $SUDOERS"; then
  fresh=$(mktemp)
  render_sudoers >"$fresh"
  if visudo -cf "$fresh" >/dev/null; then
    install -o root -g wheel -m 440 "$fresh" "$SUDOERS"
  else
    waiting "the sudoers line did not check, so $SUDOERS was not written"
  fi
  rm -f "$fresh"
fi

# ── The helper's LaunchDaemon ────────────────────────────────────────────────
render_helper_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$HELPER_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$real_node</string>
    <string>$HELPER_ENTRY</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AFK_MAC_AGENT_GROUP</key><string>$AGENT_USER</string>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/var/log/afk-mac-helper.log</string>
  <key>StandardErrorPath</key><string>/var/log/afk-mac-helper.log</string>
</dict>
</plist>
PLIST
}

load_daemon() {
  local label="$1" plist="$2"
  launchctl bootout "system/$label" 2>/dev/null || true
  for _ in $(seq 1 30); do
    launchctl print "system/$label" >/dev/null 2>&1 || break
    sleep 1
  done
  launchctl bootstrap system "$plist"
}

if [[ -z "${HELPER_CHANGED:-}" && -f "$HELPER_PLIST" ]] && diff -q <(render_helper_plist) "$HELPER_PLIST" >/dev/null \
   && launchctl print "system/$HELPER_LABEL" >/dev/null 2>&1; then
  ok "$HELPER_LABEL loaded"
elif would "install and load $HELPER_LABEL"; then
  render_helper_plist >"$HELPER_PLIST"
  chown root:wheel "$HELPER_PLIST"; chmod 644 "$HELPER_PLIST"
  load_daemon "$HELPER_LABEL" "$HELPER_PLIST"
  for _ in $(seq 1 20); do [[ -S "$HELPER_SOCKET" ]] && break; sleep 0.5; done
  [[ -S "$HELPER_SOCKET" ]] || waiting "the helper is not listening on $HELPER_SOCKET: see /var/log/afk-mac-helper.log"
fi

# ── The golden image, once the helper that fences its layer is loaded (AFK-3446) ──
if [[ -z "$ROLES" || "$ROLES" =~ (^|,)vm(,|$) ]]; then
  golden_image
fi

# ── The agent ────────────────────────────────────────────────────────────────
render_agent_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT_LABEL</string>
  <key>UserName</key><string>$AGENT_USER</string>
  <key>GroupName</key><string>$AGENT_USER</string>
  <key>ProgramArguments</key>
  <array>
    <string>$real_node</string>
    <string>$AGENT_ENTRY</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AFK_COORDINATOR_URL</key><string>$JOIN_URL</string>
    <key>AFK_MAC_TOKEN_FILE</key><string>$TOKEN_FILE</string>${ROLES:+
    <key>AFK_MAC_ROLES</key><string>$ROLES</string>}${ALLOW:+
    <key>AFK_MAC_LEASE_ALLOW</key><string>$ALLOW</string>}${PRINTERS:+
    <key>AFK_MAC_PRINTERS</key><string>$PRINTERS</string>}
    <key>AFK_HOME</key><string>$AFK_HOME</string>
    <key>HOME</key><string>$AGENT_HOME</string>
    <key>PATH</key><string>$(dirname "$real_node"):/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- A security session of its own: without one, codesign finds no identity in a signing job's keychain however the
       search list names it, since afk-agent never logs in (AFK-1682). -->
  <key>SessionCreate</key><true/>
  <key>StandardOutPath</key><string>$AFK_HOME/logs/mac-agent.log</string>
  <key>StandardErrorPath</key><string>$AFK_HOME/logs/mac-agent.err.log</string>
</dict>
</plist>
PLIST
}

# curl to the coordinator: through a hub's door with the Mac's certificate
# (AFK-2201), where it holds one.
coordinator_curl() {
  if [[ -n "$DOOR_URL" ]]; then
    [[ -s "$DOOR_PEM" ]] || return 1
    curl --cert "$DOOR_PEM" --key "$DOOR_PEM" "$@"
  else
    curl "$@"
  fi
}

# Whether the coordinator still takes the token in the file, and on a hub the
# certificate beside it. The header goes to curl on its stdin.
token_good() {
  [[ -s "$TOKEN_FILE" ]] && printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")" \
    | coordinator_curl -fsS -o /dev/null -H @- "$JOIN_URL/api/macs/agent/whoami" 2>/dev/null
}

# Trade the join code for the Mac's token, and on a hub its first
# certificate, printing the coordinator's answer: setup-mac.sh's trade
# (AFK-1931). The key is made in a mode-700 directory and kept only beside
# the certificate it was signed for, in $DOOR_PEM, mode 600.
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
  if token_good; then
    ok "joined to $JOIN_URL (its token is in $TOKEN_FILE)"
  elif would "join $JOIN_URL with the join code, keeping the Mac's token in $TOKEN_FILE"; then
    answer=$(trade_code) || { echo "could not reach ${DOOR_URL:-$JOIN_URL}" >&2; exit 1; }
    # The agent renews the certificate in place, so the directory is its own.
    [[ -z "$DOOR_URL" || ! -d "$DOOR_DIR" ]] || chown -R "$AGENT_USER:$AGENT_USER" "$DOOR_DIR"
    ( umask 077
      /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("token",""))' <<<"$answer" >"$TOKEN_FILE.new" 2>/dev/null || true )
    if [[ ! -s "$TOKEN_FILE.new" || "$(wc -c <"$TOKEN_FILE.new")" -lt 10 ]]; then
      rm -f "$TOKEN_FILE.new"
      why=$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("error",""))' <<<"$answer" 2>/dev/null || true)
      echo "afk refused the join: ${why:-$answer}" >&2
      exit 1
    fi
    unset answer
    chown "$AGENT_USER:$AGENT_USER" "$TOKEN_FILE.new"; chmod 600 "$TOKEN_FILE.new"
    mv "$TOKEN_FILE.new" "$TOKEN_FILE"
    token_good || { echo "the token in $TOKEN_FILE is not taken" >&2; exit 1; }
    ok "joined to $JOIN_URL"
  fi

  fresh_agent="$(mktemp)"
  if printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")" \
       | coordinator_curl -fsS -H @- "$JOIN_URL/api/macs/agent-source" -o "$fresh_agent"; then
    if [[ -f "$AGENT_ENTRY" ]] && cmp -s "$fresh_agent" "$AGENT_ENTRY"; then
      ok "the Mac agent is $JOIN_URL's"
      rm -f "$fresh_agent"
    elif would "install the Mac agent from $JOIN_URL at $AGENT_ENTRY"; then
      install -o "$AGENT_USER" -g "$AGENT_USER" -m 644 "$fresh_agent" "$AGENT_ENTRY"
      rm -f "$fresh_agent"
      AGENT_CHANGED=1
    else
      rm -f "$fresh_agent"
    fi
  else
    rm -f "$fresh_agent"
    waiting "could not download the Mac agent from $JOIN_URL"
  fi

  if [[ -f "$AGENT_ENTRY" ]]; then
    if [[ -z "${AGENT_CHANGED:-}" && -f "$AGENT_PLIST" ]] && diff -q <(render_agent_plist) "$AGENT_PLIST" >/dev/null \
       && launchctl print "system/$AGENT_LABEL" >/dev/null 2>&1; then
      ok "$AGENT_LABEL loaded, as $AGENT_USER"
    elif would "install and load $AGENT_LABEL, as $AGENT_USER"; then
      render_agent_plist >"$AGENT_PLIST"
      chown root:wheel "$AGENT_PLIST"; chmod 644 "$AGENT_PLIST"
      load_daemon "$AGENT_LABEL" "$AGENT_PLIST"
    fi
  fi
fi

# ── The host's upkeep (AFK-2892) ─────────────────────────────────────────────
UPKEEP_LABEL="com.laurence79.afk.host-upkeep"
UPKEEP_PLIST="/Library/LaunchDaemons/$UPKEEP_LABEL.plist"
UPKEEP_ENTRY="$TOOLS/host-upkeep.sh"
UPKEEP_STATE="/var/db/afk-host-upkeep"
# GitHub's published host key (docs.github.com, "GitHub's SSH key fingerprints"), pinned: the upkeep's ssh
# takes no other.
GITHUB_HOST_KEY="github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
# This run's arguments as the upkeep runs setup with them: never a join, the door, --upkeep or --check.
upkeep_args() {
  local i=0 a
  while [[ $i -lt ${#GIVEN[@]} ]]; do
    a="${GIVEN[$i]}"
    case "$a" in
      --check) i=$((i + 1)) ;;
      --join) i=$((i + 3)) ;;
      --door | --upkeep) i=$((i + 2)) ;;
      *) printf '%s\n' "$a"; i=$((i + 1)) ;;
    esac
  done
}
render_upkeep_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$UPKEEP_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$UPKEEP_ENTRY</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>600</integer>
  <key>StandardOutPath</key><string>/var/log/afk-host-upkeep.log</string>
  <key>StandardErrorPath</key><string>/var/log/afk-host-upkeep.log</string>
</dict>
</plist>
PLIST
}
if [[ -n "$UPKEEP_REMOTE" || -d "$UPKEEP_STATE" ]]; then
  if [[ -d "$UPKEEP_STATE" && "$(stat -f %u:%Lp "$UPKEEP_STATE")" == "0:700" ]]; then
    ok "$UPKEEP_STATE"
  elif would "make $UPKEEP_STATE, root's, mode 700"; then
    install -d -o root -g wheel -m 700 "$UPKEEP_STATE"
  fi
  if [[ -f "$UPKEEP_ENTRY" ]] && cmp -s "$HERE/scripts/mac-host-upkeep.sh" "$UPKEEP_ENTRY"; then
    ok "the host's upkeep is this checkout's ($UPKEEP_ENTRY)"
  elif would "install the host's upkeep from this checkout at $UPKEEP_ENTRY"; then
    install -d -o root -g wheel -m 755 "$TOOLS"
    install -o root -g wheel -m 755 "$HERE/scripts/mac-host-upkeep.sh" "$UPKEEP_ENTRY"
  fi
  if [[ -d "$UPKEEP_STATE/afk.git" ]]; then
    ok "the upkeep's clone ($UPKEEP_STATE/afk.git)"
  elif would "make the upkeep's bare clone in $UPKEEP_STATE/afk.git"; then
    git init --bare --quiet "$UPKEEP_STATE/afk.git"
  fi
  if [[ -n "$UPKEEP_REMOTE" && -d "$UPKEEP_STATE/afk.git" ]]; then
    if [[ "$(git -C "$UPKEEP_STATE/afk.git" remote get-url origin 2>/dev/null)" == "$UPKEEP_REMOTE" ]]; then
      ok "the upkeep fetches from $UPKEEP_REMOTE"
    elif would "fetch the upkeep's clone from $UPKEEP_REMOTE"; then
      git -C "$UPKEEP_STATE/afk.git" remote remove origin 2>/dev/null || true
      git -C "$UPKEEP_STATE/afk.git" remote add -t main origin "$UPKEEP_REMOTE"
    fi
  fi
  if [[ -f "$UPKEEP_STATE/known_hosts" ]] && [[ "$(cat "$UPKEEP_STATE/known_hosts")" == "$GITHUB_HOST_KEY" ]]; then
    ok "GitHub's host key, pinned"
  elif would "pin GitHub's host key in $UPKEEP_STATE/known_hosts"; then
    ( umask 077; echo "$GITHUB_HOST_KEY" >"$UPKEEP_STATE/known_hosts" )
  fi
  # The deploy key is made here, so its private half never leaves the Mac; it is named for the Mac.
  upkeep_key_name="afk-host-upkeep-$(scutil --get LocalHostName 2>/dev/null | tr -cd 'A-Za-z0-9-' || true)"
  if [[ -s "$UPKEEP_STATE/deploy_key" && -s "$UPKEEP_STATE/deploy_key.pub" ]]; then
    ok "the upkeep's deploy key: add its public half, read-only, as $upkeep_key_name, if the repo lacks it: $(cat "$UPKEEP_STATE/deploy_key.pub")"
  elif would "make the upkeep's deploy key, $upkeep_key_name"; then
    rm -f "$UPKEEP_STATE/deploy_key" "$UPKEEP_STATE/deploy_key.pub"
    ssh-keygen -q -t ed25519 -N "" -C "$upkeep_key_name" -f "$UPKEEP_STATE/deploy_key"
    chmod 600 "$UPKEEP_STATE/deploy_key"
    echo "  add this as a read-only deploy key on the git of record, titled $upkeep_key_name: $(cat "$UPKEEP_STATE/deploy_key.pub")"
  fi
  if [[ -n "$UPKEEP_REMOTE" ]]; then
    saved="$(upkeep_args)"
    if [[ -f "$UPKEEP_STATE/args" && "$(cat "$UPKEEP_STATE/args")" == "$saved" ]]; then
      ok "the upkeep runs setup with: $(tr '\n' ' ' <"$UPKEEP_STATE/args")"
    elif would "keep this run's arguments for the upkeep: $(tr '\n' ' ' <<<"$saved")"; then
      ( umask 077; printf '%s' "$saved" >"$UPKEEP_STATE/args"; [[ -z "$saved" ]] || echo >>"$UPKEEP_STATE/args" )
    fi
    # The commit this run installs, from its checkout: the upkeep moves only forward from it.
    here_commit=$(git -C "$HERE" rev-parse --verify --quiet HEAD 2>/dev/null || true)
    if [[ ! "$here_commit" =~ ^[0-9a-f]{40}$ ]]; then
      waiting "the host's upkeep needs a checkout of afk, which names the commit it installs: run this from a git checkout"
    elif [[ "$(cat "$UPKEEP_STATE/installed" 2>/dev/null || true)" == "$here_commit" ]]; then
      ok "the upkeep has $here_commit installed"
    elif would "record $here_commit as installed, which the upkeep moves forward from"; then
      ( umask 077; echo "$here_commit" >"$UPKEEP_STATE/installed" )
      rm -f "$UPKEEP_STATE/failed"
    fi
  fi
  if [[ -f "$UPKEEP_PLIST" ]] && diff -q <(render_upkeep_plist) "$UPKEEP_PLIST" >/dev/null \
     && launchctl print "system/$UPKEEP_LABEL" >/dev/null 2>&1; then
    ok "$UPKEEP_LABEL loaded"
  elif [[ -n "${AFK_UPKEEP_RUN:-}" ]]; then
    # Run by the upkeep itself, which a reload would stop mid-run: written, and loaded at the next boot.
    if would "write $UPKEEP_PLIST, which loads at the next boot"; then
      render_upkeep_plist >"$UPKEEP_PLIST"
      chown root:wheel "$UPKEEP_PLIST"; chmod 644 "$UPKEEP_PLIST"
    fi
  elif would "install and load $UPKEEP_LABEL"; then
    render_upkeep_plist >"$UPKEEP_PLIST"
    chown root:wheel "$UPKEEP_PLIST"; chmod 644 "$UPKEEP_PLIST"
    load_daemon "$UPKEEP_LABEL" "$UPKEEP_PLIST"
  fi
fi

selected=$(xcode-select -p 2>/dev/null || true)
[[ "$selected" == *.app/Contents/Developer ]] || waiting "no Xcode is selected: the Mac's admin runs scripts/setup-mac.sh and sudo xcode-select -s"

if [[ "$LEFT" -eq 0 ]]; then
  echo "✓ this Mac is a host for afk's Mac service"
else
  echo "! this Mac is not fully set up as a host: see the lines marked above" >&2
fi
exit "$LEFT"
