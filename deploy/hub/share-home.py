#!/usr/bin/env python3
"""afk-home onto the shared claim (AFK-1066), as manifests for install.sh.

    share-home.py <chart> <values file> <claim>

Prints, from the chart as these values render it: the shared claim (and the
chart's storage class for it, where the chart makes one), annotated as the
afk-hub release's so its next upgrade adopts them; and a Job that copies the
single replica's disk, `afk-home`, onto the claim, as the server's own user,
once. install.sh applies them with the server stopped, then upgrades the
release. Reads no Secret and needs no cluster.
"""
import subprocess
import sys

chart, values, claim = sys.argv[1:4]
NS = "afk"
rendered = subprocess.run(
    ["helm", "template", "afk-hub", chart, "--namespace", NS, "-f", values],
    check=True, capture_output=True, text=True,
).stdout
docs = [d.strip("\n") for d in rendered.split("\n---\n")]

OWNED = (
    "  annotations:\n"
    "    meta.helm.sh/release-name: afk-hub\n"
    f"    meta.helm.sh/release-namespace: {NS}\n"
)


def body(doc):
    """The doc without helm's `# Source:` and comment lines above it."""
    lines = doc.split("\n")
    while lines and (lines[0].startswith("#") or not lines[0].strip()):
        lines.pop(0)
    return "\n".join(lines)


def owned(doc, namespaced):
    """The doc annotated as the release's, and in its namespace where it has one."""
    text = body(doc)
    if namespaced:
        head, _, rest = text.partition("\nmetadata:\n")
        name, _, after = rest.partition("\n")
        text = f"{head}\nmetadata:\n{name}\n  namespace: {NS}\n{after}"
    if "\n  annotations:\n" in text:
        return text.replace("\n  annotations:\n", "\n" + OWNED, 1)
    return text.replace("\nmetadata:\n", "\nmetadata:\n" + OWNED, 1)


picked = []
image = None
for d in docs:
    b = body(d)
    if b.startswith("apiVersion: storage.k8s.io/v1\nkind: StorageClass"):
        picked.append(owned(d, False))
    elif "kind: PersistentVolumeClaim" in b and f"\n  name: {claim}\n" in b:
        picked.append(owned(d, True))
    elif "kind: Deployment" in b and "\n  name: afk-hub\n" in b:
        for line in b.split("\n"):
            if line.strip().startswith("image: ") and image is None:
                image = line.strip()[len("image: "):]
if not image or not any("PersistentVolumeClaim" in p for p in picked):
    sys.exit(f"share-home: the chart renders no claim {claim} or no server image")

job = f"""apiVersion: batch/v1
kind: Job
metadata:
  name: afk-home-share
  namespace: {NS}
  labels:
    app.kubernetes.io/part-of: afk-hub
spec:
  backoffLimit: 2
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsUser: 1000
        runAsGroup: 1000
        runAsNonRoot: true
        seccompProfile: {{ type: RuntimeDefault }}
      containers:
        - name: copy
          image: {image}
          command:
            - sh
            - -c
            - >-
              if [ -f /to/.afk-home-shared ]; then echo already copied; exit 0; fi;
              cd /from && find . -mindepth 1 -maxdepth 1 ! -name lost+found ! -name .afk-home-shared -exec cp -a -t /to/ {{}} +
              && rm -rf /to/afk/lander && touch /to/.afk-home-shared && echo copied
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: {{ drop: [ALL] }}
          volumeMounts:
            - {{ name: from, mountPath: /from, readOnly: true }}
            - {{ name: to, mountPath: /to }}
          resources:
            requests: {{ cpu: 100m, memory: 256Mi }}
            limits: {{ memory: 1Gi }}
      volumes:
        - name: from
          persistentVolumeClaim: {{ claimName: afk-home, readOnly: true }}
        - name: to
          persistentVolumeClaim: {{ claimName: {claim} }}"""

print("\n---\n".join(picked + [job]))
