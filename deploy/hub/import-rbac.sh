# The import pod's rights (AFK-2636), for one run of deploy/hub/import.sh
# alone, apart from it so .afk/guardrails.yaml holds them alone (AFK-10812):
# in the hub's namespace, Secrets it makes and the ones afk's server mounts
# (its Claude accounts, its GitHub App), and in openbao, the seal key alone.
# import.sh sources this and applies what import_rbac prints, after the
# pod's ServiceAccount, and its cleanup deletes both Roles and bindings.
#
#   import_rbac <hub namespace> "<the Secrets afk's server mounts>"
import_rbac() {
  local ns=$1 mounted=$2
  cat <<YAML
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: afk-move-import, namespace: $ns }
rules:
  - { apiGroups: [""], resources: [secrets], verbs: [create] }
$( [ -z "$mounted" ] || echo "  - { apiGroups: [\"\"], resources: [secrets], resourceNames: [${mounted// /, }], verbs: [get, update, patch] }" )
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: afk-move-import, namespace: $ns }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: afk-move-import }
subjects: [{ kind: ServiceAccount, name: afk-move-import, namespace: $ns }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: afk-move-import, namespace: openbao }
rules:
  - { apiGroups: [""], resources: [secrets], resourceNames: [openbao-seal], verbs: [get, update, patch] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: afk-move-import, namespace: openbao }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: afk-move-import }
subjects: [{ kind: ServiceAccount, name: afk-move-import, namespace: $ns }]
YAML
}
