#!/usr/bin/env bash
#
# afk's throwaway executor (AFK-3162): the one script every run of
# terraform-throwaway runs, as the sandbox runner, in a Job afk builds
# (src/lib/delivery/throwaway-job.ts) from this build's own copy of this file.
# A throwaway is one resource group in the sandbox subscription,
# AFK_GROUP (afk-tw-<ref>-<suffix>), which this script makes, tags with its
# todo and expiry, and deletes; a root's Terraform makes what goes in it.
#
#   MODE    plan     make the group where it isn't, plan the root, print the
#                    change set, and delete a group this plan made, so a
#                    plan holds no slot once it ends (AFK-10985)
#           apply    the same, then the spend stop, then apply that plan, then
#                    a kubeconfig for each cluster in the group, sealed to
#                    AFK_PUBKEY
#           destroy  delete the group, any AKS node group it left, and its
#                    state: never refused
#           list     print every resource group in the subscription, for the
#                    sweep
#           delete   delete each group AFK_DELETE names, as destroy does
#
# A plan or apply given AFK_EXPECTED, a file in the root, holds a plan that
# changes anything to that pinned list (expected-changes.sh beside this file,
# AFK-7276), and applies nothing where they differ.
#
# A full copy's apply (AFK_ADMIN=1) also mints the copy's admin credential in
# each cluster, sealed to AFK_PUBKEY as the Do's is, and its afk-no-metadata
# denies the metadata endpoint without allowing anything, so the fences the
# copy installs still hold (enableDefaultDeny off).
#
# It runs on azure-cli's azurelinux4.0 image, which has bash, curl, jq, sed and
# python3 but no tar, awk, unzip, gzip or openssl, so none of those is called
# here or by the Job's command (throwaway-job.ts unpacks the tree with
# python3, and python3 seals the kubeconfigs and makes the probe's key).
#
# Branch code is unreviewed, so afk has already refused, before this Job
# started, a root with a provisioner, an `external` or `http` data source, a
# module from anywhere but the packed tree, or a provider outside its lock
# file and afk's list (throwaway-checks.ts). Here, Terraform and every
# provider come only from the sandbox's mirror (AFK_MIRROR), each checked
# against afk's list (AFK_PROVIDERS, from deploy/terraform/throwaway/
# providers.json in this build) before it runs, and Terraform installs from
# nowhere else. The pod's egress is the sandbox's proxy alone, which passes
# Azure's management and sign-in endpoints and the state account
# (deploy/cluster-base/sandbox-egress.yaml). Nothing here prints a token.
set -euo pipefail

say() { echo "$*"; }
refuse() { echo "REFUSED: $*" >&2; exit 3; }

# This node's own builds from afk's list (AFK-13695), which names linux_arm64
# and linux_amd64 of each: a source with none for the node's arch is refused,
# never run under emulation. Prints them as one JSON array.
own_providers() {
  local arch missing
  case "$1" in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) arch=$1 ;; esac
  missing=$(jq -r --arg a "$arch" '([.[].source] | unique) - ([.[] | select(.arch == $a) | .source] | unique) | join(", ")' <<<"$2")
  [ -z "$missing" ] || refuse "afk's list has no linux_$arch build, this node's arch, of $missing"
  jq -c --arg a "$arch" '[.[] | select(.arch == $a)]' <<<"$2"
}

say "afk-throwaway: mode=$MODE group=${AFK_GROUP:-} root=${AFK_ROOT:-} commit=${AFK_COMMIT:-} sub=$AFK_SUBSCRIPTION"
case "$MODE" in plan|apply|destroy|list|delete) ;; *) echo "unknown MODE $MODE" >&2; exit 2 ;; esac

CURL="${AFK_CURL:-curl}"
T=$(mktemp -d)
ARM=https://management.azure.com

# --- The runner's tokens. This container holds none of the runner's
# credential: the pod's `auth` sidecar alone has its projected token, and
# answers here as Azure's managed identity endpoint (AFK_TOKEN_URL, on
# loopback), with an access token per resource. So nothing branch code can
# read in this container, by file() or otherwise, is a credential.
token() { # an access token for $1's resource, into the file $2
  "$CURL" -sS --fail-with-body --noproxy '*' -o "$T/tok.json" -H "Metadata: true" -G "$AFK_TOKEN_URL" \
    --data-urlencode "api-version=2018-02-01" --data-urlencode "resource=$1" >/dev/null \
    || { echo "the runner's token for $1 was refused: $(jq -r '.error_description // .error // .' "$T/tok.json" 2>/dev/null | head -c 400)" >&2; exit 1; } # pipefail-ok: inside echo's argument, whose status nothing reads
  jq -r .access_token "$T/tok.json" > "$2"
  jq -r .expires_in "$T/tok.json" > "$2.life"
  rm -f "$T/tok.json"
}
# A token never goes on a command line, where any process could read it:
# curl takes it from a mode-600 header file, written by bash's own printf.
bearer() { # TOKEN_FILE HEADER_FILE
  local t
  t=$(<"$1")
  (umask 077; printf 'Authorization: Bearer %s\n' "$t" > "$2")
}
token "$ARM" "$T/arm"
"$CURL" -sS --fail --noproxy '*' -o "$T/info.json" "${AFK_TOKEN_URL%/metadata/*}/afk/life" || { echo "the sidecar can't say how long the runner's token lives" >&2; exit 1; }
life=$(jq -r .seconds "$T/info.json")
say "AFK-TOKEN: the runner's projected token lives ${life}s; its management token $(cat "$T/arm.life")s"

arm() { # METHOD PATH [BODY]: a call to ARM as the runner; the response body to stdout, its status to $T/status
  local method="$1" url="$2"
  case "$url" in http*) ;; *) url="$ARM$url" ;; esac
  bearer "$T/arm" "$T/arm.h"
  # The body too, which can carry a token (runCommand's clusterToken).
  [ -z "${3:-}" ] || (umask 077; printf '%s' "$3" > "$T/req")
  "$CURL" -sS -o "$T/body" -w '%{http_code}' -X "$method" -H "@$T/arm.h" \
    -H "Content-Type: application/json" ${3:+--data-binary "@$T/req"} -D "$T/headers" "$url" > "$T/status" || echo 000 > "$T/status"
  rm -f "$T/arm.h" "$T/req"
  cat "$T/body"
}
status() { cat "$T/status"; }
location() { tr -d '\r' <"$T/headers" | grep -i '^location:' | tail -1 | sed 's/^[^:]*:[[:space:]]*//'; }

