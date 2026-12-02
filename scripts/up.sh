#!/usr/bin/env bash
# Builds the ITSM image, loads it into the local kind cluster, deploys PostgreSQL and the
# six services, and opens the portal at http://localhost:3002.
# Keep this running; Ctrl-C stops the port-forward (the app stays deployed).
set -euo pipefail
cd "$(dirname "$0")/.."

TAG=0.1.0
CLUSTER="${CLUSTER:-llm-local}"
CTX="kind-$CLUSTER"
PG_IMAGE=itsm-postgres:16   # local single-platform copy of postgres:16-alpine (kind load
                            # rejects multi-platform images pulled from Docker Hub)
K="kubectl --context $CTX -n itsm"

for t in docker kind kubectl openssl python3; do
  command -v "$t" >/dev/null || { echo "Missing $t"; exit 1; }
done
kind get clusters 2>/dev/null | grep -qx "$CLUSTER" || {
  echo "kind cluster '$CLUSTER' not found (create it with model-testing/local/setup-cluster.sh)"; exit 1; }

# Secrets: generated once into .secrets/ (mode 600, never committed).
mkdir -p .secrets && chmod 700 .secrets
gen() { [[ -s .secrets/$1 ]] || (umask 077; openssl rand -hex "${2:-24}" > ".secrets/$1"); }
gen db-password
gen internal-token 32
gen jwt-secret 32
if [[ ! -s .secrets/users.json ]]; then
  (umask 077; python3 - > .secrets/users.json <<'PY'
import json, secrets
users = [("alice", "Alice Employee", "user"), ("sara", "Sara Security", "security"), ("nadim", "Nadim Network", "network")]
print(json.dumps([{"username": u, "name": n, "role": r, "password": secrets.token_urlsafe(12)} for u, n, r in users], indent=2))
PY
  )
fi

# Trust the corporate TLS-inspection root (Netskope) inside the image, if this Mac has it.
mkdir -p certs
if security find-certificate -c "CertServiceCA" -p /Library/Keychains/System.keychain \
     > certs/corporate-root.crt 2>/dev/null && [[ -s certs/corporate-root.crt ]]; then
  echo ">> Including corporate root CA in the image"
else
  rm -f certs/corporate-root.crt
fi

echo ">> Building itsm:$TAG"
docker build -t "itsm:$TAG" .
docker image inspect "$PG_IMAGE" >/dev/null 2>&1 \
  || printf 'FROM postgres:16-alpine\nLABEL org.opencontainers.image.description="postgres:16-alpine for ITSM on kind"\n' \
     | docker build -t "$PG_IMAGE" -   # the LABEL makes it a new single-platform image

echo ">> Loading images into kind"
kind load docker-image "itsm:$TAG" "$PG_IMAGE" --name "$CLUSTER"

kubectl --context "$CTX" apply -f k8s/namespace.yaml
DB_PASSWORD="$(cat .secrets/db-password)"
$K create secret generic itsm-db --from-literal=POSTGRES_PASSWORD="$DB_PASSWORD" \
  --dry-run=client -o yaml | $K apply -f -
$K create secret generic itsm-secrets \
  --from-literal=DATABASE_URL="postgresql://itsm:$DB_PASSWORD@postgres:5432/itsm" \
  --from-literal=INTERNAL_TOKEN="$(cat .secrets/internal-token)" \
  --from-literal=JWT_SECRET="$(cat .secrets/jwt-secret)" \
  --from-file=SEED_USERS=.secrets/users.json \
  --dry-run=client -o yaml | $K apply -f -

echo ">> Applying manifests"
kubectl --context "$CTX" apply -k k8s
$K rollout restart deploy >/dev/null   # pick up a rebuilt image with the same tag
$K rollout status statefulset/postgres --timeout=5m
for d in workflow incident request change knowledge portal; do
  $K rollout status "deploy/$d" --timeout=5m
done

echo ">> Sign-in accounts (from .secrets/users.json):"
python3 -c 'import json
for u in json.load(open(".secrets/users.json")): print("   %-9s %-7s %s" % (u["role"], u["username"], u["password"]))'
echo ">> Open http://localhost:3002"
(sleep 2; open http://localhost:3002) &
exec $K port-forward svc/portal 3002:80
