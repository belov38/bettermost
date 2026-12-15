{{/* Chart name, truncated to the 63-char DNS label limit. */}}
{{- define "bettermost.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Release-scoped base name. Components append -server / -s3. */}}
{{- define "bettermost.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 56 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 56 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 56 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "bettermost.serverName" -}}
{{- printf "%s-server" (include "bettermost.fullname" .) }}
{{- end }}

{{- define "bettermost.s3Name" -}}
{{- printf "%s-s3" (include "bettermost.fullname" .) }}
{{- end }}

{{- define "bettermost.livekitName" -}}
{{- printf "%s-livekit" (include "bettermost.fullname" . | trunc 54 | trimSuffix "-") }}
{{- end }}

{{- define "bettermost.livekitRedisName" -}}
{{- printf "%s-lk-redis" (include "bettermost.fullname" . | trunc 54 | trimSuffix "-") }}
{{- end }}

{{- define "bettermost.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" | quote }}
app.kubernetes.io/name: {{ include "bettermost.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
app.kubernetes.io/part-of: bettermost
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
{{- end }}

{{- define "bettermost.serverSelectorLabels" -}}
app.kubernetes.io/name: {{ include "bettermost.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/component: server
{{- end }}

{{- define "bettermost.s3SelectorLabels" -}}
app.kubernetes.io/name: {{ include "bettermost.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/component: s3
{{- end }}

{{- define "bettermost.livekitSelectorLabels" -}}
app.kubernetes.io/name: {{ include "bettermost.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/component: livekit
{{- end }}

{{- define "bettermost.livekitRedisSelectorLabels" -}}
app.kubernetes.io/name: {{ include "bettermost.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/component: livekit-redis
{{- end }}

{{- define "bettermost.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "bettermost.serverName" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "bettermost.imageTag" -}}
{{- default .Chart.AppVersion .Values.image.tag }}
{{- end }}

{{- define "bettermost.image" -}}
{{- printf "%s:%s" .Values.image.repository (include "bettermost.imageTag" .) }}
{{- end }}

{{/* The runner image of the same release: <image.repository>-runner:<server tag>. */}}
{{- define "bettermost.runnerImage" -}}
{{- default (printf "%s-runner:%s" .Values.image.repository (include "bettermost.imageTag" .)) .Values.agents.runnerImage }}
{{- end }}

{{- define "bettermost.imagePullPolicy" -}}
{{- if .Values.image.pullPolicy }}
{{- .Values.image.pullPolicy }}
{{- else if has (include "bettermost.imageTag" .) (list "nightly" "latest") }}
{{- "Always" }}
{{- else }}
{{- "IfNotPresent" }}
{{- end }}
{{- end }}

{{/* "true" when more than one server pod can run at once. */}}
{{- define "bettermost.multiReplica" -}}
{{- if or (gt (int .Values.server.replicas) 1) .Values.hpa.enabled }}true{{ end }}
{{- end }}

{{- define "bettermost.clusterEnabled" -}}
{{- if kindIs "bool" .Values.cluster.enabled }}
{{- .Values.cluster.enabled }}
{{- else }}
{{- eq (include "bettermost.multiReplica" .) "true" }}
{{- end }}
{{- end }}

{{- define "bettermost.s3SecretName" -}}
{{- if .Values.localS3.enabled }}
{{- default (include "bettermost.s3Name" .) .Values.localS3.existingSecret }}
{{- else }}
{{- .Values.s3.existingSecret }}
{{- end }}
{{- end }}

{{- define "bettermost.runnerWsEndpointUrl" -}}
{{- .Values.agents.runnerWsEndpointUrl | trim }}
{{- end }}

{{- define "bettermost.callsBuiltin" -}}
{{- if and .Values.calls.enabled (eq .Values.calls.livekit.mode "builtin") }}true{{ end }}
{{- end }}

{{- define "bettermost.livekitSecretName" -}}
{{- if eq (include "bettermost.callsBuiltin" .) "true" }}
{{- default (include "bettermost.livekitName" .) .Values.calls.livekit.existingSecret }}
{{- else }}
{{- .Values.calls.livekit.existingSecret }}
{{- end }}
{{- end }}

{{- define "bettermost.livekitPublicUrl" -}}
{{- $explicit := .Values.calls.livekit.publicUrl | trim }}
{{- if $explicit }}
{{- $explicit }}
{{- else if and (eq (include "bettermost.callsBuiltin" .) "true") .Values.calls.livekit.ingress.enabled .Values.calls.livekit.ingress.host }}
{{- if .Values.calls.livekit.ingress.tls.secretName }}wss://{{ .Values.calls.livekit.ingress.host }}{{ else }}ws://{{ .Values.calls.livekit.ingress.host }}{{ end }}
{{- end }}
{{- end }}

{{- define "bettermost.livekitPrivateUrl" -}}
{{- $explicit := .Values.calls.livekit.privateUrl | trim }}
{{- if $explicit }}
{{- $explicit }}
{{- else if eq (include "bettermost.callsBuiltin" .) "true" }}
{{- printf "http://%s.%s.svc.cluster.local:%d" (include "bettermost.livekitName" .) .Release.Namespace (int .Values.calls.livekit.port) }}
{{- end }}
{{- end }}

{{- define "bettermost.livekitWebhookUrl" -}}
{{- $explicit := .Values.calls.livekit.webhookUrl | trim }}
{{- if $explicit }}
{{- $explicit }}
{{- else }}
{{- printf "http://%s.%s.svc.cluster.local:%d/plugins/com.mattermost.calls/livekit-webhook" (include "bettermost.serverName" .) .Release.Namespace (int .Values.service.port) }}
{{- end }}
{{- end }}

{{- define "bettermost.livekitRedisBuiltin" -}}
{{- if and (eq (include "bettermost.callsBuiltin" .) "true") (not (.Values.calls.livekit.redis.externalAddress | trim)) }}
{{- if kindIs "bool" .Values.calls.livekit.redis.enabled }}
{{- if .Values.calls.livekit.redis.enabled }}true{{ end }}
{{- else if gt (int .Values.calls.livekit.replicas) 1 }}
{{- "true" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "bettermost.livekitRedisAddress" -}}
{{- $ext := .Values.calls.livekit.redis.externalAddress | trim }}
{{- if $ext }}
{{- $ext }}
{{- else if eq (include "bettermost.livekitRedisBuiltin" .) "true" }}
{{- printf "%s.%s.svc.cluster.local:6379" (include "bettermost.livekitRedisName" .) .Release.Namespace }}
{{- end }}
{{- end }}

{{/* Fails rendering early with a readable message when required values are missing. */}}
{{- define "bettermost.validate" -}}
{{- if not .Values.database.existingSecret }}
{{- fail "database.existingSecret is required: a Secret holding the PostgreSQL DSN (see README.md)" }}
{{- end }}
{{- if not .Values.localS3.enabled }}
{{- if not .Values.s3.endpoint }}
{{- fail "s3.endpoint is required when localS3.enabled is false" }}
{{- end }}
{{- if not .Values.s3.bucket }}
{{- fail "s3.bucket is required when localS3.enabled is false" }}
{{- end }}
{{- end }}
{{- if and (eq (include "bettermost.multiReplica" .) "true") (eq (toString .Values.cluster.enabled) "false") }}
{{- fail "cluster.enabled cannot be false with more than one server replica: pods would not share WebSocket events or cache invalidations" }}
{{- end }}
{{- if and (eq (include "bettermost.multiReplica" .) "true") (not .Values.database.configInDatabase) }}
{{- fail "database.configInDatabase must stay true with more than one server replica, or config changes would not reach every pod" }}
{{- end }}
{{- if .Values.agents.enabled }}
{{- $explicitWS := .Values.agents.runnerWsEndpointUrl | trim }}
{{- if $explicitWS }}
{{- if not (or (hasPrefix "wss://" $explicitWS) (hasPrefix "https://" $explicitWS)) }}
{{- fail "agents.runnerWsEndpointUrl must use wss:// or https:// (K8sProvisioner refuses plaintext non-loopback ws://)" }}
{{- end }}
{{- else if not (hasPrefix "https://" (.Values.siteUrl | trim)) }}
{{- fail "agents.enabled requires either an https:// siteUrl or an explicit wss:// agents.runnerWsEndpointUrl" }}
{{- end }}
{{- range $idx, $m := .Values.agents.extraReadOnlyMounts }}
{{- if not $m.name }}
{{- fail (printf "agents.extraReadOnlyMounts[%d].name is required" $idx) }}
{{- end }}
{{- if eq $m.name "workspace" }}
{{- fail (printf "agents.extraReadOnlyMounts[%d].name cannot be \"workspace\"" $idx) }}
{{- end }}
{{- if or (not $m.mountPath) (not (hasPrefix "/" $m.mountPath)) }}
{{- fail (printf "agents.extraReadOnlyMounts[%d].mountPath must be an absolute path" $idx) }}
{{- end }}
{{- if eq $m.source "configMap" }}
{{- if not $m.configMapName }}
{{- fail (printf "agents.extraReadOnlyMounts[%d].configMapName is required when source is \"configMap\"" $idx) }}
{{- end }}
{{- else if eq $m.source "pvc" }}
{{- if not $m.claimName }}
{{- fail (printf "agents.extraReadOnlyMounts[%d].claimName is required when source is \"pvc\"" $idx) }}
{{- end }}
{{- else }}
{{- fail (printf "agents.extraReadOnlyMounts[%d].source must be \"configMap\" or \"pvc\"" $idx) }}
{{- end }}
{{- end }}
{{- end }}
{{- if .Values.calls.enabled }}
{{- if not (has .Values.calls.livekit.mode (list "builtin" "external")) }}
{{- fail "calls.livekit.mode must be either \"builtin\" or \"external\"" }}
{{- end }}
{{- $lkPub := include "bettermost.livekitPublicUrl" . | trim }}
{{- if not $lkPub }}
{{- fail "calls.enabled requires calls.livekit.publicUrl (or calls.livekit.ingress.enabled + host when mode is builtin)" }}
{{- end }}
{{- if not (or (hasPrefix "wss://" $lkPub) (hasPrefix "ws://" $lkPub)) }}
{{- fail "calls.livekit.publicUrl must start with wss:// or ws://" }}
{{- end }}
{{- if and (eq .Values.calls.livekit.mode "external") (not .Values.calls.livekit.existingSecret) }}
{{- fail "calls.livekit.existingSecret is required when calls.livekit.mode is external" }}
{{- end }}
{{- if and (eq .Values.calls.livekit.mode "builtin") (not .Values.calls.livekit.hostNetwork) }}
{{- fail "calls.livekit.hostNetwork must be true in builtin mode so clients can reach RTC media ports 7881/7882 directly on node IPs (use calls.livekit.mode=external otherwise)" }}
{{- end }}
{{- if and (eq .Values.calls.livekit.mode "builtin") (gt (int .Values.calls.livekit.replicas) 1) (not (include "bettermost.livekitRedisAddress" .)) }}
{{- fail "calls.livekit.replicas > 1 requires Redis (keep calls.livekit.redis.enabled unset/true or set calls.livekit.redis.externalAddress)" }}
{{- end }}
{{- if and (eq .Values.calls.livekit.mode "builtin") .Values.calls.livekit.ingress.enabled (not .Values.calls.livekit.ingress.host) }}
{{- fail "calls.livekit.ingress.host is required when calls.livekit.ingress.enabled is true" }}
{{- end }}
{{- end }}
{{- end }}