SUB="/subscriptions/$AFK_SUBSCRIPTION"
RG_API="api-version=2021-04-01"

# --- Deleting a group, and what AKS left: the one route destroy and the sweep share.
delete_group() {
  local g="$1" code loc
  arm DELETE "$SUB/resourcegroups/$g?$RG_API" >/dev/null
  code=$(status)
  case "$code" in
    200|202) ;;
    404) say "$g: already gone" ;;
    *) echo "deleting $g answered $code: $(head -c 400 "$T/body")" >&2; return 1 ;;
  esac
  if [ "$code" = 202 ]; then
    loc=$(location)
    for _ in $(seq 1 180); do
      sleep 10
      arm GET "$loc" >/dev/null
      [ "$(status)" = 202 ] || break
    done
    [ "$(status)" = 200 ] || { echo "$g: its delete answered $(status): $(head -c 400 "$T/body")" >&2; return 1; }
  fi
  say "AFK-DELETED: $g"
  # The node group AKS made for a cluster here goes with the cluster; one
  # left behind (MC_<group>_<cluster>_<location>) goes now.
  for mc in $(arm GET "$SUB/resourcegroups?$RG_API" | jq -r --arg p "MC_${g}_" '.value[].name | select(startswith($p))'); do
    delete_group "$mc"
  done
  # Its state, where a root kept one (the blob versioning keeps for 7 days).
  if [[ "$g" == afk-tw-* ]]; then
    token https://storage.azure.com "$T/st"
    bearer "$T/st" "$T/st.h"
    "$CURL" -sS -o /dev/null -w '%{http_code}' -X DELETE -H "@$T/st.h" -H "x-ms-version: 2023-11-03" \
      -H "x-ms-delete-snapshots: include" "https://$AFK_STATE_ACCOUNT.blob.core.windows.net/$AFK_STATE_CONTAINER/$g.tfstate" > "$T/blob" || true
    rm -f "$T/st.h"
    say "AFK-STATE: $g.tfstate $(case "$(cat "$T/blob")" in 202) echo deleted ;; 404) echo none ;; *) echo "not deleted ($(cat "$T/blob"))" ;; esac)"
  fi
}

case "$MODE" in
  list)
    arm GET "$SUB/resourcegroups?$RG_API" > "$T/groups"
    [ "$(status)" = 200 ] || { echo "listing the sandbox's groups answered $(status): $(head -c 400 "$T/groups")" >&2; exit 1; }
    printf 'AFK-GROUPS: '
    jq -c '[.value[] | {name, managedBy, tags: (.tags // {}), state: .properties.provisioningState}]' "$T/groups"
    exit 0 ;;
  destroy)
    delete_group "$AFK_GROUP"
    exit 0 ;;
  delete)
    failed=0
    for g in $AFK_DELETE; do delete_group "$g" || failed=1; done
    exit "$failed" ;;
esac

# --- plan and apply.

