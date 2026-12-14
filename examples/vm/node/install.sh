#!/usr/bin/env bash
#
# k3s on afk's one node (AFK-13694): run as root on the VM, by the person at
# the bring-up, before examples/vm/system/install.sh. Idempotent: run again,
# it changes only what differs.
#
#   sudo examples/vm/node/install.sh <node.env>
#
# What it makes, on an Ubuntu x86_64 VM:
#   the workshop disk  volume group afk on AFK_VM_WORKSHOP_DISK, holding
#                      logical volume swap and the thin pool sessions, which
#                      zeroes every chunk it hands out, so a new volume reads
#                      none of a deleted one's blocks (TopoLVM's class,
#                      system/topolvm-values.yaml)
#   swap               dm-crypt over afk/swap with a key read from
#                      /dev/urandom at each boot and kept nowhere, so what was
#                      swapped is unreadable once the node stops; hibernation
#                      is masked, so no image of memory is written
#   inotify limits     /etc/sysctl.d/90-afk-inotify.conf, raising
#                      fs.inotify.max_user_instances to 1024 and
#                      max_user_watches to 1048576 and never lowering either
#                      (inotify.sh), applied before k3s starts
#   k3s                the binary at K3S_VERSION, checked by its sha256, at
#                      /usr/local/bin/k3s, run by k3s.service, with render.sh's
#                      config.yaml and kubelet.conf
#
# The upgrade controller (system/system-upgrade.yaml) replaces the binary
# later, from afk's k3s upgrade image; this script never moves a node off the
# version it finds running.
set -euo pipefail

ENV=${1:?usage: $0 <node.env>}
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$ENV"
DISK=${AFK_VM_WORKSHOP_DISK:?node.env names no AFK_VM_WORKSHOP_DISK}
SWAP_GIB=${AFK_VM_SWAP_GIB:-32}

K3S_VERSION=v1.37.3+k3s1
K3S_SHA256=08ff1663d3e1aa392785c3d8928a33b296ccb6753037e00b490ce35a9810ec3c

step() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "the pack's k3s is amd64's, not $(uname -m)'s" >&2; exit 1; }
[[ "$SWAP_GIB" =~ ^[0-9]+$ ]] || { echo "node.env: AFK_VM_SWAP_GIB is whole GiB, not $SWAP_GIB" >&2; exit 2; }

step "LVM and dm-crypt"
DEBIAN_FRONTEND=noninteractive apt-get install -y -q lvm2 thin-provisioning-tools cryptsetup >/dev/null
echo "✓ lvm2, thin-provisioning-tools, cryptsetup"

step "The workshop disk"
[ -b "$DISK" ] || { echo "✗ no block device at $DISK" >&2; exit 1; }
if ! vgs afk >/dev/null 2>&1; then
  pvcreate -q "$DISK"
  vgcreate -q afk "$DISK"
fi
lvs afk/swap >/dev/null 2>&1 || lvcreate -q -L "${SWAP_GIB}G" -n swap afk
# 90% of what is left, so the pool's metadata can grow into the rest.
lvs afk/sessions >/dev/null 2>&1 || lvcreate -q --type thin-pool -Z y -l 90%FREE -n sessions afk
[ "$(lvs --noheadings -o zero afk/sessions | tr -d ' ')" = zero ] || { echo "✗ thin pool afk/sessions doesn't zero new chunks: lvchange -Z y afk/sessions" >&2; exit 1; }
echo "✓ volume group afk: swap $(lvs --noheadings -o size afk/swap | tr -d ' '), thin pool sessions $(lvs --noheadings -o size afk/sessions | tr -d ' '), zeroing"

step "Swap, encrypted with a key made at each boot"
# Not afk-swap: that is LVM's own device-mapper name for afk/swap.
grep -q '^cryptswap ' /etc/crypttab 2>/dev/null ||
  echo 'cryptswap /dev/afk/swap /dev/urandom swap,cipher=aes-xts-plain64,size=512,sector-size=4096' >> /etc/crypttab
grep -q '^/dev/mapper/cryptswap ' /etc/fstab ||
  echo '/dev/mapper/cryptswap none swap sw 0 0' >> /etc/fstab
systemctl mask -q sleep.target suspend.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target
systemctl daemon-reload
systemctl start systemd-cryptsetup@cryptswap.service swap.target
swapon --show=NAME --noheadings | grep -x "$(readlink -f /dev/mapper/cryptswap)" >/dev/null || { echo "✗ swap isn't on through /dev/mapper/cryptswap" >&2; exit 1; }
[ "$(cryptsetup status cryptswap | awk '/type:/ {print $2}')" = PLAIN ] || { echo "✗ cryptswap isn't a plain dm-crypt mapping" >&2; exit 1; }
echo "✓ $(swapon --show=NAME,SIZE --noheadings | tr -s ' ') through dm-crypt, its key from /dev/urandom; hibernation masked"

step "inotify limits"
# Both afk-gateway replicas run as uid 101 on this one kernel and held 141
# instances together, past Ubuntu's 128 (AFK-14078).
sh "$DIR/inotify.sh" /etc/sysctl.d /proc/sys/fs/inotify 1024 1048576 | while read -r name have want how; do
  echo "✓ fs.inotify.$name $how: was $have, floor $want"
done

step "k3s $K3S_VERSION"
if [ ! -x /usr/local/bin/k3s ]; then
  tmp=$(mktemp)
  curl -fsSL -o "$tmp" "https://github.com/k3s-io/k3s/releases/download/${K3S_VERSION/+/%2B}/k3s"
  echo "$K3S_SHA256  $tmp" | sha256sum -c --quiet
  install -m 0755 "$tmp" /usr/local/bin/k3s
  rm -f "$tmp"
fi
echo "✓ /usr/local/bin/k3s: $(/usr/local/bin/k3s --version | sed -n 1p)"
install -d -m 0755 /etc/rancher/k3s /var/lib/rancher/k3s/agent/etc/kubelet.conf.d
CONF=$(mktemp -d)
"$DIR/render.sh" "$ENV" "$CONF"
install -m 0600 "$CONF/config.yaml" /etc/rancher/k3s/config.yaml
install -m 0600 "$CONF/kubelet.conf" /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-afk.conf
rm -rf "$CONF"
install -m 0644 "$DIR/k3s.service" /etc/systemd/system/k3s.service
systemctl daemon-reload
systemctl enable -q k3s.service
systemctl restart k3s.service
for _ in $(seq 60); do /usr/local/bin/k3s kubectl get --raw /readyz >/dev/null 2>&1 && break; sleep 5; done
/usr/local/bin/k3s kubectl get --raw /readyz >/dev/null
echo "✓ k3s answers; its node waits for Cilium (examples/vm/system/install.sh)"
