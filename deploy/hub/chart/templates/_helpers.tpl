{{/* An image on the hub's own Zot, by digest. */}}
{{- define "afk-hub.image" -}}
{{- $ := index . 0 -}}{{- $img := index . 1 -}}
{{- required (printf "%s.digest is required" $img.repository) $img.digest | printf "%s/%s@%s" $.Values.hostnames.zot $img.repository -}}
{{- end -}}

{{/*
An image through the installation's pull-through cache where imageMirror
names one (AFK-2149), as cluster-base's afk-image-mirror rewrites a pod's
image on a registry with a host of its own. Others pass as they are.
*/}}
{{- define "afk-hub.mirrored" -}}
{{- $ := index . 0 -}}{{- $img := index . 1 -}}
{{- $prefix := dict "ghcr.io" "github" "quay.io" "quay" "registry.k8s.io" "kubernetes" "public.ecr.aws" "ecr-public" -}}
{{- $host := first (splitList "/" $img) -}}
{{- if and $.Values.imageMirror (hasKey $prefix $host) -}}
{{- printf "%s/%s/%s" $.Values.imageMirror (get $prefix $host) (trimPrefix (printf "%s/" $host) $img) -}}
{{- else -}}
{{- $img -}}
{{- end -}}
{{- end -}}

{{/* The images this chart runs, as a cell's Zot names them (AFK-1196): afk's own by digest, the rest as pinned. */}}
{{- define "afk-hub.images" -}}
{{- $images := dict "hub" (printf "%s@%s" .Values.image.repository .Values.image.digest) "zot" .Values.zot.image "postgres" .Values.postgres.imageName -}}
{{- if .Values.shells.image.digest }}{{ $_ := set $images "shell" (printf "%s@%s" .Values.shells.image.repository .Values.shells.image.digest) }}{{ end -}}
{{- toJson $images -}}
{{- end -}}

{{/*
The context names in shells.kubeconfig, comma-separated (AFK-4805), once it
is known to hold no credential: every user carries only `exec`, whose keys are
the five below, with no `env` a secret could ride in on and no arg naming a
secret or password. It reaches every person's shell pod, so anything more fails.
*/}}
{{- define "afk-hub.shellContexts" -}}
{{- $kc := fromYaml .Values.shells.kubeconfig -}}
{{- if hasKey $kc "Error" }}{{ fail (printf "shells.kubeconfig isn't a kubeconfig: %s" $kc.Error) }}{{ end -}}
{{- $allowed := list "apiVersion" "command" "args" "interactiveMode" "provideClusterInfo" -}}
{{- range $u := ($kc.users | default list) -}}
{{- $user := $u.user | default dict -}}
{{- range $k, $_ := $user }}{{ if ne $k "exec" }}{{ fail (printf "shells.kubeconfig: user %s carries %s, but a shell pod's kubeconfig holds no credential: only an exec call" $u.name $k) }}{{ end }}{{ end -}}
{{- range $k, $_ := ($user.exec | default dict) }}{{ if not (has $k $allowed) }}{{ fail (printf "shells.kubeconfig: user %s's exec carries %s, but only %s are allowed" $u.name $k (join ", " $allowed)) }}{{ end }}{{ end -}}
{{- range $a := (($user.exec | default dict).args | default list) }}{{ if regexMatch "(?i)secret|password" (toString $a) }}{{ fail (printf "shells.kubeconfig: user %s's exec has an arg naming a secret or password (%s)" $u.name $a) }}{{ end }}{{ end -}}
{{- end -}}
{{- $names := list -}}
{{- range $c := ($kc.contexts | default list) }}{{ $names = append $names $c.name }}{{ end -}}
{{- if not $names }}{{ fail "shells.kubeconfig names no context" }}{{ end -}}
{{- join "," $names -}}
{{- end -}}