# The sandbox's egress appliance, by the next hop its slot's route table
# names for 0.0.0.0/0, read from Azure: an IP, or nothing.
appliance_of() { # NODE_SUBNET_ID
  local rt ip
  rt=$(arm GET "$1?api-version=2024-05-01" | jq -r '.properties.routeTable.id // empty')
  [ "$(status)" = 200 ] && [ -n "$rt" ] || return 0
  ip=$(arm GET "$rt?api-version=2024-05-01" | jq -r '[.properties.routes[]? | select(.properties.addressPrefix == "0.0.0.0/0") | .properties.nextHopIpAddress // empty] | first // empty')
  [ "$(status)" = 200 ] || return 0
  case "$ip" in *[!0-9.]*|"") ;; *) echo "$ip" ;; esac
}
# What the appliance said of its allow-list (AFK-9162), from runCommand's
# EGRESS= line, as one AFK-EGRESS-LIST line: its state, with this pod's
# clock beside it, or why there is none. afk judges its age.
egress_line() { # APPLIANCE LOGS_FILE
  local b64 state
  b64=$(sed -n '/^EGRESS=/{s///p;q}' "$2" | tr -d '[:space:]')
  # Decoded to a file, so no reader stops before its input ends under pipefail.
  printf '%s' "$b64" | base64 -d > "$2.state" 2>/dev/null || true
  state=$(head -c 2048 "$2.state" | jq -c 'select(type == "object")' 2>/dev/null || true)
  rm -f "$2.state"
  if [ -n "$state" ]; then
    jq -nc --arg appliance "$1" --argjson seen_at "$(date +%s)" --argjson state "$state" '$ARGS.named'
  else
    jq -nc --arg appliance "$1" --argjson seen_at "$(date +%s)" --arg unread "$([ -n "$b64" ] && echo "its answer isn't the list's state" || echo "no answer from the appliance")" '$ARGS.named'
  fi
}
# The shell line that asks the appliance for that state, served to Host
# afk-egress-list alone on port 80, which a slot reaches: an EGRESS= line,
# empty where nothing answers.
egress_read() { # APPLIANCE
  echo "echo \"EGRESS=\$( (curl -fsS -m 5 -H 'Host: afk-egress-list' http://$1/ || wget -qO- -T 5 --header='Host: afk-egress-list' http://$1/) 2>/dev/null | head -c 2048 | base64 | tr -d '\\n')\"" # pipefail-ok: the node's script, which sets no pipefail, inside echo's argument
}
# Why an AFK-EGRESS-LIST line bars a new cluster (AFK-9263), or nothing: no
# state, a failed last read, no list ever read, or one older than afk's
# stale line (EGRESS_LIST_STALE_MS in src/lib/egress-list-reading.ts).
EGRESS_STALE_S=600
egress_bar() { # LINE
  jq -r --argjson stale "$EGRESS_STALE_S" '
    "the sandbox egress appliance (\(.appliance))" as $a
    | if .state == null then "\($a) gave no reading of its allow-list: \(.unread // "no state")"
      elif .state.failure != null then "\($a) failed its last read of the allow-list, \(.seen_at - .state.tried_at)s before this reading: \(.state.failure.reason)\([.state.failure.status, .state.failure.code] | map(select(. != null) | tostring) | if length > 0 then " (\(join(" ")))" else "" end)"
      elif .state.read_at == null then "\($a) has never put a list it read in place, so it serves the empty list"
      elif .seen_at - .state.read_at > $stale then "\($a) last put its allow-list in place \(((.seen_at - .state.read_at) / 60) | floor) min before this reading, past the \($stale / 60) min a list stays fresh"
      else empty end' <<<"$1"
}
# Does the plan make an AKS cluster? Its address list, or nothing.
plan_clusters() { # PLAN_JSON
  jq -r '[.resource_changes[]? | select(.change.actions | index("create"))
    | select(.type == "azurerm_kubernetes_cluster"
        or (.type == "azapi_resource" and (((.change.after // {}).type // "") | test("^Microsoft\\.ContainerService/managedClusters@"; "i"))))
    | .address] | join(", ")' "$1"
}
# The read before a slot's first cluster (AFK-9263): no cluster exists yet to
# run it from, so a machine in the slot runs it, under the Ops policy's
# Places for proofs (AFK-9286): one VM made here by ARM, never by the
# branch's Terraform, in the throwaway's own group and slot subnet, so the
# sweep takes one left behind. It has no identity, no public IP and no
# extension of afk's; its admin key is made for this run alone and its
# private half deleted unread. ARM's managed run command (the one
# throwaway/slotprobe proved, with its size and image) runs afk's own
# EGRESS= line there, and the VM, NIC and disk are deleted once it ends,
# whatever it read, by a trap where the read stops short. Prints the line
# egress_line makes, and leaves the deletes' outcome in $T/probe.gone;
# returns 1, saying why, where the VM couldn't be made or asked.
PROBE=afk-egress-read
PROBE_AT="$SUB/resourceGroups/${AFK_GROUP:-}/providers"
PROBE_VM="$PROBE_AT/Microsoft.Compute/virtualMachines/$PROBE"
PROBE_NIC="$PROBE_AT/Microsoft.Network/networkInterfaces/$PROBE"
PROBE_DISK="$PROBE_AT/Microsoft.Compute/disks/$PROBE-os"
# A delete, waited on: deleted, none where nothing was there, or the status.
gone() { # URL
  arm DELETE "$1" >/dev/null
  case "$(status)" in
    200) echo deleted ;;
    204|404) echo none ;;
    202)
      local loc
      loc=$(location)
      for _ in $(seq 1 60); do
        sleep "${AFK_PROBE_SLEEP:-5}"
        arm GET "$loc" >/dev/null
        [ "$(status)" = 202 ] || break
      done
      case "$(status)" in 200|204) echo deleted ;; *) echo "not deleted ($(status))" ;; esac ;;
    *) echo "not deleted ($(status))" ;;
  esac
}
probe_gone() {
  local vm nic disk
  vm=$(gone "$PROBE_VM?api-version=2024-07-01&forceDeletion=true")
  nic=$(gone "$PROBE_NIC?api-version=2024-05-01")
  disk=$(gone "$PROBE_DISK?api-version=2024-03-02")
  jq -nc --arg vm "$vm" --arg nic "$nic" --arg disk "$disk" '$ARGS.named' > "$T/probe.gone"
}
# An OpenSSH ed25519 public key whose private half nobody holds: random bytes
# until they decode to a point on the curve (RFC 8032 5.1.3), so no private
# key is ever made. The image has no openssl (AFK-9469).
throwaway_key() {
  python3 -I -c 'import base64, secrets, struct
p = 2 ** 255 - 19
d = -121665 * pow(121666, p - 2, p) % p
while True:
    raw = secrets.token_bytes(32)
    y = int.from_bytes(raw, "little") & ((1 << 255) - 1)
    u, v = (y * y - 1) % p, (d * y * y + 1) % p
    if y >= p or u == 0:
        continue
    x = u * pow(v, 3, p) * pow(u * pow(v, 7, p), (p - 5) // 8, p) % p
    if (v * x * x - u) % p == 0 or (v * x * x + u) % p == 0:
        break
part = lambda b: struct.pack(">I", len(b)) + b
print("ssh-ed25519 " + base64.b64encode(part(b"ssh-ed25519") + part(raw)).decode() + " afk-egress-read: nobody holds the private half")'
}
probe_egress() { # APPLIANCE NODE_SUBNET_ID
  local tags key state out ok=1
  trap probe_gone EXIT
  tags=$(jq -nc --arg r "$AFK_REF" '{afk: "throwaway", "afk-todo": $r}')
  key=$(throwaway_key)
  [ -n "$key" ] || { echo "no key could be made for the egress read's VM" >&2; ok=0; }
  if [ "$ok" = 1 ]; then
    arm PUT "$PROBE_NIC?api-version=2024-05-01" "$(jq -nc --arg l "$AFK_LOCATION" --arg s "$2" --argjson t "$tags" \
      '{location: $l, tags: $t, properties: {ipConfigurations: [{name: "primary", properties: {subnet: {id: $s}, privateIPAllocationMethod: "Dynamic"}}]}}')" >/dev/null
    case "$(status)" in 200|201) ;; *) echo "making the egress read's NIC answered $(status): $(head -c 300 "$T/body")" >&2; ok=0 ;; esac
  fi
  if [ "$ok" = 1 ]; then
    arm PUT "$PROBE_VM?api-version=2024-07-01" "$(jq -nc --arg l "$AFK_LOCATION" --arg n "$PROBE_NIC" --arg k "$key" --arg d "$PROBE-os" --argjson t "$tags" '{location: $l, tags: $t, properties: {
      hardwareProfile: {vmSize: "Standard_D2s_v6"},
      storageProfile: {imageReference: {publisher: "Canonical", offer: "ubuntu-24_04-lts", sku: "server", version: "latest"},
        osDisk: {name: $d, createOption: "FromImage", deleteOption: "Delete", caching: "ReadWrite", managedDisk: {storageAccountType: "Standard_LRS"}}},
      osProfile: {computerName: "afk-egress-read", adminUsername: "afk",
        linuxConfiguration: {disablePasswordAuthentication: true, ssh: {publicKeys: [{path: "/home/afk/.ssh/authorized_keys", keyData: $k}]}}},
      networkProfile: {networkInterfaces: [{id: $n, properties: {deleteOption: "Delete"}}]}}}')" >/dev/null
    case "$(status)" in 200|201) ;; *) echo "making the egress read's VM answered $(status): $(head -c 300 "$T/body")" >&2; ok=0 ;; esac
  fi
  if [ "$ok" = 1 ]; then
    state=""
    for _ in $(seq 1 60); do
      state=$(arm GET "$PROBE_VM?api-version=2024-07-01" | jq -r '.properties.provisioningState // ""')
      case "$state" in Succeeded|Failed|Canceled) break ;; esac
      sleep "${AFK_PROBE_SLEEP:-10}"
    done
    [ "$state" = Succeeded ] || { echo "the egress read's VM reads ${state:-nothing} after 10 min: $(head -c 300 "$T/body")" >&2; ok=0; }
  fi
  if [ "$ok" = 1 ]; then
    arm PUT "$PROBE_VM/runCommands/read?api-version=2024-07-01" "$(jq -nc --arg l "$AFK_LOCATION" --arg c "$(egress_read "$1")" --argjson t "$tags" \
      '{location: $l, tags: $t, properties: {source: {script: ("#!/bin/sh\n" + $c + "\nexit 0\n")}, asyncExecution: false, timeoutInSeconds: 120}}')" >/dev/null
    case "$(status)" in 200|201) ;; *) echo "the egress read's run command answered $(status): $(head -c 300 "$T/body")" >&2; ok=0 ;; esac
  fi
  if [ "$ok" = 1 ]; then
    state=""
    for _ in $(seq 1 60); do
      state=$(arm GET "$PROBE_VM/runCommands/read?api-version=2024-07-01&\$expand=instanceView" | jq -r '.properties.provisioningState // ""')
      case "$state" in Succeeded|Failed|Canceled) break ;; esac
      sleep "${AFK_PROBE_SLEEP:-5}"
    done
    out=$(jq -r '.properties.instanceView.output // ""' "$T/body")
    [ "$state" = Succeeded ] || [ -n "$out" ] || { jq -r '.properties.instanceView.error // ""' "$T/body" > "$T/probe.err"; echo "the egress read's run command reads ${state:-nothing}: $(head -c 300 "$T/probe.err")" >&2; rm -f "$T/probe.err"; ok=0; }
  fi
  if [ "$ok" = 1 ]; then
    printf '%s\n' "$out" | tr -d '\r' > "$T/probe.logs"
    egress_line "$1" "$T/probe.logs"
    rm -f "$T/probe.logs"
  fi
  # Gone before the apply, whatever happened: its vCPUs are the cluster's quota.
  trap - EXIT
  probe_gone
  [ "$ok" = 1 ]
}

