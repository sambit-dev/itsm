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

## Run locally (kind)
Needs the `llm-local` kind cluster from the model-testing repo (`local/setup-cluster.sh`).
```bash
./scripts/up.sh                 # build, load into kind, deploy, open http://localhost:3002
python3 scripts/e2e.py          # end-to-end test through the gateway (creates "[e2e]" tickets)
```
`up.sh` generates secrets once into `.secrets/` (mode 600, gitignored), bakes the corporate root CA into the image if the Mac has it, and builds `itsm-postgres:16` locally because `kind load` rejects multi-platform images pulled from Docker Hub.

```bash
kubectl --context kind-llm-local -n itsm get pods
kubectl --context kind-llm-local -n itsm logs deploy/workflow -f
kubectl --context kind-llm-local -n itsm exec -it postgres-0 -- psql -U itsm itsm
kubectl --context kind-llm-local delete namespace itsm      # remove everything, including the data
```

## On AKS
Push the image to ACR and set `newName` in `k8s/kustomization.yaml`; use `managed-csi` as the Postgres storage class (or Azure Database for PostgreSQL and point `DATABASE_URL` at it); create the `itsm-db` and `itsm-secrets` Secrets; `kubectl apply -k k8s`; expose only `svc/portal` through an ingress with TLS.
