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

{{- define "bettermost.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "bettermost.serverName" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "bettermost.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}

{{- define "bettermost.imagePullPolicy" -}}
{{- if .Values.image.pullPolicy }}
{{- .Values.image.pullPolicy }}
{{- else if has (default .Chart.AppVersion .Values.image.tag) (list "nightly" "latest") }}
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
{{- end }}
{{- end }}