# The spend stop (AFK_CEILING, the declared tool's `ceiling`, which is the
# Ops policy's line: £200 for Dev Squad's sandbox, as its runs print it):
# before any apply, the subscription's actual cost this month, as Cost
# Management reads it. Refused at or past the line, and where it can't be
# read. Cost Management throttles its queries hard, so a 429 is asked again,
# up to four times, after the wait it names (at most a minute each): still a
# refusal after that.
if [ "$MODE" = apply ]; then
  for try in 1 2 3 4 5; do
    arm POST "$SUB/providers/Microsoft.CostManagement/query?api-version=2023-11-01" \
      '{"type":"ActualCost","timeframe":"MonthToDate","dataset":{"granularity":"None","aggregation":{"total":{"name":"Cost","function":"Sum"}}}}' > "$T/spend"
    [ "$(status)" = 429 ] && [ "$try" -lt 5 ] || break
    wait_s=$(tr -d '\r' <"$T/headers" | grep -iE '^(x-ms-ratelimit-microsoft\.costmanagement-[a-z]+-retry-after|retry-after):' | sed 's/^[^:]*:[[:space:]]*//' | grep -E '^[0-9]+$' | sort -n | tail -1 || true)
    wait_s=${wait_s:-15}
    [ "$wait_s" -le 60 ] || wait_s=60
    say "AFK-SPEND: Cost Management is throttling; asking again in ${wait_s}s"
    sleep "${AFK_SPEND_SLEEP:-$wait_s}"
  done
  [ "$(status)" = 200 ] || refuse "the sandbox's spend this month can't be read ($(status): $(head -c 300 "$T/spend")), so nothing is applied"
  spent=$(jq -r '(.properties.rows[0][0] // 0)' "$T/spend")
  currency=$(jq -r '(.properties.rows[0][1] // env.AFK_CURRENCY)' "$T/spend")
  say "AFK-SPEND: $spent $currency this month, against $AFK_CEILING $AFK_CURRENCY"
  [ "$currency" = "$AFK_CURRENCY" ] || refuse "the sandbox's spend reads in $currency, not $AFK_CURRENCY, so it can't be held to the line"
  # Compared by jq, and refused where either number doesn't read as one: the stop fails closed.
  over=$(jq -n --argjson s "$spent" --argjson c "$AFK_CEILING" '$s >= $c' 2>/dev/null) \
    || refuse "the sandbox's spend this month reads as \"$spent\", which isn't a number to hold to the line"
  [ "$over" = false ] \
    || refuse "the sandbox has spent $spent $currency this month, at or past its $AFK_CEILING line: nothing new is applied until the month turns"
fi

# A slot of the sandbox's network (AFK-4510), where the tool names slots
# (AFK_SLOTS, {name: {nodes, api}}): the sandbox's only way out is its egress
# appliance, and a throwaway's nodes sit in a slot of its own, which its
# group's afk-slot tag holds for its life. The first slot no group's tag
# holds; none free is a refusal.
free_slot() {
  arm GET "$SUB/resourcegroups?$RG_API" > "$T/groups"
  [ "$(status)" = 200 ] || { echo "listing the sandbox's groups answered $(status): $(head -c 400 "$T/groups")" >&2; exit 1; }
  jq -r --argjson slots "$AFK_SLOTS" \
    '([.value[] | .tags["afk-slot"] // empty]) as $used | [$slots | keys[] | select(. as $s | $used | index($s) | not)] | first // ""' "$T/groups"
}
SLOT=""

