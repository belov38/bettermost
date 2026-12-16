#!/usr/bin/env bash
# Lints and renders the chart across the value matrices in ci/ and asserts the
# properties that make it portable and HA-safe. Needs `helm` and `grep`; also
# validates against Kubernetes schemas when `kubeconform` is installed.
#
#   deploy/charts/bettermost/tests/verify.sh
set -euo pipefail

CHART="$(cd "$(dirname "$0")/.." && pwd)"
NS=chat
fails=0

render() { # values-file [extra helm args...]
	local values="$1"
	shift
	helm template rel "$CHART" --namespace "$NS" -f "$CHART/ci/$values" "$@"
}

only() { # values-file template [extra helm args...]
	local values="$1" tpl="$2"
	shift 2
	render "$values" --show-only "templates/$tpl" "$@"
}

ok() { echo "  ok   $*"; }
bad() {
	echo "  FAIL $*"
	fails=$((fails + 1))
}

has() { # description haystack needle
	if grep -qF -- "$3" <<<"$2"; then ok "$1"; else bad "$1 (missing: $3)"; fi
}

lacks() { # description haystack needle
	if grep -qF -- "$3" <<<"$2"; then bad "$1 (unexpected: $3)"; else ok "$1"; fi
}

renders_nothing() { # description values-file template [extra helm args...]
	local desc="$1"
	shift
	if only "$@" >/dev/null 2>&1; then bad "$desc"; else ok "$desc"; fi
}

fails_with() { # description expected-message values-file [extra helm args...]
	local desc="$1" msg="$2" values="$3"
	shift 3
	local out
	if out="$(render "$values" "$@" 2>&1)"; then
		bad "$desc (rendered successfully)"
	elif grep -qF -- "$msg" <<<"$out"; then
		ok "$desc"
	else
		bad "$desc (wrong error: $out)"
	fi
}

env_value() { # rendered-deployment env-name -> prints the line after `- name: <env>`
	grep -A1 -- "- name: $2\$" <<<"$1" | tail -n1 | sed -E 's/^ *//'
}

