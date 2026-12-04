{{- define "afk-integration.labels" -}}
app.kubernetes.io/part-of: afk-integration
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "afk-integration.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities: { drop: [ALL] }
{{- end -}}

{{/* Where the slim cell reaches its hub: the machines proxy, inside the virtual cluster. */}}
{{- define "afk-integration.machines" -}}
https://afk-machines.{{ .Release.Namespace }}.svc:8443
{{- end -}}

{{/* The design origin's host (AFK-13013, ADR 0066): an origin apart from the
     board's, as the hub's hostnames.designs is, one label under the cell's
     wildcard as a product's extra names are (ADR 0070). designHostOf in
     src/lib/gateway/copy-driver.ts names it the same way for the holder's egress. */}}
{{- define "afk-integration.designHost" -}}
{{- $name := printf "designs-%s" (required "host is required" .Values.host) -}}
{{- if gt (len (regexReplaceAll "\\..*$" $name "")) 63 -}}
{{- fail (printf "%s: the design origin's label passes 63 characters" $name) -}}
{{- end -}}
{{- $name -}}
{{- end -}}

{{/* An image as the slim cell names it: in the real cell's Zot, without its host. A
     release names its images with the host (AFK-6231); the installation's are without. */}}
{{- define "afk-integration.inZot" -}}
{{- $ := index . 0 -}}{{- $ref := index . 1 -}}
{{- trimPrefix (printf "%s/" (include "afk-integration.zotHost" $)) $ref -}}
{{- end -}}

{{/* The real cell's Zot: named, or the host its runner was built into. */}}
{{- define "afk-integration.zotHost" -}}
{{- .Values.cell.zotHost | default (splitList "/" (required "cell.runner is required" .Values.cell.runner) | first) -}}
{{- end -}}

{{/* Whether this is a pinned copy of afk (AFK-3726): its environment is `do-copy-…`. */}}
{{- define "afk-integration.copy" -}}
{{- if hasPrefix "do-copy-" (.Values.env | default "integration") }}1{{ end -}}
{{- end -}}

{{/* Whether it is a Do's throwaway environment (AFK-8179): a pinned copy or a Do's own,
     `do-…`, whose disks are emptyDirs on its node rather than managed disks. */}}
{{- define "afk-integration.throwaway" -}}
{{- if hasPrefix "do-" (.Values.env | default "integration") }}1{{ end -}}
{{- end -}}

{{/* Its slim cell's sessions (cell.sessions), each disk on the node in a throwaway environment. */}}
{{- define "afk-integration.sessions" -}}
{{- if include "afk-integration.throwaway" . -}}
{{- toJson (merge (dict "local" true "disk" .Values.throwaway.sessionDisk) (deepCopy .Values.cell.sessions)) -}}
{{- else -}}
{{- toJson .Values.cell.sessions -}}
{{- end -}}
{{- end -}}

{{/* Whether it proves itself on the keyed account: integration does, a copy only where releaseProof.copies says. */}}
{{- define "afk-integration.proves" -}}
{{- if or (not (include "afk-integration.copy" .)) .Values.releaseProof.copies }}1{{ end -}}
{{- end -}}