{{/*
One address a shell pod may reach past its blocked ranges (AFK-8593): a bare
IPv4 or IPv6 address, or one written as a /32 or /128, printed as that /32
or /128. Anything wider fails, and so does a link-local or metadata address
(the Security standard's rule for a shell pod and the installation's proxy).
An IPv6 address is expanded to eight four-digit groups before any test, so no
other spelling of one passes (AFK-11918), and one carrying an IPv4 address
(mapped, compatible or NAT64) fails outright, so 169.254 can't ride in on it.
Called with (list "<the value's name>" <the value>).
*/}}
{{- define "afk-hub.oneAddress" -}}
{{- $name := index . 0 -}}
{{- $raw := toString (index . 1) | trim -}}
{{- $parts := splitList "/" $raw -}}
{{- $addr := lower (first $parts) -}}
{{- $v6 := contains ":" $addr -}}
{{- $bits := ternary "128" "32" $v6 -}}
{{- if gt (len $parts) 2 }}{{ fail (printf "%s is one address, as a /32 or a /128: not %s" $name $raw) }}{{ end -}}
{{- if and (eq (len $parts) 2) (ne (last $parts) $bits) }}{{ fail (printf "%s is one address, as a /32 or a /128: not %s" $name $raw) }}{{ end -}}
{{- if $v6 -}}
{{- $halves := splitList "::" $addr -}}
{{- if or (not (regexMatch "^[0-9a-f:]+$" $addr)) (gt (len $halves) 2) }}{{ fail (printf "%s isn't an IPv6 address: %s" $name $raw) }}{{ end -}}
{{- $head := ternary list (splitList ":" (first $halves)) (eq (first $halves) "") -}}
{{- $tail := ternary list (splitList ":" (last $halves)) (or (eq (len $halves) 1) (eq (last $halves) "")) -}}
{{- $groups := $head -}}
{{- if eq (len $halves) 2 -}}
{{- if gt (add (len $head) (len $tail)) 7 }}{{ fail (printf "%s isn't an IPv6 address: %s" $name $raw) }}{{ end -}}
{{- range until (int (sub 8 (add (len $head) (len $tail)))) }}{{ $groups = append $groups "0" }}{{ end -}}
{{- $groups = concat $groups $tail -}}
{{- end -}}
{{- if ne (len $groups) 8 }}{{ fail (printf "%s isn't an IPv6 address: %s" $name $raw) }}{{ end -}}
{{- $full := list -}}
{{- range $groups }}{{ if not (regexMatch "^[0-9a-f]{1,4}$" .) }}{{ fail (printf "%s isn't an IPv6 address: %s" $name $raw) }}{{ end }}{{ $full = append $full (trunc -4 (printf "000%s" .)) }}{{ end -}}
{{- $full = join ":" $full -}}
{{- if or (regexMatch "^fe[89ab]" $full) (has $full (list "fd00:0ec2:0000:0000:0000:0000:0000:0254" "fd20:00ce:0000:0000:0000:0000:0000:0254")) }}{{ fail (printf "%s may not be a link-local or metadata address: %s" $name $raw) }}{{ end -}}
{{- if or (hasPrefix "0000:0000:0000:0000:0000:ffff:" $full) (hasPrefix "0000:0000:0000:0000:0000:0000:" $full) (hasPrefix "0064:ff9b:0000:0000:0000:0000:" $full) (hasPrefix "0064:ff9b:0001:" $full) }}{{ fail (printf "%s may not be an IPv4-mapped, IPv4-compatible or NAT64 address: write it as IPv4, not %s" $name $raw) }}{{ end -}}
{{- else -}}
{{- if not (regexMatch "^([0-9]{1,3}\\.){3}[0-9]{1,3}$" $addr) }}{{ fail (printf "%s isn't an IPv4 address: %s" $name $raw) }}{{ end -}}
{{- range splitList "." $addr }}{{ if or (gt (atoi .) 255) (regexMatch "^0[0-9]" .) }}{{ fail (printf "%s isn't an IPv4 address: %s" $name $raw) }}{{ end }}{{ end -}}
{{- if hasPrefix "169.254." $addr }}{{ fail (printf "%s may not be a link-local or metadata address: %s" $name $raw) }}{{ end -}}
{{- end -}}
{{- printf "%s/%s" $addr $bits -}}
{{- end -}}

{{/*
The installation's proxy as a shell pod reaches it (AFK-8593): its address as
a /32 or /128, or nothing where shells.proxyEgress names none, as for a proxy
at a public address, which only-the-internet already reaches. An address with
no proxy.url fails: a shell pod reaches an address past its blocked ranges
only as the installation's proxy or as shells.wayOut (AFK-10884). So does a
port that isn't one TCP port.
*/}}
{{- define "afk-hub.shellProxyCidr" -}}
{{- $e := .Values.shells.proxyEgress | default dict -}}
{{- if $e.address -}}
{{- if not (.Values.proxy | default dict).url }}{{ fail "shells.proxyEgress.address is set but proxy.url isn't: a shell pod reaches an address past its blocked ranges only as the installation's proxy or as shells.wayOut" }}{{ end -}}
{{- $port := toString ($e.port | default "") -}}
{{- if or (not (regexMatch "^[0-9]+$" $port)) (lt (atoi $port) 1) (gt (atoi $port) 65535) }}{{ fail (printf "shells.proxyEgress.port is one TCP port, the proxy's: not %s" $port) }}{{ end -}}
{{- include "afk-hub.oneAddress" (list "shells.proxyEgress.address" $e.address) -}}
{{- end -}}
{{- end -}}

