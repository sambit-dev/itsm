#!/usr/bin/env bash
# Builds the ITSM image, loads it into the local kind cluster, installs/upgrades the Helm
# chart, and opens the portal at http://localhost:3002.
# Keep this running; Ctrl-C stops the port-forward (the app stays deployed).
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER="${CLUSTER:-llm-local}"
CTX="kind-$CLUSTER"
NS="${NAMESPACE:-itsm}"
RELEASE="${RELEASE:-itsm}"
VERSION="$(awk '/^appVersion:/ {gsub(/"/, "", $2); print $2}' charts/itsm/Chart.yaml)"
PG_IMAGE=itsm-postgres:16

for t in docker kind kubectl helm python3; do
  command -v "$t" >/dev/null || { echo "Missing $t"; exit 1; }
done
kind get clusters 2>/dev/null | grep -qx "$CLUSTER" || {
  echo "kind cluster '$CLUSTER' not found (create it with model-testing/local/setup-cluster.sh)"; exit 1; }

# Trust the corporate TLS-inspection root (Netskope) during the image build, if present.
mkdir -p certs
if security find-certificate -c "CertServiceCA" -p /Library/Keychains/System.keychain \
     > certs/corporate-root.crt 2>/dev/null && [[ -s certs/corporate-root.crt ]]; then
  echo ">> Including corporate root CA in the image build"
else
  rm -f certs/corporate-root.crt
fi

echo ">> Building itsm:$VERSION"
docker build --build-arg VERSION="$VERSION" -t "itsm:$VERSION" .
docker image inspect "$PG_IMAGE" >/dev/null 2>&1 \
  || printf 'FROM postgres:16-alpine\nLABEL org.opencontainers.image.description="postgres:16-alpine for ITSM on kind"\n' \
     | docker build -t "$PG_IMAGE" -   # the LABEL makes it a new single-platform image

echo ">> Loading images into kind"
kind load docker-image "itsm:$VERSION" "$PG_IMAGE" --name "$CLUSTER"

# Private values: existing account passwords (new default accounts get generated ones)
# and ITSM's LiteLLM virtual key for the AI assistant (model-testing/local/deploy-llmops.sh).
LOCAL_VALUES="$(mktemp)"; chmod 600 "$LOCAL_VALUES"
LLM_KEY_FILE="${LLM_KEY_FILE:-../model-testing/local/.secrets/litellm-key-itsm}"
[[ -s $LLM_KEY_FILE ]] || echo "!! $LLM_KEY_FILE missing: the AI assistant will have no key (run model-testing/local/deploy-llmops.sh)"
python3 - "$LOCAL_VALUES" "$LLM_KEY_FILE" <<'PY'
import json, os, re, sys
out, key_file = sys.argv[1], sys.argv[2]
defaults = []  # seedUsers from the chart's values.yaml (flow-style lines)
for line in open("charts/itsm/values.yaml"):
    m = re.match(r"\s*- \{ username: (\S+), name: ([^,]+), role: (\S+), password", line)
    if m:
        defaults.append({"username": m[1], "name": m[2].strip(), "role": m[3], "password": ""})
known = json.load(open(".secrets/users.json")) if os.path.exists(".secrets/users.json") else []
have = {u["username"] for u in known}
values = {"auth": {"seedUsers": known + [u for u in defaults if u["username"] not in have]}}
if os.path.exists(key_file):
    values["assistant"] = {"llm": {"apiKey": open(key_file).read().strip()}}
json.dump(values, open(out, "w"))
PY
EXTRA=(-f "$LOCAL_VALUES")

echo ">> helm upgrade --install $RELEASE (namespace $NS)"
helm upgrade --install "$RELEASE" charts/itsm --kube-context "$CTX" -n "$NS" --create-namespace \
  -f deploy/kind-values.yaml "${EXTRA[@]}" --set image.tag="$VERSION" --wait --timeout 10m
rm -f "$LOCAL_VALUES"
# Same tag, new build: restart so the pods run the image just loaded.
kubectl --context "$CTX" -n "$NS" rollout restart deploy -l app.kubernetes.io/instance="$RELEASE" >/dev/null
kubectl --context "$CTX" -n "$NS" rollout status deploy -l app.kubernetes.io/instance="$RELEASE" --timeout=5m >/dev/null

# Save the accounts locally (used by scripts/e2e.py).
mkdir -p .secrets && chmod 700 .secrets
(umask 077; kubectl --context "$CTX" -n "$NS" get secret "$RELEASE-secrets" -o jsonpath='{.data.SEED_USERS}' \
  | base64 -d | python3 -c 'import json, sys; print(json.dumps(json.load(sys.stdin), indent=2))' > .secrets/users.json)
echo ">> Accounts:"
python3 -c 'import json
for u in json.load(open(".secrets/users.json")): print("   %-9s %-7s %s" % (u["role"], u["username"], u["password"]))'

echo ">> Open http://localhost:3002"
[[ -n ${NO_OPEN:-} ]] || (sleep 2; open http://localhost:3002) &
exec kubectl --context "$CTX" -n "$NS" port-forward "svc/$RELEASE-portal" 3002:80