{{/* The server's environment, shared by the seed so both name the same board. */}}
{{- define "afk-integration.env" -}}
- { name: AFK_HOME, value: /data/afk }
- { name: AFK_SECRETS_DIR, value: /data/secrets }
- { name: HOME, value: /data/home }
- { name: HARNESS_DB, value: "postgres://afk@afk-integration-pg.{{ .Release.Namespace }}.svc:5432/{{ .Values.postgres.database }}?search_path={{ .Values.postgres.schema }}" }
- { name: AFK_PG_PASSWORD_FILE, value: /etc/afk-pg/password }
- { name: AFK_HUB, value: "1" }
- { name: AFK_IMAGES, value: "0" }
# Its fixture products deploy no environments of their own: its cell serves none.
- { name: AFK_ENVIRONMENTS, value: "0" }
- { name: AFK_VM_DISK, value: "0" }
# The integration tier (AFK-3694): a role wake a clock makes is recorded, not
# started (`tierWakeQuiet`, AFK-2459), so no idle role conversation holds its
# slim cell's room; and its fixture products' stand-ins answer.
- { name: AFK_TIER, value: "1" }
- { name: AFK_BOARD_ORIGIN, value: "https://{{ .Values.host }}" }
- { name: AFK_DESIGN_ORIGIN, value: "https://{{ include "afk-integration.designHost" . }}" }
# afk signs people in itself (AFK-1210, own-sign-in.ts): no door does here.
- { name: AFK_OIDC_OWN, value: "1" }
- { name: AFK_OIDC_ISSUER, value: {{ .Values.signIn.issuer | quote }} }
- { name: AFK_OIDC_CLIENT_ID, value: {{ .Values.signIn.clientId | quote }} }
- { name: AFK_OIDC_JWKS_URI, value: {{ .Values.signIn.jwksUri | quote }} }
- { name: AFK_OIDC_SUBJECT_CLAIM, value: {{ .Values.signIn.subjectClaim | quote }} }
- { name: AFK_OIDC_NAME_CLAIM, value: {{ .Values.signIn.nameClaim | quote }} }
- { name: AFK_OIDC_EMAIL_CLAIM, value: {{ .Values.signIn.emailClaim | quote }} }
# Its Dos' driver (AFK-1367, gateway/environment-token.ts): a token the real
# hub signed for this host, which the real cell's gateway puts in for them,
# checked against that hub's public key. Empty: none is taken.
- { name: AFK_ENVIRONMENT_DRIVER_KEY, value: {{ .Values.driver.key | quote }} }
- { name: AFK_ENVIRONMENT_HOST, value: {{ .Values.host | quote }} }
# A pinned copy's driver is an Admin of its clients (AFK-4347); integration's stays a Member.
- { name: AFK_ENVIRONMENT_COPY, value: {{ ternary "1" "" (eq (include "afk-integration.copy" .) "1") | quote }} }
- { name: AFK_HUB_ADMINS, value: {{ ternary (list (dict "subject" .Values.admin.subject "label" (.Values.admin.label | default .Values.admin.subject))) (list) (ne .Values.admin.subject "") | toJson | quote }} }
- { name: AFK_URL, value: {{ include "afk-integration.machines" . | quote }} }
# A Mac joins on the machines door itself, with no certificate yet (AFK-1931).
- { name: AFK_JOIN_URL, value: {{ include "afk-integration.machines" . | quote }} }
- { name: AFK_DESIGN_HOST, value: "0.0.0.0" }
- { name: AFK_DESIGN_PORT, value: "2354" }
# Its one cell (AFK-1210): joined at install, its certificates signed with the
# CA this chart made, every client its own, and no chart to upgrade it to.
# Its release proof (AFK-1368, release-proof.ts): a real Do on this fixture
# product at each commit it boots at, reported to the hub through its cell.
# A pinned copy (AFK-3726) runs none unless releaseProof.copies, and makes no keyed account.
- { name: AFK_RELEASE_PROOF, value: {{ ternary .Values.releaseProof.product "" (eq (include "afk-integration.proves" .) "1") | quote }} }
- { name: AFK_RELEASE_PROOF_QUIET_MIN, value: {{ .Values.releaseProof.quietMinutes | quote }} }
- { name: AFK_RELEASE_PROOF_PER_DAY, value: {{ .Values.releaseProof.perDay | quote }} }
- { name: AFK_SEED_ACCOUNT, value: {{ ternary .Values.seed.account "" (eq (include "afk-integration.proves" .) "1") | quote }} }
{{- if include "afk-integration.copy" . }}
# A pinned copy's board (AFK-3726): every session scripted, with afk's
# journeys' product and their scripts, as a Mac copy's is (seed-tier.mts).
- { name: AFK_TIER_SCRIPTED, value: "1" }
{{- end }}
- { name: AFK_SEED_SCRIPTED_ACCOUNT, value: {{ .Values.seed.scriptedAccount | default "" | quote }} }
- { name: AFK_SEED_MODEL, value: {{ .Values.seed.model | quote }} }
- { name: AFK_CELLS_CA_DIR, value: /etc/afk-cells-ca }
- { name: AFK_CELLS_ADOPT_ALL, value: "1" }
- { name: AFK_CELL_CHART_VERSION, value: "" }
- { name: AFK_CELL_CHART_DIGEST, value: "" }
- { name: AFK_CELLS_SCOPE, value: integration }
# Its cell's gateway's credentials, written into the Secret it mounts (AFK-1507): no OpenBao here.
- { name: AFK_GATEWAY_SECRET, value: afk-gateway-credentials }
- { name: AFK_PRODUCT_SESSION_SIZES, value: {{ .Values.cell.sessionSizes | toJson | quote }} }
{{- with .Values.cell }}
- { name: AFK_CELL_RUNNER_IMAGE, value: {{ include "afk-integration.inZot" (list $ (required "cell.runner is required" .runner)) | quote }} }
- { name: AFK_CELL_TOOLCHAIN, value: {{ dict "image" (include "afk-integration.inZot" (list $ (required "cell.toolchain.image is required" .toolchain.image))) "uid" (int .toolchain.uid) "gid" (int .toolchain.gid) "path" .toolchain.path | toJson | quote }} }
{{- if .builder }}
- { name: AFK_CELL_BUILDER_IMAGE, value: {{ .builder | quote }} }
{{- end }}
{{- end }}
{{- end -}}