# The group: made here, with its todo, expiry and slot, where it isn't yet;
# an existing one must be this todo's, and keeps the expiry and slot its first
# apply gave.
arm GET "$SUB/resourcegroups/$AFK_GROUP?$RG_API" > "$T/group"
case "$(status)" in
  200)
    owner=$(jq -r '.tags["afk-todo"] // ""' "$T/group")
    [ "$owner" = "$AFK_REF" ] || refuse "$AFK_GROUP is tagged for ${owner:-no todo}, not $AFK_REF"
    if [ -n "${AFK_SLOTS:-}" ]; then
      SLOT=$(jq -r '.tags["afk-slot"] // ""' "$T/group")
      [ -n "$SLOT" ] || refuse "$AFK_GROUP holds no slot of the sandbox's network: destroy it and apply again"
    fi
    say "AFK-GROUP: $AFK_GROUP, expires $(jq -r '.tags["afk-expires"]' "$T/group")${SLOT:+, slot $SLOT}" ;;
  404)
    if [ -n "${AFK_SLOTS:-}" ]; then
      SLOT=$(free_slot)
      [ -n "$SLOT" ] || refuse "every slot of the sandbox's network ($(jq -r 'keys | join(", ")' <<<"$AFK_SLOTS")) holds a live throwaway: destroy one of yours, or call again once the sweep has taken one"
    fi
    arm PUT "$SUB/resourcegroups/$AFK_GROUP?$RG_API" \
      "$(jq -nc --arg l "$AFK_LOCATION" --arg r "$AFK_REF" --arg e "$AFK_EXPIRES" --arg s "$SLOT" '{location: $l, tags: ({afk: "throwaway", "afk-todo": $r, "afk-expires": $e} + (if $s == "" then {} else {"afk-slot": $s} end))}')" >/dev/null
    case "$(status)" in 200|201) ;; *) echo "making $AFK_GROUP answered $(status): $(head -c 400 "$T/body")" >&2; exit 1 ;; esac
    # A slot is claimed by a tag, not a lock: two runs that listed the groups
    # at once can tag the same one. So the claim is checked once made, and a
    # group that shares its slot with another is deleted while it is still
    # empty. Of two racers at least one sees the other; both may back off.
    if [ -n "$SLOT" ]; then
      arm GET "$SUB/resourcegroups?$RG_API" > "$T/groups"
      [ "$(status)" = 200 ] || { echo "listing the sandbox's groups answered $(status): $(head -c 400 "$T/groups")" >&2; exit 1; }
      rival=$(jq -r --arg s "$SLOT" --arg g "$AFK_GROUP" '[.value[] | select(.name != $g and (.tags["afk-slot"] // "") == $s) | .name] | join(", ")' "$T/groups")
      if [ -n "$rival" ]; then
        delete_group "$AFK_GROUP" >&2 || true
        refuse "slot $SLOT was taken by $rival at the same moment, so $AFK_GROUP is deleted and nothing is planned: call again"
      fi
    fi
    say "AFK-GROUP: $AFK_GROUP made, expires $AFK_EXPIRES${SLOT:+, slot $SLOT}"
    # A plan makes nothing in the group, so a group this plan made goes
    # again however the run ends, and its slot with it (AFK-10985): only an
    # apply's group lives out its life. Terraform has run by then, so the
    # runner's token is fetched afresh.
    if [ "$MODE" = plan ]; then
      plan_gone() {
        local code=$?
        trap - EXIT
        token "$ARM" "$T/arm"
        delete_group "$AFK_GROUP" || echo "$AFK_GROUP was not deleted after the plan: the sweep takes it" >&2
        rm -f "$T"/arm "$T"/arm.life
        exit "$code"
      }
      trap plan_gone EXIT
    fi ;;
  *) echo "reading $AFK_GROUP answered $(status): $(head -c 400 "$T/group")" >&2; exit 1 ;;
esac
# The root reads its slot's subnets in var.throwaway.
if [ -n "$SLOT" ]; then
  AFK_VARS=$(jq -c --arg s "$SLOT" --argjson slots "$AFK_SLOTS" '. + {slot: $s, node_subnet_id: $slots[$s].nodes, api_subnet_id: $slots[$s].api}' <<<"$AFK_VARS")
fi

# Terraform and the providers, from the mirror only, each checked against
# afk's list before it runs. The CLI config names that directory and nothing
# else, so init installs from nowhere else. Where the list holds more than
# one Terraform, newest first (mirrorFor), the run takes the first the mirror
# serves, so a list that moves Terraform runs on a mirror filled from the list
# before it (AFK-13922); one that serves a zip under another hash is refused.
MIRROR="$T/mirror"
mkdir -p "$MIRROR" "$T/bin"
PROVIDERS=$(own_providers "$(uname -m)" "$AFK_PROVIDERS")
jq -c '.[]' <<<"$PROVIDERS" | while read -r p; do
  f=$(jq -r .filename <<<"$p")
  src=$(jq -r .source <<<"$p")
  [ "$src" = terraform ] && [ -x "$T/bin/terraform" ] && continue
  if ! "$CURL" -sS --fail --noproxy '*' -o "$T/zip" "$AFK_MIRROR/$f"; then
    if [ "$src" = terraform ] && [ "$(jq '[.[] | select(.source == "terraform")] | length' <<<"$PROVIDERS")" -gt 1 ]; then
      echo "the mirror has no $f; trying afk's next Terraform" >&2
      continue
    fi
    echo "the mirror has no $f" >&2; exit 4
  fi
  got=$(sha256sum "$T/zip" | cut -d' ' -f1)
  [ "$got" = "$(jq -r .sha256 <<<"$p")" ] || { echo "REFUSED: $f from the mirror hashes $got, not afk's $(jq -r .sha256 <<<"$p")" >&2; exit 3; }
  if [ "$src" = terraform ]; then
    python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extract("terraform", sys.argv[2])' "$T/zip" "$T/bin"
    chmod 755 "$T/bin/terraform"
  else
    mkdir -p "$MIRROR/$src"
    mv "$T/zip" "$MIRROR/$src/$f"
  fi
done
[ ! -s "$T/bin/terraform" ] && [ "$(jq '[.[] | select(.source == "terraform")] | length' <<<"$PROVIDERS")" -gt 0 ] && { echo "the mirror has none of afk's Terraform builds" >&2; exit 4; }
cat > "$T/terraformrc" <<EOF
provider_installation {
  filesystem_mirror {
    path    = "$MIRROR"
    include = ["*/*/*"]
  }
}
EOF
export TF_CLI_CONFIG_FILE="$T/terraformrc" PATH="$T/bin:$PATH"
export TF_IN_AUTOMATION=1 TF_INPUT=0 CHECKPOINT_DISABLE=1
# azurerm, azuread, azapi and the azurerm backend sign in as a managed
# identity, at the sidecar's endpoint: no token, file or secret of the
# runner's in this process's environment.
export ARM_USE_MSI=true ARM_MSI_ENDPOINT="$AFK_TOKEN_URL" ARM_SUBSCRIPTION_ID="$AFK_SUBSCRIPTION"
ARM_TENANT_ID=$(jq -r .tenant "$T/info.json") ARM_CLIENT_ID=$(jq -r .client "$T/info.json")
export ARM_TENANT_ID ARM_CLIENT_ID
unset ARM_USE_OIDC ARM_OIDC_TOKEN_FILE_PATH ARM_OIDC_TOKEN AZURE_FEDERATED_TOKEN_FILE
export TF_VAR_throwaway="$AFK_VARS"
say "terraform $(terraform version -json | jq -r .terraform_version), from the mirror"

