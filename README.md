# ITSM – IT Service Management

A small ServiceNow-style service desk: employees raise incidents, requests and changes; **every ticket is approved by the Security team and then implemented by the Network team**. Microservices on Kubernetes with PostgreSQL.

```
browser ──> portal (login, 3 portals, API gateway)                namespace: itsm
              │  adds caller identity + internal token
              ├─> incident ─┐
              ├─> request  ─┼─ create ticket ──> workflow engine ── status callbacks ──┐
              ├─> change   ─┘                      security approval → network implementation
              ├─> workflow  (queues, approve / reject / start / complete, timeline)
              └─> knowledge (articles, full-text search, suggestions while raising a ticket)
                         all ──> PostgreSQL StatefulSet (one schema per service)
```

| Service | Owns | Notes |
|---|---|---|
| `portal` | `portal.users` | Sign-in (scrypt hashes, signed session cookie), user / security / network portals, `/api/<service>/…` gateway. Internal endpoints are not exposed. |
| `incident` | `incident.*` | `INC…` numbers; priority from impact × urgency. |
| `request` | `request.*` | `REQ…`; catalogue item (firewall rule, VPN, port, Wi-Fi, DNS, VLAN), justification, needed-by. |
| `change` | `change.*` | `CHG…`; standard/normal/emergency, risk, plans, window. Emergency = P1. |
| `workflow` | `workflow.*` | Generic step engine; definitions stored in the DB. Default: *Security approval* → *Network implementation* → resolved. Rejection needs a reason. Requesters can cancel until Security acts. |
| `knowledge` | `knowledge.*` | `KB…` articles, weighted full-text search, “these articles may help” on the new-ticket form. Security/Network write. |

Ticket lifecycle: `pending_approval` → `pending_implementation` → `in_progress` → `resolved` (or `rejected` / `cancelled`).

## Portals
- **User** (`/portal/user`): raise a ticket, track your tickets with a progress tracker and timeline, comment, cancel, search knowledge.
- **Security** (`/portal/security`): approval queue with stats, approve / reject with a note, all tickets, write articles.
- **Network** (`/portal/network`): implementation queue (whole team / assigned to me), start work, mark implemented, all tickets, write articles.

Each account only gets its own team's portal. Demo accounts: `alice` (user), `sara` (security), `nadim` (network); passwords are generated into `.secrets/users.json`.

## Deploy

The same image runs everywhere; it is configured only through environment variables, runs as UID 10001 and works with a read-only root filesystem.

| Where | How |
|---|---|
| Any Kubernetes | Helm chart `charts/itsm` (or the packaged `dist/itsm-<version>.tgz`) |
| Local kind cluster | `make kind` (`scripts/up.sh`): build, load into kind, `helm upgrade --install`, open http://localhost:3002 |
| Any Docker / Podman host | `make compose` (`scripts/gen-env.sh` + `docker compose up -d --build`) |

### Helm
```bash
helm upgrade --install itsm charts/itsm -n itsm --create-namespace \
  --set image.repository=myregistry.azurecr.io/itsm
helm test itsm -n itsm          # every service answers /healthz
```
Key values (see `charts/itsm/values.yaml`):
- `image.repository` / `image.tag`, `imagePullSecrets`
- `services.<name>.replicaCount` / `resources` for portal, incident, request, change, workflow, knowledge
- `portal.service.type` (ClusterIP / NodePort / LoadBalancer), `ingress.*`, `portal.secureCookie` for HTTPS
- `postgresql.*` for the bundled database (StatefulSet + PVC), or `postgresql.enabled=false` with `externalDatabase.url` / `externalDatabase.existingSecret` (e.g. Azure Database for PostgreSQL)
- `auth.seedUsers`, `auth.existingSecret`. Passwords and keys left empty are generated once and kept across upgrades; the install notes show how to read them. The Secret is kept on uninstall because the database was initialised with it.

`deploy/kind-values.yaml` holds the local overrides; `deploy/aks-values.example.yaml` is a starting point for AKS (ACR image, ingress with TLS, managed-csi storage).

### Build and package
```bash
make image                                   # itsm:<appVersion>
make push REGISTRY=myregistry.azurecr.io     # linux/amd64 + linux/arm64, pushed
make package                                 # dist/: chart .tgz, image tarball, SHA256SUMS
```
For an offline cluster: `docker load -i itsm-image-<version>.tar.gz`, push it to the internal registry, then install `itsm-<version>.tgz`. Builds on this Mac include the corporate root CA (for pip behind the TLS proxy) when `certs/*.crt` is present; build in CI without it for images you hand to others.

### Test
```bash
python3 scripts/e2e.py http://localhost:3002                                   # kind (accounts from .secrets/users.json)
ITSM_USERS_FILE=.secrets/compose-users.json python3 scripts/e2e.py http://localhost:3002   # compose
```

### Operate
```bash
kubectl -n itsm get pods
kubectl -n itsm logs deploy/itsm-workflow -f
kubectl -n itsm exec -it itsm-postgresql-0 -- psql -U itsm itsm
kubectl -n itsm exec itsm-postgresql-0 -- pg_dump -U itsm -Fc itsm > backup.dump      # backup
helm uninstall itsm -n itsm      # keeps the database volume and the Secret
```