echo "== helm lint"
for values in "$CHART"/ci/*-values.yaml; do
	if helm lint "$CHART" --namespace "$NS" -f "$values" >/dev/null; then
		ok "lint $(basename "$values")"
	else
		bad "lint $(basename "$values")"
	fi
done

echo "== quickstart (1 pod, built-in versitygw)"
server="$(only quickstart-values.yaml server-deployment.yaml)"
has "server has 1 replica" "$server" "replicas: 1"
has "server rolls with maxUnavailable 0" "$server" "maxUnavailable: 0"
has "server rolls with maxSurge 1" "$server" "maxSurge: 1"
lacks "server pod mounts no PVC" "$server" "persistentVolumeClaim"
has "plugins on emptyDir" "$server" "emptyDir:"
has "plugins mounted" "$server" "mountPath: /mattermost/plugins"
has "client plugins mounted" "$server" "mountPath: /mattermost/client/plugins"
has "readiness probe" "$server" "path: /api/v4/system/ping?readiness=true"
has "liveness probe" "$server" "path: /api/v4/system/ping"
has "termination grace 45s" "$server" "terminationGracePeriodSeconds: 45"
has "POD_NAME from metadata.name" "$server" "fieldPath: metadata.name"
[[ "$(env_value "$server" MM_SERVICESETTINGS_DRAINDELAYSECONDS)" == 'value: "5"' ]] && ok "drain delay 5" || bad "drain delay 5"
[[ "$(env_value "$server" MM_SERVICESETTINGS_GRACEFULSHUTDOWNTIMEOUTSECONDS)" == 'value: "25"' ]] && ok "graceful timeout 25" || bad "graceful timeout 25"
[[ "$(env_value "$server" MM_LOGSETTINGS_ENABLECONSOLE)" == 'value: "true"' ]] && ok "console logging on" || bad "console logging on"
[[ "$(env_value "$server" MM_LOGSETTINGS_ENABLEFILE)" == 'value: "false"' ]] && ok "file logging off" || bad "file logging off"
[[ "$(env_value "$server" MM_CLUSTERSETTINGS_ENABLE)" == 'value: "false"' ]] && ok "cluster off for 1 replica" || bad "cluster off for 1 replica"
[[ "$(env_value "$server" MM_FILESETTINGS_DRIVERNAME)" == 'value: "amazons3"' ]] && ok "S3 file driver" || bad "S3 file driver"
[[ "$(env_value "$server" MM_FILESETTINGS_AMAZONS3ENDPOINT)" == "value: \"rel-bettermost-s3.$NS.svc.cluster.local:7070\"" ]] && ok "versitygw endpoint" || bad "versitygw endpoint: $(env_value "$server" MM_FILESETTINGS_AMAZONS3ENDPOINT)"
has "DB-backed config from secret" "$server" "- name: MM_CONFIG"
has "soft topology spread" "$server" "whenUnsatisfiable: ScheduleAnyway"
has "soft anti-affinity" "$server" "preferredDuringSchedulingIgnoredDuringExecution"
lacks "no hard anti-affinity" "$server" "requiredDuringSchedulingIgnoredDuringExecution"
lacks "no hardcoded storage class" "$(render quickstart-values.yaml)" "storageClassName"
lacks "no hardcoded ingress class" "$(render quickstart-values.yaml)" "ingressClassName"
renders_nothing "no PDB for 1 replica" quickstart-values.yaml pdb.yaml
renders_nothing "no HPA by default" quickstart-values.yaml hpa.yaml
renders_nothing "no Ingress by default" quickstart-values.yaml ingress.yaml
renders_nothing "no agents RBAC by default" quickstart-values.yaml agents-rbac.yaml
s3="$(only quickstart-values.yaml s3-deployment.yaml)"
has "versitygw single replica" "$s3" "replicas: 1"
has "versitygw Recreate" "$s3" "type: Recreate"
has "versitygw posix backend" "$s3" "- posix"
has "versitygw bucket init" "$s3" "mkdir -p /data/bettermost"
has "versitygw uses PVC" "$s3" "claimName: rel-bettermost-s3"
pvc="$(only quickstart-values.yaml s3-pvc.yaml)"
has "versitygw PVC is RWO" "$pvc" "ReadWriteOnce"
has "versitygw PVC kept on uninstall" "$pvc" 'helm.sh/resource-policy: keep'
s3secret="$(only quickstart-values.yaml s3-secret.yaml)"
has "generated S3 credentials secret" "$s3secret" "accessKeyId:"

echo "== storage class / ingress class are configurable"
has "storage class override" "$(only quickstart-values.yaml s3-pvc.yaml --set localS3.persistence.storageClass=fast)" "storageClassName: fast"

echo "== cloud HA (3 pods, external S3, PgBouncer)"
server="$(only ha-cloud-values.yaml server-deployment.yaml)"
lacks "HPA owns the replica count" "$server" "replicas:"
has "server has 3 replicas without HPA" "$(only ha-cloud-values.yaml server-deployment.yaml --set hpa.enabled=false)" "replicas: 3"
[[ "$(env_value "$server" MM_CLUSTERSETTINGS_ENABLE)" == 'value: "true"' ]] && ok "cluster auto-on for 3 replicas" || bad "cluster auto-on for 3 replicas"
has "cluster name" "$server" "- name: MM_CLUSTERSETTINGS_CLUSTERNAME"
has "listener DSN from secret" "$server" "name: bettermost-db-direct"
[[ "$(env_value "$server" MM_FILESETTINGS_AMAZONS3ENDPOINT)" == 'value: "s3.amazonaws.com"' ]] && ok "external S3 endpoint" || bad "external S3 endpoint"
[[ "$(env_value "$server" MM_FILESETTINGS_AMAZONS3SSL)" == 'value: "true"' ]] && ok "external S3 SSL" || bad "external S3 SSL"
has "external S3 secret" "$server" "name: bettermost-s3"
renders_nothing "no versitygw with external S3" ha-cloud-values.yaml s3-deployment.yaml
has "PDB minAvailable 1" "$(only ha-cloud-values.yaml pdb.yaml)" "minAvailable: 1"
has "HPA rendered" "$(only ha-cloud-values.yaml hpa.yaml)" "maxReplicas: 6"
ingress="$(only ha-cloud-values.yaml ingress.yaml)"
has "ingress class from values" "$ingress" "ingressClassName: nginx"
has "ingress host from values" "$ingress" 'host: "chat.example.com"'
cfg_on="$(only quickstart-values.yaml server-deployment.yaml --set cluster.enabled=true)"
[[ "$(env_value "$cfg_on" MM_CLUSTERSETTINGS_ENABLE)" == 'value: "true"' ]] && ok "cluster can be forced on" || bad "cluster can be forced on"
has "PDB can be forced on" "$(only quickstart-values.yaml pdb.yaml --set pdb.enabled=true)" "minAvailable: 1"

echo "== AI Agents"
server="$(only agents-values.yaml server-deployment.yaml)"
lacks "no plaintext ws:// runner endpoint by default" "$server" "ws://"
lacks "omits explicit runner WS URL when derived from https siteUrl" "$server" "MM_HARNESSSETTINGS_RUNNERWSENDPOINTURL"
[[ "$(env_value "$server" MM_SERVICESETTINGS_SITEURL)" == 'value: "https://chat.example.com"' ]] && ok "https siteUrl for runner derivation" || bad "https siteUrl for runner derivation"
server_wss="$(only agents-values.yaml server-deployment.yaml --set agents.runnerWsEndpointUrl=wss://runners.example.com/api/v4/harness/runner/ws)"
[[ "$(env_value "$server_wss" MM_HARNESSSETTINGS_RUNNERWSENDPOINTURL)" == 'value: "wss://runners.example.com/api/v4/harness/runner/ws"' ]] && ok "explicit wss runner URL" || bad "explicit wss runner URL"
[[ "$(env_value "$server" MM_HARNESSSETTINGS_K8S_NAMESPACE)" == 'value: "bettermost-runners"' ]] && ok "runners namespace" || bad "runners namespace"
[[ "$(env_value "$server" MM_HARNESSSETTINGS_K8S_RUNNERIMAGE)" == 'value: "ghcr.io/belov38/bettermost-runner:latest"' ]] && ok "runner image follows server image" || bad "runner image follows server image"
server_mirror="$(only agents-values.yaml server-deployment.yaml --set image.repository=mirror.example.com/bettermost)"
[[ "$(env_value "$server_mirror" MM_HARNESSSETTINGS_RUNNERIMAGE)" == 'value: "ghcr.io/belov38/bettermost-runner:latest"' ]] && ok "server mirror does not move the runner" || bad "server mirror does not move the runner"
server_tag="$(only agents-values.yaml server-deployment.yaml --set image.tag=v9.9.9)"
[[ "$(env_value "$server_tag" MM_HARNESSSETTINGS_RUNNERIMAGE)" == 'value: "ghcr.io/belov38/bettermost-runner:v9.9.9"' ]] && ok "runner image uses server tag" || bad "runner image uses server tag"
server_ri="$(only agents-values.yaml server-deployment.yaml --set agents.runnerImage=registry.example.com/runner:1)"
[[ "$(env_value "$server_ri" MM_HARNESSSETTINGS_K8S_RUNNERIMAGE)" == 'value: "registry.example.com/runner:1"' ]] && ok "explicit runner image" || bad "explicit runner image"
rbac="$(only agents-values.yaml agents-rbac.yaml)"
has "RoleBinding in runners namespace" "$rbac" "namespace: bettermost-runners"
has "binds server ServiceAccount" "$rbac" "name: rel-bettermost-server"
lacks "no secret list/watch" "$rbac" '"list"'
has "runner NetworkPolicy allows DNS" "$rbac" "port: 53"
has "runner NetworkPolicy allows public HTTPS" "$rbac" "port: 443"
has "runner NetworkPolicy blocks metadata CIDR" "$rbac" "169.254.0.0/16"
has "runner NetworkPolicy allows server port" "$rbac" "port: 8065"
server_off="$(only quickstart-values.yaml server-deployment.yaml)"
lacks "harness off when agents disabled" "$server_off" "MM_HARNESSSETTINGS_K8S_ENABLE"
lacks "omits extra mounts env when unset" "$server" "MM_HARNESSSETTINGS_K8S_EXTRAREADONLYMOUNTS"
lacks "omits extra path env when unset" "$server" "MM_HARNESSSETTINGS_K8S_EXTRAPATH"
renders_nothing "no extra agent ConfigMaps by default" agents-values.yaml agents-configmaps.yaml
server_ro="$(only agents-values.yaml server-deployment.yaml \
	--set 'agents.extraReadOnlyMounts[0].name=shared-skills' \
	--set 'agents.extraReadOnlyMounts[0].source=configMap' \
	--set 'agents.extraReadOnlyMounts[0].configMapName=bettermost-shared-skills' \
	--set 'agents.extraReadOnlyMounts[0].mountPath=/etc/codex/skills/company' \
	--set 'agents.extraPath=/opt/shared/bin')"
has "extra read-only mounts env serialized" "$server_ro" "MM_HARNESSSETTINGS_K8S_EXTRAREADONLYMOUNTS"
has "extra read-only mounts env contains configMapName" "$server_ro" "bettermost-shared-skills"
[[ "$(env_value "$server_ro" MM_HARNESSSETTINGS_K8S_EXTRAPATH)" == 'value: "/opt/shared/bin"' ]] && ok "extra path env wired" || bad "extra path env wired"
lacks "omits shared env when unset" "$server" "MM_HARNESSSETTINGS_SHAREDENV"
lacks "omits secret templates when unset" "$server" "MM_HARNESSSETTINGS_SECRETTEMPLATES"
server_tpl="$(only agents-values.yaml server-deployment.yaml \
	--set 'agents.sharedEnv.TOOL_SERVER_A_URL=tcp://server-a.internal/base' \
	--set 'agents.secretTemplates[0].Key=TOOL_SERVER_A_USER' \
	--set 'agents.secretTemplates[0].Label=Login')"
[[ "$(env_value "$server_tpl" MM_HARNESSSETTINGS_SHAREDENV)" == 'value: "{\"TOOL_SERVER_A_URL\":\"tcp://server-a.internal/base\"}"' ]] && ok "shared env serialized as JSON" || bad "shared env serialized as JSON"
[[ "$(env_value "$server_tpl" MM_HARNESSSETTINGS_SECRETTEMPLATES)" == 'value: "[{\"Key\":\"TOOL_SERVER_A_USER\",\"Label\":\"Login\"}]"' ]] && ok "secret templates serialized as JSON" || bad "secret templates serialized as JSON"
server_dollar="$(only agents-values.yaml server-deployment.yaml \
	--set 'agents.sharedEnv.TOOL_PASS=a$(HOME)b')"
[[ "$(env_value "$server_dollar" MM_HARNESSSETTINGS_SHAREDENV)" == 'value: "{\"TOOL_PASS\":\"a$$(HOME)b\"}"' ]] && ok "shared env escapes dollar signs for Kubernetes" || bad "shared env escapes dollar signs for Kubernetes"
agent_cms="$(only agents-values.yaml agents-configmaps.yaml \
	--set 'agents.extraConfigMaps.bettermost-shared-skills.data.skill\.md=hello')"
has "extra agent ConfigMap rendered in runners namespace" "$agent_cms" "namespace: bettermost-runners"
has "extra agent ConfigMap name" "$agent_cms" "name: bettermost-shared-skills"
has "extra agent ConfigMap data" "$agent_cms" "skill.md: hello"

echo "== Calls (built-in HA LiveKit + Redis)"
server="$(only calls-builtin-ha-values.yaml server-deployment.yaml)"
[[ "$(env_value "$server" MM_PLUGINSETTINGS_ENABLEUPLOADS)" == 'value: "true"' ]] && ok "plugin uploads enabled" || bad "plugin uploads enabled"
[[ "$(env_value "$server" MM_CALLS_LIVE_KIT_URL)" == 'value: "wss://lk.example.com"' ]] && ok "derived wss LiveKit public URL" || bad "derived wss LiveKit public URL: $(env_value "$server" MM_CALLS_LIVE_KIT_URL)"
[[ "$(env_value "$server" MM_CALLS_LIVE_KIT_PRIVATE_URL)" == "value: \"http://rel-bettermost-livekit.$NS.svc.cluster.local:7880\"" ]] && ok "in-cluster LiveKit private URL" || bad "in-cluster LiveKit private URL"
has "Calls API key from secret" "$server" "- name: MM_CALLS_LIVE_KIT_API_KEY"
has "Calls API secret from secret" "$server" "- name: MM_CALLS_LIVE_KIT_API_SECRET"
[[ "$(env_value "$server" MM_CALLS_DEFAULT_ENABLED)" == 'value: "true"' ]] && ok "Calls defaultEnabled true" || bad "Calls defaultEnabled true"
lk_dep="$(only calls-builtin-ha-values.yaml livekit-deployment.yaml)"
has "LiveKit has 2 replicas" "$lk_dep" "replicas: 2"
has "LiveKit uses hostNetwork" "$lk_dep" "hostNetwork: true"
has "LiveKit uses ClusterFirstWithHostNet" "$lk_dep" "dnsPolicy: ClusterFirstWithHostNet"
has "LiveKit rolls with maxSurge 0" "$lk_dep" "maxSurge: 0"
has "LiveKit spreads across hosts" "$lk_dep" "requiredDuringSchedulingIgnoredDuringExecution"
has "LiveKit injects LIVEKIT_KEYS" "$lk_dep" 'value: "$(LIVEKIT_API_KEY): $(LIVEKIT_API_SECRET)"'
has "LiveKit injects LIVEKIT_WEBHOOK_API_KEY" "$lk_dep" 'value: "$(LIVEKIT_API_KEY)"'
has "LiveKit disables SA token mount" "$lk_dep" "automountServiceAccountToken: false"
has "LiveKit runs non-root" "$lk_dep" "runAsNonRoot: true"
lk_cm="$(only calls-builtin-ha-values.yaml livekit-configmap.yaml)"
lacks "LiveKit ConfigMap omits static webhook api_key" "$lk_cm" "api_key:"
has "LiveKit webhook points at internal server service" "$lk_cm" "http://rel-bettermost-server.$NS.svc.cluster.local:8065/plugins/com.mattermost.calls/livekit-webhook"
has "LiveKit points at built-in Redis" "$lk_cm" "address: \"rel-bettermost-lk-redis.$NS.svc.cluster.local:6379\""
lk_sec="$(only calls-builtin-ha-values.yaml livekit-secret.yaml)"
has "generated LiveKit secret kept on uninstall" "$lk_sec" 'helm.sh/resource-policy: keep'
lk_redis="$(only calls-builtin-ha-values.yaml livekit-redis.yaml)"
has "built-in LiveKit Redis rendered for 2 replicas" "$lk_redis" "kind: Deployment"
has "LiveKit Redis disables SA token mount" "$lk_redis" "automountServiceAccountToken: false"
has "LiveKit Redis runs non-root" "$lk_redis" "runAsNonRoot: true"
lk_ing="$(only calls-builtin-ha-values.yaml livekit-ingress.yaml)"
has "LiveKit ingress host" "$lk_ing" 'host: "lk.example.com"'
qs_full="$(render quickstart-values.yaml)"
lacks "no LiveKit resources when calls disabled" "$qs_full" "component: livekit"
one_lk_full="$(render calls-builtin-ha-values.yaml --set calls.livekit.replicas=1)"
has "1-replica builtin LiveKit renders" "$one_lk_full" "name: rel-bettermost-livekit"
lacks "no LiveKit Redis for 1 LiveKit replica" "$one_lk_full" "rel-bettermost-lk-redis"

echo "== Calls (external LiveKit)"
ext_full="$(render calls-external-values.yaml)"
server_ext="$(only calls-external-values.yaml server-deployment.yaml)"
[[ "$(env_value "$server_ext" MM_CALLS_LIVE_KIT_URL)" == 'value: "wss://lk.example.com"' ]] && ok "external LiveKit public URL" || bad "external LiveKit public URL"
lacks "no builtin private URL for external LiveKit" "$server_ext" "MM_CALLS_LIVE_KIT_PRIVATE_URL"
has "external LiveKit secret ref" "$server_ext" "name: external-livekit-keys"
lacks "no built-in LiveKit Deployment in external mode" "$ext_full" "component: livekit"
lacks "no built-in LiveKit Secret in external mode" "$ext_full" "name: rel-bettermost-livekit"
lacks "no built-in LiveKit Redis in external mode" "$ext_full" "rel-bettermost-lk-redis"

echo "== LiveKit resource names stay <= 63 chars with 56-char fullnameOverride"
long_name="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
long_lk="$(only calls-builtin-ha-values.yaml livekit-service.yaml --set fullnameOverride="$long_name")"
long_lk_name="$(awk '/^  name: /{print $2; exit}' <<<"$long_lk")"
(( ${#long_lk_name} <= 63 )) && ok "livekit service name <= 63 chars (${#long_lk_name})" || bad "livekit service name > 63 chars: $long_lk_name"
long_redis="$(only calls-builtin-ha-values.yaml livekit-redis.yaml --set fullnameOverride="$long_name")"
long_redis_name="$(awk '/^  name: /{print $2; exit}' <<<"$long_redis")"
(( ${#long_redis_name} <= 63 )) && ok "livekit redis name <= 63 chars (${#long_redis_name})" || bad "livekit redis name > 63 chars: $long_redis_name"

echo "== label quoting for numeric nameOverride"
numeric_server="$(only quickstart-values.yaml server-deployment.yaml --set-string nameOverride=123)"
has "numeric nameOverride is quoted string" "$numeric_server" 'app.kubernetes.io/name: "123"'

echo "== required values fail fast"
fails_with "database secret required" "database.existingSecret is required" quickstart-values.yaml --set database.existingSecret=
fails_with "external S3 needs bucket" "s3.bucket is required" ha-cloud-values.yaml --set s3.bucket=
fails_with "external S3 needs endpoint" "s3.endpoint is required" ha-cloud-values.yaml --set s3.endpoint=
fails_with "cluster cannot be off with replicas" "cluster.enabled cannot be false" agents-values.yaml --set cluster.enabled=false
fails_with "ingress needs host" "ingress.host is required" quickstart-values.yaml --set ingress.enabled=true
fails_with "agents caps secret templates size" "must stay under 32 KiB as JSON" agents-values.yaml --set "agents.secretTemplates[0].Key=A" --set "agents.secretTemplates[0].Label=x" --set "agents.secretTemplates[0].Description=$(printf '%33000s' '' | tr ' ' x)"
fails_with "agents refuses plaintext ws://" "must use wss:// or https://" agents-values.yaml --set agents.runnerWsEndpointUrl=ws://plain.local:8065/ws
fails_with "agents requires https siteUrl or explicit wss" "requires either an https:// siteUrl" agents-values.yaml --set siteUrl=http://insecure.local
fails_with "agents extra mounts rejects invalid source" 'source must be "configMap" or "pvc"' agents-values.yaml \
	--set 'agents.extraReadOnlyMounts[0].name=bad' \
	--set 'agents.extraReadOnlyMounts[0].source=hostPath' \
	--set 'agents.extraReadOnlyMounts[0].mountPath=/opt/shared'
fails_with "agents extra mounts rejects workspace name" 'cannot be "workspace"' agents-values.yaml \
	--set 'agents.extraReadOnlyMounts[0].name=workspace' \
	--set 'agents.extraReadOnlyMounts[0].source=configMap' \
	--set 'agents.extraReadOnlyMounts[0].configMapName=cm' \
	--set 'agents.extraReadOnlyMounts[0].mountPath=/opt/shared'
fails_with "agents extra mounts requires configMapName" 'configMapName is required' agents-values.yaml \
	--set 'agents.extraReadOnlyMounts[0].name=skills' \
	--set 'agents.extraReadOnlyMounts[0].source=configMap' \
	--set 'agents.extraReadOnlyMounts[0].mountPath=/opt/shared'
fails_with "agents extra mounts requires claimName" 'claimName is required' agents-values.yaml \
	--set 'agents.extraReadOnlyMounts[0].name=tools' \
	--set 'agents.extraReadOnlyMounts[0].source=pvc' \
	--set 'agents.extraReadOnlyMounts[0].mountPath=/opt/shared'
fails_with "calls requires publicUrl or ingress host" "calls.enabled requires calls.livekit.publicUrl" quickstart-values.yaml --set calls.enabled=true
fails_with "calls validates mode" 'calls.livekit.mode must be either "builtin" or "external"' calls-external-values.yaml --set calls.livekit.mode=invalid
fails_with "calls external requires existingSecret" "calls.livekit.existingSecret is required" calls-external-values.yaml --set calls.livekit.existingSecret=
fails_with "calls multi-replica builtin requires Redis" "calls.livekit.replicas > 1 requires Redis" calls-builtin-ha-values.yaml --set calls.livekit.redis.enabled=false
fails_with "calls builtin requires hostNetwork" "calls.livekit.hostNetwork must be true" calls-builtin-ha-values.yaml --set calls.livekit.hostNetwork=false
fails_with "calls publicUrl must be ws/wss" "calls.livekit.publicUrl must start with wss:// or ws://" calls-external-values.yaml --set calls.livekit.publicUrl=https://lk.example.com

if command -v kubeconform >/dev/null; then
	echo "== kubeconform"
	for values in "$CHART"/ci/*-values.yaml; do
		if helm template rel "$CHART" --namespace "$NS" -f "$values" | kubeconform -strict -summary >/dev/null; then
			ok "schema $(basename "$values")"
		else
			bad "schema $(basename "$values")"
		fi
	done
fi

if ((fails > 0)); then
	echo "$fails check(s) failed"
	exit 1
fi
echo "all checks passed"