{{/*
The installation's CA for shell pods (AFK-8593), as PEM certificates and
nothing else: a private key, or any other PEM block, fails.
*/}}
{{- define "afk-hub.shellCaBundle" -}}
{{- $pem := .Values.shells.caBundle | default "" -}}
{{- if $pem -}}
{{- $blocks := len (regexFindAll "-----BEGIN [^-]*-----" $pem -1) -}}
{{- $certs := len (regexFindAll "-----BEGIN CERTIFICATE-----" $pem -1) -}}
{{- if or (eq $certs 0) (ne $blocks $certs) (regexMatch "PRIVATE KEY" $pem) }}{{ fail "shells.caBundle is the installation's CA as PEM certificates alone: it holds no private key or other block" }}{{ end -}}
{{- $pem -}}
{{- end -}}
{{- end -}}

{{/* The port people reach the door at, as an origin writes it: nothing at 443. */}}
{{- define "afk-hub.doorPort" -}}
{{- $port := int ((.Values.door | default dict).port | default 443) -}}
{{- if ne $port 443 }}:{{ $port }}{{ end -}}
{{- end -}}

{{/*
The port the board's or the designs' origin carries, as an origin writes it:
door.port, and nothing at 443. Called with (list $ "board").
*/}}
{{- define "afk-hub.originPort" -}}
{{- $ := index . 0 -}}
{{- $port := int (($.Values.door | default dict).port | default 443) -}}
{{- if ne $port 443 }}:{{ $port }}{{ end -}}
{{- end -}}

{{/* afk-pg's object store credentials: the pod's own identity, either cloud's. */}}
{{- define "afk-hub.backupCredentials" -}}
{{- if include "afk-hub.aws" . -}}
s3Credentials:
  inheritFromIAMRole: true
{{- else -}}
azureCredentials:
  inheritFromAzureAD: true
{{- end -}}
{{- end -}}

{{- define "afk-hub.labels" -}}
app.kubernetes.io/part-of: afk-hub
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* The fixture board's (or, after the cutover, the board's) connection. */}}
{{- define "afk-hub.harnessDb" -}}
postgres://afk@afk-pg-rw.{{ .Release.Namespace }}.svc:5432/{{ .Values.postgres.database }}?search_path={{ .Values.postgres.schema }}
{{- end -}}