# No access token of the runner's stays on disk while Terraform runs branch
# code as this container's uid: fetched again after the apply where needed.
rm -f "$T"/arm "$T"/arm.life "$T"/st "$T"/st.life

cd "${AFK_WORK:-/work}/$AFK_ROOT"
terraform init -no-color -lockfile=readonly -input=false \
  -backend-config="storage_account_name=$AFK_STATE_ACCOUNT" \
  -backend-config="container_name=$AFK_STATE_CONTAINER" \
  -backend-config="key=$AFK_GROUP.tfstate" \
  -backend-config="use_azuread_auth=true" \
  -backend-config="use_msi=true" \
  -backend-config="msi_endpoint=$AFK_TOKEN_URL"

set +e
terraform plan -no-color -detailed-exitcode -out="$T/plan"
code=$?
set -e
[ "$code" = 1 ] && exit 1
terraform show -json "$T/plan" > "$T/plan.json"

# Refused in the plan: anything of Microsoft.Consumption's (the sandbox's
# budget is the bootstrap's alone), an import of one included, and a resource
# group, which is this script's to make and delete. A clean import plans as a
# no-op with `importing` (AFK-9308), so it is kept here and on the change
# line, with its id (AFK-9339).
consumption=$(jq -r '[.resource_changes[]? | select((.change.actions != ["no-op"] or .change.importing) and .change.actions != ["read"])
  | select((.type | test("consumption"; "i")) or (((.change.after // {}).type // (.change.before // {}).type // "") | tostring | test("^Microsoft\\.Consumption/"; "i")))
  | .address] | join(", ")' "$T/plan.json")
[ -z "$consumption" ] || refuse "this plan changes Microsoft.Consumption's $consumption: the sandbox's budget is never a throwaway's"
groups=$(jq -r '[.resource_changes[]? | select(.type == "azurerm_resource_group" and (.change.actions | index("create"))) | .address] | join(", ")' "$T/plan.json")
[ -z "$groups" ] || refuse "this plan makes resource group $groups: a throwaway's one group, $AFK_GROUP, is terraform-throwaway's to make"

printf 'AFK-CHANGES: '
jq -c '[.resource_changes[]? | select((.change.actions != ["no-op"] or .change.importing) and .change.actions != ["read"])
  | {address, type, actions: .change.actions} + (if .change.importing then {importing: {id: (.change.importing.id // "")}} else {} end)]' "$T/plan.json"

# The root's pinned list of changes, where the call names one (AFK_EXPECTED,
# a file in the root, AFK-7276): a plan that changes anything is applied only
# where its changes match it, by the check deliveries run too. A mismatch
# exits 7, REFUSED, having applied nothing.
if [ -n "${AFK_EXPECTED:-}" ] && [ "$code" = 2 ]; then
  bash "$(dirname "$0")/expected-changes.sh" "$T/plan.json" "$AFK_EXPECTED"
fi

if [ "$MODE" = plan ]; then
  say "Plan only: nothing applied."
  exit 0
fi

# A plan that makes a cluster in a slot is applied only on a fresh list
# (AFK-9263): read before the cluster exists, so an appliance that proxies
# nothing, or a list it stopped reading, costs no cluster. Its line has a
# prefix of its own, AFK-EGRESS-PRE, so the reply's words read the
# after-apply AFK-EGRESS-LIST alone, while the alert reads both (AFK-9426);
# AFK-PROBE is what the deletes found.
clusters=""
[ -z "$SLOT" ] || clusters=$(plan_clusters "$T/plan.json")
if [ -n "$clusters" ]; then
  token "$ARM" "$T/arm"
  nodes=$(jq -r --arg s "$SLOT" '.[$s].nodes // empty' <<<"$AFK_SLOTS")
  appliance=$(appliance_of "$nodes")
  [ -n "$appliance" ] || refuse "slot $SLOT's route table names no egress appliance, so its allow-list can't be read before $clusters is made: nothing is applied"
  say "AFK-EGRESS-READ: $clusters, in slot $SLOT, waits on a read of the appliance at $appliance from a VM there"
  read_ok=1
  line=$(probe_egress "$appliance" "$nodes") || read_ok=0
  say "AFK-PROBE: $(cat "$T/probe.gone" 2>/dev/null || echo '{"unread":"the deletes left no outcome"}')"
  [ "$read_ok" = 1 ] \
    || refuse "the sandbox egress appliance ($appliance) couldn't be read from slot $SLOT before $clusters was made, so nothing is applied: call again, or destroy $AFK_GROUP"
  say "AFK-EGRESS-PRE: $line"
  why=$(egress_bar "$line")
  [ -z "$why" ] || refuse "$why, so $clusters is not made and nothing is applied: call again once a reading is fresh (the appliance reads its list each minute), or destroy $AFK_GROUP"
  rm -f "$T"/arm "$T"/arm.life
fi

if [ "$code" = 0 ]; then
  say "No changes to apply."
else
  terraform apply -no-color -input=false "$T/plan"
fi

# A plan, and an apply handed no key, stop here.
[ -n "${AFK_PUBKEY:-}" ] || exit 0
# runCommand on a cluster as the runner. A throwaway cluster signs in through
# Entra, so ARM takes the command only with the runner's token for AKS's own
# Entra server app beside it, in the body arm() sends from a file.
AKS_SERVER=6dae42f8-4368-4678-94ff-3960e28e3630
aks_run() { # CLUSTER_ID SCRIPT
  token "$AKS_SERVER" "$T/aks"
  arm POST "$1/runCommand?api-version=2024-05-01" "$(jq -nc --arg c "$2" --rawfile t "$T/aks" '{command: $c, clusterToken: ($t | rtrimstr("\n"))}')" >/dev/null
  rm -f "$T/aks" "$T/aks.life"
}
# aks_run, then its result read until it ends, into $T/body: the command's
# exit code and logs. A line holding a token is never echoed on failure.
run_on() { # CLUSTER_ID NAME SCRIPT
  aks_run "$1" "$3"
  case "$(status)" in 200|202) ;; *) echo "runCommand on $2 answered $(status): $(head -c 400 "$T/body")" >&2; exit 1 ;; esac
  local loc
  loc=$(location)
  for _ in $(seq 1 60); do
    [ "$(status)" = 200 ] && [ "$(jq -r '.properties.provisioningState // ""' "$T/body")" != Running ] && break
    sleep 5
    arm GET "$loc" >/dev/null
  done
  [ "$(jq -r .properties.exitCode "$T/body")" = 0 ] || { echo "runCommand on $2 failed: $(jq -r .properties.logs "$T/body" | grep -v -e TOKEN= -e ADMIN= | tail -5)" >&2; exit 1; }
}
group_clusters() {
  arm GET "$SUB/resourceGroups/$AFK_GROUP/providers/Microsoft.ContainerService/managedClusters?api-version=2024-05-01" | jq -r '.value[]?.id'
}
# afk-no-metadata: no pod outside kube-system reaches Azure's instance
# metadata endpoint, and so no token of the cluster's own identities,
# cluster-wide. A throwaway cloud's allows everything else beside the deny.
# A full copy's (AFK_ADMIN) allows nothing: with default deny off, it only
# denies, so the NetworkPolicies the copy installs, its cell's fence among
# them, keep their meaning (an allow-all beside them would open every one).
if [ "${AFK_ADMIN:-}" = 1 ]; then
  NO_METADATA='apiVersion: cilium.io/v2
kind: CiliumClusterwideNetworkPolicy
metadata: { name: afk-no-metadata }
spec:
  endpointSelector:
    matchExpressions:
      - { key: io.kubernetes.pod.namespace, operator: NotIn, values: [kube-system] }
  enableDefaultDeny: { egress: false, ingress: false }
  egressDeny:
    - toCIDR: [169.254.169.254/32]'
else
  NO_METADATA='apiVersion: cilium.io/v2
kind: CiliumClusterwideNetworkPolicy
metadata: { name: afk-no-metadata }
spec:
  endpointSelector:
    matchExpressions:
      - { key: io.kubernetes.pod.namespace, operator: NotIn, values: [kube-system] }
  egress:
    - toEntities: [all]
  egressDeny:
    - toCIDR: [169.254.169.254/32]'
fi

# A kubeconfig for each cluster in the group, for the Do alone: a
# ServiceAccount in namespace `proof`, held to Pod Security's baseline, whose
# roles read no Secrets, bind no roles and make no tokens or identities,
# minted through ARM's runCommand so this pod reaches nothing but the
# management endpoint. Its token is sealed
# to afk's one-time key before it is printed.
token "$ARM" "$T/arm"
printf '%s\n' "$AFK_PUBKEY" > "$T/pub.pem"
life=$(( $(date -d "$AFK_EXPIRES" +%s) - $(date +%s) ))
[ "$life" -gt 600 ] || life=600
# The first cluster's runCommand also asks the appliance for its allow-list's
# state (AFK-9162), served to Host afk-egress-list alone on port 80, which
# the slot reaches: so a list the appliance stopped reading shows on afk's
# side, with no right added to the appliance's identity.
appliance=""
if [ -n "${SLOT:-}" ]; then
  appliance=$(appliance_of "$(jq -r --arg s "$SLOT" '.[$s].nodes // empty' <<<"$AFK_SLOTS")")
fi
for id in $(group_clusters); do
  name=${id##*/}
  fqdn=$(arm GET "$id?api-version=2024-05-01" | jq -r .properties.fqdn)
  # The roles as the Ops policy and the Security standard bound them, and a
  # token for the ServiceAccount, with the cluster's CA beside it.
  script=$(cat <<'K8S'
set -e
kubectl apply -f - >/dev/null <<'YAML'
apiVersion: v1
kind: Namespace
metadata:
  name: proof
  # No privileged, host-path, host-network or host-PID pod: one would reach
  # the node, and through it what the role below refuses.
  labels:
    pod-security.kubernetes.io/enforce: baseline
    pod-security.kubernetes.io/enforce-version: latest
---
# afk-no-metadata (above): in a group the Do's roles reach nothing of, so
# the Do can't lift it.
NOMETA
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: afk-do, namespace: proof }
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: afk-do-read }
rules:
  - apiGroups: [""]
    resources: [nodes, namespaces, pods, pods/log, services, endpoints, events, configmaps, persistentvolumes, persistentvolumeclaims, serviceaccounts, resourcequotas, limitranges]
    verbs: [get, list, watch]
  - apiGroups: [apps, batch, autoscaling, policy, networking.k8s.io, storage.k8s.io, node.k8s.io, scheduling.k8s.io, events.k8s.io, discovery.k8s.io, apiextensions.k8s.io, metrics.k8s.io]
    resources: ["*"]
    verbs: [get, list, watch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: afk-do-read }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: afk-do-read }
subjects: [{ kind: ServiceAccount, name: afk-do, namespace: proof }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: afk-do-work, namespace: proof }
rules:
  - apiGroups: [""]
    resources: [pods, pods/exec, pods/log, pods/portforward, services, configmaps, persistentvolumeclaims, events]
    verbs: ["*"]
  - apiGroups: [apps, batch, autoscaling, policy, networking.k8s.io]
    resources: ["*"]
    verbs: ["*"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: afk-do-work, namespace: proof }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: afk-do-work }
subjects: [{ kind: ServiceAccount, name: afk-do, namespace: proof }]
---
# And namespace `proof-vm` (AFK-4320), where a pod may run privileged because
# it runs in a VM of its own: Pod Security admits privileged there, and the
# policy below admits only a pod under Kata's RuntimeClass with no host
# namespace or hostPath, so a privileged pod reaches its guest's kernel,
# never the node's. Off a cluster with that RuntimeClass, nothing there runs.
apiVersion: v1
kind: Namespace
metadata:
  name: proof-vm
  labels:
    pod-security.kubernetes.io/enforce: privileged
    pod-security.kubernetes.io/enforce-version: latest
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: afk-proof-vm }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: [v1]
        operations: [CREATE, UPDATE]
        resources: [pods]
    namespaceSelector:
      matchLabels: { kubernetes.io/metadata.name: proof-vm }
  validations:
    - expression: has(object.spec.runtimeClassName) && object.spec.runtimeClassName == "kata-vm-isolation"
      message: a pod in proof-vm runs under RuntimeClass kata-vm-isolation
    - expression: "!(has(object.spec.hostNetwork) && object.spec.hostNetwork) && !(has(object.spec.hostPID) && object.spec.hostPID) && !(has(object.spec.hostIPC) && object.spec.hostIPC)"
      message: a pod in proof-vm uses no host namespace
    - expression: "!has(object.spec.volumes) || object.spec.volumes.all(v, !has(v.hostPath))"
      message: a pod in proof-vm mounts no hostPath
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: afk-proof-vm }
spec:
  policyName: afk-proof-vm
  validationActions: [Deny]
  matchResources:
    namespaceSelector:
      matchLabels: { kubernetes.io/metadata.name: proof-vm }
---
# Pods there reach no metadata endpoint, and the Do's role there can't
# change this policy: it holds pods and their logs alone.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: no-metadata, namespace: proof-vm }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - ipBlock: { cidr: 0.0.0.0/0, except: [169.254.169.254/32] }
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }
      ports: [{ port: 53, protocol: UDP }, { port: 53, protocol: TCP }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: afk-do-work, namespace: proof-vm }
rules:
  - apiGroups: [""]
    resources: [pods, pods/exec, pods/log, configmaps, events]
    verbs: ["*"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: afk-do-work, namespace: proof-vm }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: afk-do-work }
