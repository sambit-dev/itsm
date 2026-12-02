#!/usr/bin/env bash
# Runs the mock OIDC provider in the ITSM namespace (for scripts/e2e.py's SSO checks).
#   scripts/sso-test/mock-oidc.sh up     # deploy + port-forward 127.0.0.1:3005 (keeps running)
#   scripts/sso-test/mock-oidc.sh down   # remove it
set -euo pipefail
cd "$(dirname "$0")"
CTX="kind-${CLUSTER:-llm-local}"
NS="${NAMESPACE:-itsm}"
K="kubectl --context $CTX -n $NS"
IMAGE="itsm:$(awk '/^appVersion:/ {gsub(/"/, "", $2); print $2}' ../../charts/itsm/Chart.yaml)"

if [[ "${1:-up}" == "down" ]]; then
  $K delete pod/mock-oidc svc/mock-oidc configmap/mock-oidc --ignore-not-found
  exit 0
fi

$K create configmap mock-oidc --from-file=mock_oidc.py --dry-run=client -o yaml | $K apply -f -
$K apply -f - <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: mock-oidc
  labels: { app: mock-oidc }
spec:
  containers:
    - name: oidc
      image: $IMAGE
      imagePullPolicy: IfNotPresent
      workingDir: /mock
      command: ["uvicorn", "mock_oidc:app", "--host", "0.0.0.0", "--port", "8080"]
      env:
        - { name: ISSUER, value: "http://mock-oidc.$NS.svc.cluster.local:8080" }
        - { name: CLIENT_ID, value: itsm-test }
        - { name: CLIENT_SECRET, value: mock-client-secret }
      ports: [{ containerPort: 8080 }]
      readinessProbe: { httpGet: { path: /.well-known/openid-configuration, port: 8080 } }
      volumeMounts: [{ name: code, mountPath: /mock }]
  volumes:
    - name: code
      configMap: { name: mock-oidc }
---
apiVersion: v1
kind: Service
metadata:
  name: mock-oidc
spec:
  selector: { app: mock-oidc }
  ports: [{ port: 8080, targetPort: 8080 }]
EOF
$K wait --for=condition=Ready pod/mock-oidc --timeout=120s
exec $K port-forward pod/mock-oidc 3005:8080
