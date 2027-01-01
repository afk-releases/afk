#!/bin/bash
#
# The host's upkeep (AFK-2892): moves a Mac host's root parts, the helper,
# lease-run and the VM runner, to the afk commit its hub runs, with nobody at
# the Mac. setup-mac-host.sh --upkeep installs it as /opt/afk/host-upkeep.sh,
# root's, run by the LaunchDaemon com.laurence79.afk.host-upkeep every ten
# minutes and at load. Each run:
#
#   1. asks the hub which commit it runs: the `x-afk-commit` header on the
#      agent's download, through the door with the Mac's own token (on curl's
#      stdin) and certificate, each read as the agent from a file it owns.
#      That header only picks a commit: 12 hex, and nothing else the hub says
#      is read;
#   2. fetches main from the git of record into its own bare clone, with the
#      read-only deploy key setup made, GitHub's host key pinned and no hooks,
#      expands the 12 hex there, and goes on only where the commit is on main
#      and descends from the one installed: forward only;
#   3. runs that commit's setup-mac-host.sh --check with the arguments the
#      last run by hand saved. Where it lists no change (no "· would" line;
#      a "!" line waits on something no run can do), the commit is recorded as
#      installed and the Mac is never drained;
#   4. otherwise drains the Mac: it names the commit in /var/run/afk-host-upkeep,
#      the agent then fails every role that needs the root parts closed, so
#      the hub places nothing new there, and once the agent runs nothing it
#      names the same commit in its upkeep-idle file. No running job is
#      touched: after an hour with jobs still running the drain is cleared,
#      and the card says what it waited for. A drain it didn't write, a run by
#      hand's, it leaves alone and does nothing under, until that drain is five
#      hours old (AFK-15312);
#   5. runs that commit's setup-mac-host.sh with those arguments, under env -i,
#      which has passed where a --check after it lists no change, and records
#      what it did in /var/run/afk-host-upkeep.json, root's in the
#      agent's group, mode 640, with anything shaped like a key or a token cut.
#
# Only a setup run that fails marks its commit failed, and every failed commit
# is kept and never tried again, even where the hub goes back to it: only
# another is. A fetch, a check or an answer from the hub that fails marks
# nothing, and the next run tries again.
set -euo pipefail
umask 077
# The suite's stand-ins for curl, ssh and the rest come first only where it names them.
export PATH="${AFK_UPKEEP_TEST_BIN:+$AFK_UPKEEP_TEST_BIN:}/usr/bin:/bin:/usr/sbin:/sbin:/usr/libexec"

STATE="${AFK_UPKEEP_STATE:-/var/db/afk-host-upkeep}"
CLONE="$STATE/afk.git"
KEY="$STATE/deploy_key"
KNOWN="$STATE/known_hosts"
ARGS="$STATE/args"
INSTALLED="$STATE/installed"
FAILED="$STATE/failed"
KEPT_RESULT="$STATE/result.json"
TREE="$STATE/tree"
DRAIN="${AFK_UPKEEP_DRAIN:-/var/run/afk-host-upkeep}"
RESULT="${AFK_UPKEEP_RESULT:-/var/run/afk-host-upkeep.json}"
AGENT_USER="afk-agent"
AGENT_HOME="${AFK_UPKEEP_AGENT_HOME:-/Users/$AGENT_USER}"
AGENT_PLIST="${AFK_UPKEEP_AGENT_PLIST:-/Library/LaunchDaemons/com.laurence79.afk.mac-agent.plist}"
TOKEN_FILE="$AGENT_HOME/.afk/mac-agent.token"
DOOR_PEM="$AGENT_HOME/.afk/mac-agent/door/identity.pem"
IDLE="${AFK_UPKEEP_IDLE:-$AGENT_HOME/.afk/mac-agent/upkeep-idle}"
# How long a drain waits for the agent to run nothing, and how often it looks.
DRAIN_WAIT_S="${AFK_UPKEEP_DRAIN_WAIT_S:-3600}"
DRAIN_LOOK_S="${AFK_UPKEEP_DRAIN_LOOK_S:-20}"
# The commit of the drain a run of this script wrote, beside its state: a drain with none is someone else's.
OURS="$STATE/draining"
# How old a drain it didn't write may grow: longer than a window by hand, and not for ever where one died.
HAND_DRAIN_MIN=300

say() { echo "$(date -u +%FT%TZ) $*"; }