subjects: [{ kind: ServiceAccount, name: afk-do, namespace: proof }]
YAML
echo "CA=$(kubectl get configmap kube-root-ca.crt -n default -o jsonpath='{.data.ca\.crt}' | base64 -w0)"
echo "TOKEN=$(kubectl create token afk-do -n proof --duration=LIFEs)"
ADMINPART
EGRESSREAD
K8S
)
  script=${script//NOMETA/$NO_METADATA}
  read_egress=""
  if [ -n "$appliance" ]; then
    read_egress=$(egress_read "$appliance")
  fi
  script=${script//EGRESSREAD/$read_egress}
  # A full copy's admin credential (AFK-3161, the Security standard's *Full
  # copies*): a ServiceAccount bound to cluster-admin in this one cluster,
  # never the runner's token, its token expiring with the copy's group.
  admin=""
  if [ "${AFK_ADMIN:-}" = 1 ]; then
    admin=$(cat <<'K8S'
kubectl apply -f - >/dev/null <<'YAML'
apiVersion: v1
kind: ServiceAccount
metadata: { name: afk-copy-admin, namespace: kube-system }
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: afk-copy-admin }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }
subjects: [{ kind: ServiceAccount, name: afk-copy-admin, namespace: kube-system }]
YAML
echo "ADMIN=$(kubectl create token afk-copy-admin -n kube-system --duration=LIFEs)"
K8S
)
  fi
  script=${script//ADMINPART/$admin}
  script=${script//LIFE/$life}
  run_on "$id" "$name" "$script"
  if [ -n "$appliance" ]; then
    jq -r .properties.logs "$T/body" > "$T/logs"
    say "AFK-EGRESS-LIST: $(egress_line "$appliance" "$T/logs")"
    rm -f "$T/logs"
    appliance=""
  fi
  ca=$(jq -r .properties.logs "$T/body" | sed -n 's/^CA=//p')
  jq -r .properties.logs "$T/body" | sed -n 's/^TOKEN=//p' > "$T/kt"
  jq -r .properties.logs "$T/body" | sed -n 's/^ADMIN=//p' > "$T/at"
  rm -f "$T/body"
  # Sealed to afk's key, RSA-OAEP with SHA-256 for both hash and MGF1, a
  # block for each piece of the token, in stdlib Python since the image has
  # no openssl (AFK-9469); throwaway-job.ts's unseal opens it.
  seal() { # TOKEN_FILE: the sealed token, base64
    local ok=0
    python3 -I -c 'import base64, hashlib, secrets, sys
def tlv(b):
    n, i = b[1], 2
    if n & 0x80:
        i = 2 + (n & 0x7f)
        n = int.from_bytes(b[2:i], "big")
    return b[i:i + n], b[i + n:]
pem = open(sys.argv[1]).read().splitlines()
spki, _ = tlv(base64.b64decode("".join(l for l in pem if not l.startswith("-----"))))
alg, rest = tlv(spki)
bits, _ = tlv(rest)
n, rest = tlv(tlv(bits[1:])[0])
e, _ = tlv(rest)
n, e = int.from_bytes(n, "big"), int.from_bytes(e, "big")
if not alg.startswith(bytes.fromhex("06092a864886f70d010101")) or n.bit_length() < 3072:
    sys.exit("the seal key is not RSA of 3072 bits or more")
k = (n.bit_length() + 7) // 8
H = lambda b: hashlib.sha256(b).digest()
mgf = lambda s, l: b"".join(H(s + c.to_bytes(4, "big")) for c in range(-(-l // 32)))[:l]
xor = lambda a, b: bytes(x ^ y for x, y in zip(a, b))
def oaep(m):
    db = H(b"") + bytes(k - len(m) - 66) + b"\x01" + m
    seed = secrets.token_bytes(32)
    db = xor(db, mgf(seed, k - 33))
    return pow(int.from_bytes(b"\x00" + xor(seed, mgf(db, 32)) + db, "big"), e, n).to_bytes(k, "big")
token = open(sys.argv[2], "rb").read().strip()
if not token:
    sys.exit("no token to seal")
print(base64.b64encode(b"".join(oaep(token[i:i + k - 66]) for i in range(0, len(token), k - 66))).decode())' "$T/pub.pem" "$1" || ok=$?
    rm -f "$1"
    return "$ok"
  }
  sealed=$(seal "$T/kt")
  say "AFK-KUBECONFIG: $(jq -nc --arg cluster "$name" --arg server "https://$fqdn:443" --arg ca "$ca" --arg sealed "$sealed" --argjson life "$life" '$ARGS.named')"
  if [ "${AFK_ADMIN:-}" = 1 ]; then
    [ -s "$T/at" ] || { echo "runCommand on $name made no admin token" >&2; exit 1; }
    sealed=$(seal "$T/at")
    say "AFK-ADMIN: $(jq -nc --arg cluster "$name" --arg server "https://$fqdn:443" --arg ca "$ca" --arg sealed "$sealed" --argjson life "$life" '$ARGS.named')"
  fi
  rm -f "$T/at"
done
# And each public address the group holds, by its name and its IP, for the
# Do's own route on 443 (AFK-3162): read from Azure, never from the root.
group_addresses() {
  arm GET "$SUB/resourceGroups/$AFK_GROUP/providers/Microsoft.Network/publicIPAddresses?api-version=2024-05-01" \
    | jq -r '.value[]? | (.properties.dnsSettings.fqdn // empty), (.properties.ipAddress // empty)'
}
for host in $(group_addresses); do
  say "AFK-ROUTE: $(jq -nc --arg host "$host" '$ARGS.named')"
done
rm -rf "$T"
