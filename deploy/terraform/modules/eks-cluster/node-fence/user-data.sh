#!/usr/bin/env bash
# A cell's node fence (AFK-5552), from a pool's launch template: user data
# runs after nodeadm's config and before nodeadm starts the kubelet. It writes
# node-fence.nft and a unit that loads it before the kubelet, at every boot,
# and that the kubelet requires: where the rules don't load, the kubelet
# doesn't start, and the node never takes a pod.
set -euo pipefail

command -v nft >/dev/null || dnf install -y -q nftables

install -d -m 0755 /etc/afk
cat > /etc/afk/node-fence.nft <<'NFT'
${rules}
NFT

cat > /etc/systemd/system/afk-node-fence.service <<'UNIT'
[Unit]
Description=afk's node fence: pods reach nothing on their own node (AFK-5552)
DefaultDependencies=no
Before=kubelet.service
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/afk/node-fence.nft

[Install]
RequiredBy=kubelet.service
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now afk-node-fence.service