# A file in the agent's home, read only where it is a regular file the agent owns, never a link, and read
# as the agent, so no link swapped in after the look can have root send what only root reads.
agent_file() { [[ -f "$1" && ! -L "$1" && "$(stat -f %Su "$1" 2>/dev/null)" == "$AGENT_USER" ]]; }
agent_read() { agent_file "$1" && sudo -n -u "$AGENT_USER" /bin/cat "$1" 2>/dev/null; }

# The result, kept where a boot leaves it and shown where the agent reads it.
show_result() {
  [[ -s "$KEPT_RESULT" ]] || return 0
  install -o root -g "$AGENT_USER" -m 640 "$KEPT_RESULT" "$RESULT"
}
# What a run did: its commit, whether it passed, whether it is tried again at that commit, and its last
# lines, with anything shaped like a key or a token cut: a PEM block, a bearer header, a run of 40 or more
# key characters that isn't a commit.
record() {
  local commit="$1" ok="$2" log="$3" retry="${4:-0}"
  tail -n 20 "$log" 2>/dev/null | python3 -I -c '
import json, re, sys, datetime
secret = re.compile(r"-----BEGIN [A-Z ]+-----.*|(?i:bearer)\s+\S+|(?![0-9a-f]{40}\b)[A-Za-z0-9+/_=-]{40,}")
lines = [secret.sub("[cut]", l.rstrip("\n"))[:200] for l in sys.stdin]
at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
print(json.dumps({"commit": sys.argv[1], "ok": sys.argv[2] == "1", "retry": sys.argv[3] == "1", "at": at, "lines": lines}))
' "$commit" "$ok" "$retry" >"$KEPT_RESULT.new"
  mv "$KEPT_RESULT.new" "$KEPT_RESULT"
  show_result
}

# Its own drain alone, one a killed run left included: a drain written by hand stays (AFK-15312).
clear_drain() {
  rm -f "$STATE/door.pem"
  if [[ -f "$OURS" ]]; then rm -f "$DRAIN" "$OURS"; fi
}
trap clear_drain EXIT

[[ "$(id -u)" -eq 0 || -n "${AFK_UPKEEP_TEST_BIN:-}" ]] || { echo "the host's upkeep runs as root" >&2; exit 2; }
# Not set up for upkeep, or no run by hand has installed a commit yet: nothing to follow.
if [[ ! -s "$INSTALLED" || ! -s "$KEY" || ! -s "$KNOWN" || ! -f "$ARGS" || ! -d "$CLONE" ]]; then
  exit 0
fi
show_result
clear_drain

if [[ -e "$DRAIN" ]]; then
  if [[ -z "$(find "$DRAIN" -maxdepth 0 -mmin "+$HAND_DRAIN_MIN")" ]]; then
    say "a drain this upkeep did not write stands, so it does nothing until that is gone or $((HAND_DRAIN_MIN / 60)) hours old"
    exit 0
  fi
  say "clearing a drain this upkeep did not write, over $((HAND_DRAIN_MIN / 60)) hours old"
  rm -f "$DRAIN"
fi

# The arguments the last run by hand saved, one a line. A join is never one: it would trade a code.
args=()
while IFS= read -r a; do
  case "$a" in --join | --door | --upkeep | --check) say "the saved arguments name $a, so the host's upkeep runs nothing: run setup-mac-host.sh --upkeep by hand again"; exit 1 ;; esac
  args+=("$a")
done <"$ARGS"