{{/* The machines door's nginx config (machines.yaml). */}}
{{- define "afk-integration.machinesConf" -}}
server {
  listen 8443 ssl;
  ssl_certificate /tls/tls.crt;
  ssl_certificate_key /tls/tls.key;
  ssl_client_certificate /ca/ca.crt;
  ssl_verify_client optional;
  client_max_body_size 64m;
  proxy_http_version 1.1;
  proxy_set_header x-afk-door-person "";
  proxy_set_header x-afk-id-token "";
  # A cell's join, and nothing else, without a certificate.
  location = /api/cells/join {
    limit_except POST { deny all; }
    proxy_set_header x-afk-door join;
    proxy_set_header authorization "";
    proxy_pass http://afk-hub:2350;
  }
  # A Mac's join (AFK-1931): its trade, and its setup's first fetches, which
  # afk answers only for a live join code in x-afk-join-code.
  location = /api/macs/agent/join {
    limit_except POST { deny all; }
    proxy_set_header x-afk-door join;
    proxy_set_header authorization "";
    proxy_pass http://afk-hub:2350;
  }
  location ~ ^/api/macs/(setup\.sh|agent-source)$ {
    limit_except GET { deny all; }
    # A Mac that holds its certificate fetches as itself, on machines.
    set $door join;
    if ($ssl_client_verify = SUCCESS) { set $door machines; }
    proxy_set_header x-afk-door $door;
    proxy_pass http://afk-hub:2350;
  }
  # Machines' websockets on afk's side port, the prefix stripped.
  location /ws {
    if ($ssl_client_verify != SUCCESS) { return 403; }
    rewrite ^/ws(/.*)?$ $1 break;
    proxy_set_header x-afk-door machines;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 1d;
    proxy_send_timeout 1d;
    proxy_pass http://afk-hub:2352;
  }
  location / {
    if ($ssl_client_verify != SUCCESS) { return 403; }
    proxy_set_header x-afk-door machines;
    # A cell's long polls are held up to a minute.
    proxy_read_timeout 70s;
    proxy_buffering off;
    proxy_pass http://afk-hub:2350;
  }
}
{{- end -}}

{{/* The sessions' resolver's Corefile (gateway.yaml): the afk-cell chart's, answering cluster names alone. */}}
{{- define "afk-integration.corefile" -}}
svc.cluster.local:5353 {
  errors
  log
  forward . /etc/resolv.conf
  cache 30
}
.:5353 {
  errors
  log
  health :8080
  ready :8181
  template ANY ANY {
    rcode NXDOMAIN
  }
}
{{- end -}}

{{/*
A Deployment's progress deadline (AFK-10057): the install's own wait, which
the hub fills as `${install_wait}` from `.afk/environment.yaml` and hands the
cell agent as helm's `--timeout`, so no Deployment waiting on the hub's seed
turns Failed before helm's wait ends. Kubernetes' own default is 600 s,
which helm's wait reads as Failed; no default here, so a deploy that gives
none is refused rather than waiting another wait than its declaration's.
*/}}
{{- define "afk-integration.progressDeadline" -}}
progressDeadlineSeconds: {{ mul (required "installWait is the install's wait in minutes, ${install_wait} in .afk/environment.yaml" .Values.installWait | int) 60 }}
{{- end -}}