{{/* The server's environment, shared by the seed so both name the same board. */}}
{{- define "afk-hub.env" -}}
- { name: AFK_HOME, value: /data/afk }
- { name: AFK_SECRETS_DIR, value: /data/secrets }
- { name: HOME, value: /data/home }
- { name: HARNESS_DB, value: {{ include "afk-hub.harnessDb" . | quote }} }
- { name: AFK_PG_PASSWORD_FILE, value: /etc/afk-pg/password }
{{- with .Values.server.storePool }}
# The board store's pool, where an installation names one (AFK-8993).
- { name: AFK_PG_POOL, value: {{ . | quote }} }
{{- end }}
{{- with .Values.server.uploadPacks }}
# The git remote's clones and fetches at once, where an installation names them (AFK-8989).
- { name: AFK_UPLOAD_PACKS, value: {{ . | quote }} }
{{- end }}
{{- if not (kindIs "invalid" .Values.server.heapSampledHours) }}
# How often the sampled heap is read, 0 for never, where an installation names it (AFK-14333).
- { name: AFK_HEAP_SAMPLED_HOURS, value: {{ .Values.server.heapSampledHours | quote }} }
{{- end }}
{{- if .Values.internalTls.enabled }}
# TLS to afk-pg, verified against the hub's internal CA (AFK-1063).
- { name: AFK_PG_CA_FILE, value: /etc/afk-internal-ca/ca.crt }
{{- end }}
{{- if (.Values.postgres.history | default dict).enabled }}
# query_history (AFK-652, AFK-3925): its two roles onto afk-pg's replica,
# or its primary while it runs alone, each password a mounted file.
{{- $host := ternary "afk-pg-ro" "afk-pg-rw" (gt (int .Values.postgres.instances) 1) }}
- { name: AFK_HISTORY_DB, value: "postgres://afk_history@{{ $host }}.{{ .Release.Namespace }}.svc:5432/{{ .Values.postgres.database }}?search_path={{ .Values.postgres.schema }}" }
- { name: AFK_HISTORY_PASSWORD_FILE, value: /etc/afk-pg-history/password }
- { name: AFK_HISTORY_CLIENT_DB, value: "postgres://afk_history_client@{{ $host }}.{{ .Release.Namespace }}.svc:5432/{{ .Values.postgres.database }}?search_path={{ .Values.postgres.schema }}" }
- { name: AFK_HISTORY_CLIENT_PASSWORD_FILE, value: /etc/afk-pg-history-client/password }
{{- end }}
- { name: AFK_HUB, value: "1" }
{{- with (.Values.opsHome | default dict).product }}
# The product whose ops manager hears afk's hub-wide alert sources (AFK-13422).
- { name: AFK_CELL_DISK_PRODUCT, value: {{ . | quote }} }
{{- end }}
- { name: AFK_REAL_BOARD, value: {{ ternary "true" "false" (.Values.realBoard | default false) | quote }} }
{{- with .Values.timeZone }}
- { name: TZ, value: {{ . | quote }} }
# Where the board's days and weeks start (AFK-2761); London's where unset.
- { name: AFK_TIME_ZONE, value: {{ . | quote }} }
{{- end }}
- { name: AFK_IMAGES, value: "0" }
# Environments deploy into the cells that serve their clients (AFK-814),
# with what this installation gives them (AFK-1210).
- { name: AFK_ENVIRONMENTS, value: "1" }
{{- $install := deepCopy ((.Values.environments | default dict).install | default dict) }}
{{- with .Values.cells.sessions }}
{{- /* The toolchain and builder its cells run, for a slim cell's sessions. */}}
{{- with .toolchain }}
{{- $_ := set $install "cells-toolchain-image" .image }}
{{- $_ := set $install "cells-toolchain-uid" (toString .uid) }}
{{- $_ := set $install "cells-toolchain-gid" (toString .gid) }}
{{- $_ := set $install "cells-toolchain-path" .path }}
{{- end }}
{{- if .builder }}{{ $_ := set $install "cells-builder" .builder }}{{ end }}
{{- end }}
- { name: AFK_INSTALL_VALUES, value: {{ $install | toJson | quote }} }
- { name: AFK_VM_DISK, value: "0" }
# Its own Zot's disk sidecar (AFK-1817, zot.yaml), which only afk's server
# reaches: the leader reads it into the Zot disk alert.
- { name: AFK_HUB_ZOT_DISK_URL, value: "http://zot-disk.{{ .Release.Namespace }}.svc:5001/" }
{{- if ne (.Values.postgres.diskReader | default dict).enabled false }}
# afk-pg's disk reader (AFK-2740, pg-disk.yaml): the leader reads it into the
# afk-pg disk alert.
- { name: AFK_HUB_PG_DISK_URL, value: "http://afk-pg-disk.{{ .Release.Namespace }}.svc:5001/" }
{{- end }}
{{- if ne (.Values.backupReader | default dict).enabled false }}
# The backup reader (AFK-5072, backups.yaml): the leader reads it into the
# backups alert, a group for each part it reads.
- { name: AFK_HUB_BACKUPS_URL, value: "http://afk-backup-reader.{{ .Release.Namespace }}.svc:5001/" }
- { name: AFK_HUB_BACKUPS_PARTS, value: {{ include "afk-hub.backupParts" . | quote }} }
{{- end }}
{{- if include "afk-hub.exportScheduled" . }}
# The scheduled export (AFK-10245, export.yaml): the leader reads its CronJob
# here into the backups alert and the Inbox, by the Role afk-hub-export.
- { name: AFK_HUB_EXPORT, value: afk-export }
{{- end }}
# Then door.alias's, paired by place (AFK-8628).
{{- $alias := (.Values.door | default dict).alias | default dict }}
- { name: AFK_BOARD_ORIGIN, value: "https://{{ .Values.hostnames.board }}{{ include "afk-hub.originPort" (list . "board") }}{{ with $alias.name }},https://{{ . }}{{ end }}" }
- { name: AFK_DESIGN_ORIGIN, value: "https://{{ .Values.hostnames.designs }}{{ include "afk-hub.originPort" (list . "designs") }}{{ with $alias.name }},https://{{ . }}:{{ $alias.designsPort }}{{ end }}" }
# Who signs in (AFK-1036): afk's server verifies the ID token the door
# forwards against the provider's own keys, and reads these claims.
{{- with .Values.identityProvider }}
- { name: AFK_OIDC_ISSUER, value: {{ .issuer | quote }} }
- { name: AFK_OIDC_CLIENT_ID, value: {{ .clientId | quote }} }
- { name: AFK_OIDC_JWKS_URI, value: {{ .jwksUri | quote }} }
- { name: AFK_OIDC_SUBJECT_CLAIM, value: {{ .subjectClaim | quote }} }
- { name: AFK_OIDC_NAME_CLAIM, value: {{ .nameClaim | quote }} }
- { name: AFK_OIDC_EMAIL_CLAIM, value: {{ .emailClaim | quote }} }
- { name: AFK_OIDC_GROUPS_CLAIM, value: {{ .groupsClaim | quote }} }
- { name: AFK_OIDC_GROUPS_FORMAT, value: {{ .groupsFormat | quote }} }
- { name: AFK_OIDC_GROUPS_DELIMITER, value: {{ .groupsDelimiter | quote }} }
{{- if .own }}
# afk signs people in itself (own-sign-in.ts), with the provider's public
# app and PKCE, where the door has no OIDC policy and no client secret.
- { name: AFK_OIDC_OWN, value: "1" }
{{- end }}
{{- end }}
{{- with .Values.driver }}{{ if .host }}
# A staging hub takes the journey replays of the hub that delivers it
# (AFK-6584): a driver token signed by that hub's key, for this host alone,
# on the door's driver route. Production's values set no host.
- { name: AFK_ENVIRONMENT_DRIVER_KEY, value: {{ required "driver.key: the delivering hub's public key, which its deliverer hands install.sh" .key | quote }} }
- { name: AFK_ENVIRONMENT_HOST, value: {{ .host | quote }} }
# The replays alone: no Mac joins by that hub's code (environment-driver.ts).
- { name: AFK_ENVIRONMENT_STAGING, value: "1" }
{{- end }}{{ end }}
- { name: AFK_HUB_ADMINS, value: {{ toJson .Values.admins | quote }} }
# What a machine reaches the hub at: its runners, later in cells.
- { name: AFK_URL, value: "https://{{ .Values.hostnames.machines }}" }
{{- if (.Values.issuer | default dict).own }}
# afk's own issuer (AFK-2146): the door serves its documents live on the
# issuer hostname, and keyless accounts' tokens name it as their `iss`.
- { name: AFK_ISSUER, value: "https://{{ required "hostnames.issuer is required for issuer.own" .Values.hostnames.issuer }}{{ include "afk-hub.doorPort" . }}" }
{{- end }}
{{- with (.Values.seed | default dict) }}
{{- with .account }}
# The fixture seed's keyed Claude account (scripts/hub-seed.mts): its file is
# <slug>.token in the accounts Secret, at ~/.afk/accounts.
- { name: AFK_SEED_ACCOUNT, value: {{ . | quote }} }
{{- end }}
{{- with .scriptedAccount }}
{{- if not $.Values.seedFixture }}{{ fail "seed.scriptedAccount is for a fixture board's seed: a real board (seedFixture false) makes no scripted account" }}{{ end }}
# The fixture seed's scripted account (AFK-1369), the board's default where set.
- { name: AFK_SEED_SCRIPTED_ACCOUNT, value: {{ . | quote }} }
{{- end }}
{{- if .quiet }}
{{- if not $.Values.seedFixture }}{{ fail "seed.quiet is for a fixture board's seed: a real board (seedFixture false) is never seeded" }}{{ end }}
# A quiet seed (AFK-7342): no standing role on, nothing placed, nothing on Activity.
- { name: AFK_SEED_QUIET, value: "1" }
{{- end }}
{{- if .proofSession }}
{{- if not $.Values.seedFixture }}{{ fail "seed.proofSession is for a fixture board: a real board (seedFixture false) has no Proof session" }}{{ end }}
{{- if $.Values.realBoard }}{{ fail "seed.proofSession is for a fixture board: the real board (realBoard true) has no Proof session" }}{{ end }}
# Proof session (AFK-9601), the fixture identity a proof's steps answer as.
- { name: AFK_SEED_PROOF_SESSION, value: "1" }
{{- end }}
{{- with .fixtureAtlassianSite }}
{{- if not $.Values.seedFixture }}{{ fail "seed.fixtureAtlassianSite is for a fixture board: a real board (seedFixture false) has no fixture Atlassian site" }}{{ end }}
{{- if $.Values.realBoard }}{{ fail "seed.fixtureAtlassianSite is for a fixture board: the real board (realBoard true) has no fixture Atlassian site" }}{{ end }}
# The fixture Atlassian site (AFK-14488): the one site a proof's steps set a
# managed fixture product's publish use through.
- { name: AFK_FIXTURE_ATLASSIAN_SITE, value: {{ . | quote }} }
{{- end }}
{{- with (.bedrock | default dict) }}{{ if .accountId }}
# Its keyless Bedrock account at a fixed id (AFK-2146): the subject
# account:<id> the AWS bootstrap's trust pins.
- { name: AFK_SEED_BEDROCK_ACCOUNT_ID, value: {{ .accountId | quote }} }
- { name: AFK_SEED_BEDROCK_ROLE_ARN, value: {{ required "seed.bedrock.roleArn is required with seed.bedrock.accountId" .roleArn | quote }} }
- { name: AFK_SEED_BEDROCK_REGION, value: {{ required "seed.bedrock.region is required with seed.bedrock.accountId" .region | quote }} }
{{- end }}{{ end }}
{{- end }}
{{- with (.Values.releaseProof | default dict) }}{{ if .product }}
{{- if or (not $.Values.seedFixture) $.Values.realBoard }}{{ fail "releaseProof is a fixture board's: a real board (seedFixture false or realBoard true) proves nothing on itself" }}{{ end }}
{{- if not ($.Values.seed | default dict).account }}{{ fail "releaseProof.product needs seed.account, the keyed account its client's pool holds" }}{{ end }}
# Its release proof (AFK-1368, AFK-5519): a real Do on product {{ .product }} at each commit it runs.
- { name: AFK_RELEASE_PROOF, value: {{ .product | quote }} }
- { name: AFK_RELEASE_PROOF_QUIET_MIN, value: {{ .quietMinutes | default 20 | quote }} }
- { name: AFK_RELEASE_PROOF_PER_DAY, value: {{ .perDay | default 8 | quote }} }
{{- with .model }}
- { name: AFK_RELEASE_PROOF_MODEL, value: {{ . | quote }} }
{{- end }}
{{- with .monthlyLimitUsd }}
- { name: AFK_RELEASE_PROOF_LIMIT_USD, value: {{ . | quote }} }
{{- end }}
{{- end }}{{ end }}
{{- with (.Values.soakBuild | default dict) }}{{ if .product }}
{{- if or (not $.Values.seedFixture) $.Values.realBoard }}{{ fail "soakBuild is a fixture board's: a real board (seedFixture false or realBoard true) builds no release of its own" }}{{ end }}
# Its build of its own release in its cell, under the agent this release brought (AFK-12618).
- { name: AFK_SOAK_BUILD, value: {{ .product | quote }} }
- { name: AFK_SOAK_BUILD_QUIET_MIN, value: {{ .quietMinutes | default 10 | quote }} }
{{- end }}{{ end }}
{{- with (.Values.soakSetup | default dict) }}{{ if .product }}
{{- if or (not $.Values.seedFixture) $.Values.realBoard }}{{ fail "soakSetup is a fixture board's: a real board (seedFixture false or realBoard true) runs no setup of its own" }}{{ end }}
# Its run of afk's own setup in its cell, under the agent this release brought (AFK-14021).
- { name: AFK_SOAK_SETUP, value: {{ .product | quote }} }
{{- end }}{{ end }}
{{- if .Values.standIns }}
{{- if or (not .Values.seedFixture) .Values.realBoard }}{{ fail "standIns is a fixture board's: a real board (seedFixture false or realBoard true) serves no stand-in platform" }}{{ end }}
{{- if not .Values.fullCopy }}{{ fail "standIns is a full copy's: a delivered hub (fullCopy false), staging's included, serves no stand-in platform" }}{{ end }}
# Click ops' stand-ins (AFK-10899): the stand-in platform and identity
# provider, as a pinned copy serves them.
- { name: AFK_STAND_INS, value: "1" }
# Where a click op's device-code run reaches the stand-in (AFK-11432): the
# board's host on the door's own listener, 443, inside the cluster, where
# AFK_BOARD_ORIGIN names the port a person's browser is forwarded on.
- { name: AFK_STAND_IN_RUN_ORIGIN, value: "https://{{ .Values.hostnames.board }}" }
{{- if .Values.trust.caConfigMap }}
# The CA that signed the door's certificate, which the cell's gateway trusts
# for the stand-in's entry alone (AFK-11432), as no public one did.
- { name: AFK_STAND_IN_CA_FILE, value: /etc/afk-ca/ca.crt }
{{- end }}
{{- with dig "provider" "kubernetes" "envoyService" "name" "" .Values.door.envoyProxy }}
# The door's own Service, which the cell's gateway dials for the board's
# host (AFK-11432), since Envoy's resolver answers *.localhost with loopback.
- { name: AFK_STAND_IN_RUN_ADDRESS, value: "{{ . }}.envoy-gateway-system.svc.cluster.local" }
{{- end }}
{{- end }}
{{- with .Values.hostnames.join }}
# Where a new Mac fetches its setup and trades its join code (AFK-1931).
- { name: AFK_JOIN_URL, value: "https://{{ . }}{{ include "afk-hub.doorPort" $ }}" }
{{- end }}
- { name: AFK_DESIGN_HOST, value: "0.0.0.0" }
- { name: AFK_DESIGN_PORT, value: "2354" }
# The door's access log (AFK-4641), on a port of its own.
- { name: AFK_DOOR_LOG_PORT, value: {{ include "afk-hub.doorLogPort" . | quote }} }
# Its cells (AFK-811): the chart they run, and where they read secrets.
- { name: AFK_CELL_CHART_VERSION, value: {{ .Values.cells.chart.version | quote }} }
- { name: AFK_CELL_CHART_DIGEST, value: {{ .Values.cells.chart.digest | quote }} }
# The agent's image that chart names (AFK-4677); empty where it names none.
- { name: AFK_CELL_CHART_AGENT_IMAGE, value: {{ .Values.cells.chart.agentImage | default "" | quote }} }
{{- with .Values.release.target }}
# afk's release train (AFK-638): the product and helm target Install now
# promotes the hub's own release through.
- { name: AFK_RELEASE_TARGET, value: {{ . | quote }} }
{{- end }}
{{- with .Values.cells.sessions }}
{{- if .runner }}
- { name: AFK_CELL_RUNNER_IMAGE, value: {{ .runner | quote }} }
- { name: AFK_CELL_TOOLCHAIN, value: {{ .toolchain | toJson | quote }} }
{{- end }}
{{- if .builder }}
- { name: AFK_CELL_BUILDER_IMAGE, value: {{ .builder | quote }} }
{{- end }}
{{- end }}
- { name: AFK_CELLS_SCOPE, value: {{ .Values.cells.scope | quote }} }
{{- with ((.Values.throwaway | default dict).placement | default dict) }}
# Where throwaway and full copies' Jobs run (AFK-13695): { tree?, calls? },
# each { nodeSelector, tolerations? }; unset, AKS's pools.
- { name: AFK_THROWAWAY_PLACEMENT, value: {{ toJson . | quote }} }
{{- end }}
{{- with (.Values.cells.productSizes | default dict) }}
# Products whose own record needs bigger sessions (AFK-1051), per product slug:
# { do?, conversation? }, each { cpuRequestMillis, cpuLimitMillis, memoryBytes }.
- { name: AFK_PRODUCT_SESSION_SIZES, value: {{ toJson . | quote }} }
{{- end }}
- { name: AFK_CELLS_ISSUER, value: afk-hub-machines }
{{- $byDomain := list }}
{{- range .Values.cells.wildcards }}{{ if not .cellId }}{{ $byDomain = append $byDomain .domain }}{{ end }}{{ end }}
{{- with $byDomain }}
# The cells' wildcards named by domain alone (AFK-7716): each goes to the
# joined cell an Admin named that domain for at Add a cell.
- { name: AFK_CELL_WILDCARD_DOMAINS, value: {{ join "," . | quote }} }
{{- end }}
# What the vulnerability monitor scans of this chart (AFK-1196): its server
# reads no pods outside its own namespace, so it reads what the values pin.
- { name: AFK_HUB_IMAGES, value: {{ include "afk-hub.images" . | quote }} }
# And with it, on aws, what the bundle runs on EKS alone (AFK-3005).
- { name: AFK_HUB_CLOUD, value: {{ ternary "aws" "azure" (eq (include "afk-hub.aws" .) "true") | quote }} }
{{- if .Values.shells.image.digest }}
# People's shell pods (AFK-1124): the terminal on a hub.
- { name: AFK_SHELL_IMAGE, value: {{ include "afk-hub.image" (list . .Values.shells.image) | quote }} }
- { name: AFK_SHELL_NAMESPACE, value: {{ .Values.shells.namespace | quote }} }
- { name: AFK_SHELL_NODE_SELECTOR, value: {{ required "shells.nodeSelector is required: the hub's own node" (.Values.shells.nodeSelector | default nil) | toJson | quote }} }
{{- with .Values.shells.tolerations }}
- { name: AFK_SHELL_TOLERATIONS, value: {{ toJson . | quote }} }
{{- end }}
- { name: AFK_SHELL_IDLE_MS, value: {{ mul .Values.shells.idleMinutes 60000 | int64 | quote }} }
{{- if .Values.shells.kubeconfig }}
# The installation's contexts (AFK-4805): the ConfigMap a shell pod mounts,
# and the names request_command's description tells sessions of.
- { name: AFK_SHELL_KUBECONFIG, value: afk-shell-kubeconfig }
- { name: AFK_SHELL_CONTEXTS, value: {{ include "afk-hub.shellContexts" . | quote }} }
{{- end }}
{{- with (.Values.proxy | default dict).url }}
{{- if regexMatch "^([^:/]+://)?[^/]*@" . }}{{ fail "proxy.url carries a user or password, which a shell pod's environment never holds: name a proxy that takes no sign-in" }}{{ end }}
# The installation's proxy for shell pods (AFK-8593), which podSpec gives them
# as HTTPS_PROXY, HTTP_PROXY and NO_PROXY: past it go only the pod's own
# addresses and proxy.noProxy, since a shell pod reaches nothing of the cluster.
- { name: AFK_SHELL_PROXY, value: {{ . | quote }} }
- { name: AFK_SHELL_NO_PROXY, value: {{ join "," (concat (list "localhost" "127.0.0.1") ($.Values.proxy.noProxy | default list)) | quote }} }
{{- end }}
{{- if include "afk-hub.shellCaBundle" . }}
# The installation's CA for shell pods (AFK-8593): the ConfigMap templates/shells.yaml
# renders, by a name that never changes, so a re-render never leaves a running
# pod's mount behind.
- { name: AFK_SHELL_CA, value: afk-shell-ca }
{{- end }}
{{- end }}
# Where afk's server writes what its cells' egress gateways inject (AFK-1000):
# its own OpenBao, as a `gateway-writer` per client.
{{- if .Values.internalTls.enabled }}
- { name: AFK_CELLS_OPENBAO_ADDR, value: "https://openbao.openbao.svc:8200" }
- { name: AFK_CELLS_OPENBAO_CA_FILE, value: /etc/afk-internal-ca/ca.crt }
{{- else }}
- { name: AFK_CELLS_OPENBAO_ADDR, value: "http://openbao.openbao.svc:8200" }
{{- end }}
{{- if .Values.trust.caConfigMap }}
# The installation's own CA, besides the public ones (AFK-1427): its
# identity provider's keys are fetched over TLS it signed.
- { name: NODE_EXTRA_CA_CERTS, value: /etc/afk-ca/ca.crt }
{{- end }}
{{- if include "afk-hub.caBundle" . }}
# Where the installation's proxy or network inspects TLS with that CA (AFK-3816):
# git (GIT_SSL_CAINFO, as its curl reads no SSL_CERT_FILE) and OpenSSL's and
# Go's tools (SSL_CERT_FILE) trust the system's roots and the CA, gathered by
# the `ca-bundle` init container.
- { name: GIT_SSL_CAINFO, value: /etc/afk-ca-bundle/bundle.crt }
- { name: SSL_CERT_FILE, value: /etc/afk-ca-bundle/bundle.crt }
{{- end }}
{{- with (.Values.proxy | default dict).url }}
# The installation's proxy (AFK-2633), past which go the cluster's own names
# and its API server, by the address Kubernetes gives every container.
- { name: HTTPS_PROXY, value: {{ . | quote }} }
- { name: HTTP_PROXY, value: {{ . | quote }} }
- { name: https_proxy, value: {{ . | quote }} }
- { name: http_proxy, value: {{ . | quote }} }
{{- $no := join "," (concat (list "localhost" "127.0.0.1" ".svc" ".cluster.local" "$(KUBERNETES_SERVICE_HOST)") ($.Values.proxy.noProxy | default list)) }}
- { name: NO_PROXY, value: {{ $no | quote }} }
- { name: no_proxy, value: {{ $no | quote }} }
{{- end }}
{{- end -}}