# 1. The hub's commit.
coordinator=$(PlistBuddy -c "Print :EnvironmentVariables:AFK_COORDINATOR_URL" "$AGENT_PLIST" 2>/dev/null || true)
[[ "$coordinator" == https://* || "$coordinator" == http://* ]] || { say "no coordinator in $AGENT_PLIST"; exit 0; }
token=$(agent_read "$TOKEN_FILE") && [[ -n "$token" ]] || { say "no Mac token the agent owns in $TOKEN_FILE"; exit 0; }
cert=()
door="$STATE/door.pem"
rm -f "$door"
if agent_read "$DOOR_PEM" >"$door" && [[ -s "$door" ]]; then cert=(--cert "$door" --key "$door"); fi
headers=$(printf 'Authorization: Bearer %s\n' "$token" \
  | curl -fsS --max-time 60 ${cert[@]+"${cert[@]}"} -H @- -o /dev/null -D - "${coordinator%/}/api/macs/agent-source" 2>/dev/null) \
  || { rm -f "$door"; say "the hub did not answer"; exit 0; }
rm -f "$door"
unset token
want=$(printf '%s\n' "$headers" | tr -d '\r' | sed -n 's/^[Xx]-[Aa][Ff][Kk]-[Cc][Oo][Mm][Mm][Ii][Tt]: *//p' | sed -n 1p)
[[ "$want" =~ ^[0-9a-f]{12}$ ]] || { say "the hub names no commit of 12 hex"; exit 0; }
installed=$(cat "$INSTALLED")
[[ "$installed" == "$want"* ]] && exit 0
# Every commit whose setup failed here, a full sha a line: none is run again.
ran_and_failed() { [[ -f "$FAILED" ]] && grep -q "$@" "$FAILED"; }
ran_and_failed "^$want" && exit 0

# 2. The commit, on main and forward of the one installed, from the git of record.
git_() {
  env -i PATH="$PATH" HOME=/var/empty GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KNOWN -o HostKeyAlgorithms=ssh-ed25519" \
    git -C "$CLONE" -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.ssh.allow=always "$@"
}
git_ fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main || { say "fetching main failed"; exit 0; }
full=$(git_ rev-parse --verify --quiet --end-of-options "$want^{commit}") || { say "$want is not one commit in the clone"; exit 0; }
git_ merge-base --is-ancestor "$full" refs/remotes/origin/main || { say "$full is not on main"; exit 0; }
ran_and_failed -xF "$full" && exit 0
git_ merge-base --is-ancestor "$installed" "$full" || { say "$full does not descend from the installed $installed: the host moves only forward"; exit 0; }

# The commit's tree, root's alone.
rm -rf "$TREE"
mkdir -m 700 "$TREE"
git_ archive --format=tar "$full" | tar -x -C "$TREE" || { say "unpacking $full failed"; exit 0; }
setup=("$TREE/scripts/setup-mac-host.sh")
run_setup() { env -i PATH="$PATH" HOME=/var/root AFK_UPKEEP_RUN=1 /bin/bash "${setup[@]}" "$@" ${args[@]+"${args[@]}"}; }
log="$STATE/last.log"

# Whether a check lists a change: a "· would" line. Its "!" lines wait on what no run does, and its exit says those too.
changes() { run_setup --check >"$1" 2>&1 || true; grep -q '^· would ' "$1"; }

# 3. Only where its check lists something to do.
if ! changes "$log"; then
  say "$full needs nothing on this Mac"
  echo "$full" >"$INSTALLED"
  record "$full" 1 "$log"
  exit 0
fi

# 4. The drain.
# Taken only where none stands, in one step: one written by hand since the look above stays. Marked as this
# run's after, so a run killed between the two leaves at worst a drain the five-hour bound clears.
if ! (set -C; echo "$full" >"$DRAIN") 2>/dev/null; then
  say "a drain this upkeep did not write came while it looked, so it moves nothing"
  exit 0
fi
echo "$full" >"$OURS"
say "draining for $full"
chmod 644 "$DRAIN"
vms_running() {
  local tart
  tart=$(PlistBuddy -c "Print :ProgramArguments" /Library/LaunchDaemons/com.laurence79.afk.vm-runner.plist 2>/dev/null | sed -n 's/^ *AFK_TART=//p' | sed -n 1p)
  [[ -x "$tart" ]] || { echo 0; return; }
  sudo -n -u afk-console -H env -i HOME=/Users/afk-console PATH="$(dirname "$tart"):$PATH" "$tart" list --format json 2>/dev/null \
    | python3 -I -c 'import json,sys; print(sum(1 for r in json.load(sys.stdin) if r.get("State")=="running"))' 2>/dev/null || echo 0
}
waited=0
idle() { local i; i=$(agent_read "$IDLE" || true); echo "${i:0:64}"; }
until [[ "$(idle)" == "$full" && "$(vms_running)" -eq 0 ]]; do
  if [[ "$waited" -ge "$DRAIN_WAIT_S" ]]; then
    clear_drain
    echo "the Mac's jobs still ran after $((DRAIN_WAIT_S / 60)) minutes of draining for $full, so the drain was cleared and is tried again at the next run" >"$log"
    say "$(cat "$log")"
    record "$full" 0 "$log" 1
    exit 0
  fi
  sleep "$DRAIN_LOOK_S"
  waited=$((waited + DRAIN_LOOK_S))
done

# 5. The run.
say "moving the root parts to $full"
run_setup >"$log" 2>&1 || true
if ! changes "$STATE/after.log"; then
  echo "$full" >"$INSTALLED"
  record "$full" 1 "$log"
  say "the root parts are at $full"
else
  echo "$full" >>"$FAILED"
  record "$full" 0 "$log"
  say "setup-mac-host.sh failed at $full: $FAILED keeps it, and it is never tried again"
fi