{{/*
Whether afk's server gets a bundle of the system's roots and the
installation's CA (AFK-3816): wherever the installation names one, as its
proxy or its network may inspect TLS with it. Node takes the CA alone
(NODE_EXTRA_CA_CERTS); git and OpenSSL's and Go's tools need the bundle.
*/}}
{{- define "afk-hub.caBundle" -}}
{{- if .Values.trust.caConfigMap }}true{{ end -}}
{{- end -}}

{{- define "afk-hub.mounts" -}}
- { name: home, mountPath: /data }
- { name: pg, mountPath: /etc/afk-pg, readOnly: true }
{{- if (.Values.postgres.history | default dict).enabled }}
- { name: pg-history, mountPath: /etc/afk-pg-history, readOnly: true }
- { name: pg-history-client, mountPath: /etc/afk-pg-history-client, readOnly: true }
{{- end }}
{{- if .Values.internalTls.enabled }}
- { name: internal-ca, mountPath: /etc/afk-internal-ca, readOnly: true }
{{- end }}
{{- if .Values.trust.caConfigMap }}
- { name: ca, mountPath: /etc/afk-ca, readOnly: true }
{{- end }}
{{- if include "afk-hub.caBundle" . }}
- { name: ca-bundle, mountPath: /etc/afk-ca-bundle, readOnly: true }
{{- end }}
{{- if .Values.server.githubAppSecret }}
- { name: github-app, mountPath: /data/secrets/github-app.json, subPath: github-app.json, readOnly: true }
{{- end }}
{{- if .Values.server.claudeAccountsSecret }}
- { name: accounts, mountPath: /data/home/.afk/accounts, readOnly: true }
{{- end }}
{{- end -}}

{{/*
The parts the backup reader reads (AFK-5072): afk-pg's base backups where
this chart schedules them, and OpenBao's snapshots, which install.sh makes.
*/}}
{{- define "afk-hub.backupParts" -}}
{{- if .Values.backup.enabled }}afk-pg,{{ end }}openbao
{{- end -}}

{{/*
A platform pod's resources (AFK-2626): (list $ resources), as given, with its
memory request raised to its memory limit where it has one, so the kubelet
never evicts it for a session. CPU is left as given.
*/}}
{{- define "afk-hub.platformResources" -}}
{{- $r := deepCopy (index . 1 | default dict) }}
{{- if dig "limits" "memory" "" $r }}
{{- $_ := set $r "requests" (merge (dict "memory" $r.limits.memory) (deepCopy ($r.requests | default dict))) }}
{{- end }}
{{- toYaml $r }}
{{- end -}}
