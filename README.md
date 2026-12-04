# ITSM – IT Service Management

A small ServiceNow-style service desk: employees raise incidents, requests and changes; **every ticket is approved by the Security team and then implemented by the Network team**. Admins manage role-based access, single sign-on (Microsoft Entra ID or any OpenID Connect provider) and the request catalogue, with an AI assistant that drafts request forms from a chat. Microservices on Kubernetes with PostgreSQL.

```
browser ──> portal (login, 3 portals, API gateway)                namespace: itsm
              │  adds caller identity + internal token
              ├─> incident ─┐
              ├─> request  ─┼─ create ticket ──> workflow engine ── status callbacks ──┐
              ├─> change   ─┘                      security approval → network implementation
              ├─> workflow  (queues, approve / reject / start / complete, timeline)
              ├─> knowledge (articles, full-text search, suggestions while raising a ticket)
              └─> assistant (chat → request template proposals) ──> OpenAI-compatible LLM
                         all ──> PostgreSQL StatefulSet (one schema per service)
```

| Service | Owns | Notes |
|---|---|---|
| `portal` | `portal.*` | Sign-in (local scrypt passwords + OIDC single sign-on), RBAC (users, roles, permissions), admin API and audit log, the four portals, `/api/<service>/…` gateway that forwards the caller's team and permissions. Internal endpoints are not exposed. |
| `incident` | `incident.*` | `INC…` numbers; priority from impact × urgency. |
| `request` | `request.*` | `REQ…`; raised from **request templates** (admin-defined forms with text / textarea / select / number / date / checkbox / email fields; 7 seeded). Answers are validated and stored with their labels. |
| `change` | `change.*` | `CHG…`; standard/normal/emergency, risk, plans, window. Emergency = P1. |
| `workflow` | `workflow.*` | Generic step engine; definitions stored in the DB. Default: *Security approval* → *Network implementation* → resolved. Rejection needs a reason. Requesters can cancel until Security acts. |
| `knowledge` | `knowledge.*` | `KB…` articles, weighted full-text search, “these articles may help” on the new-ticket form. Holders of `knowledge.write` write. |
| `assistant` | (none) | Chat that designs request templates via tool calling; every proposal is validated against the template schema (with automatic repair rounds) before the admin sees it. |

Ticket lifecycle: `pending_approval` → `pending_implementation` → `in_progress` → `resolved` (or `rejected` / `cancelled`).

## Portals
- **User** (`/portal/user`): raise a ticket, track your tickets with a progress tracker and timeline, comment, cancel, search knowledge.
- **Security** (`/portal/security`): approval queue with stats, approve / reject with a note, all tickets, write articles.
- **Network** (`/portal/network`): implementation queue (whole team / assigned to me), start work, mark implemented, all tickets, write articles.
- **Admin** (`/portal/admin`): users (create, change role, disable, reset password), roles (permission matrix, custom roles), sign-in providers, request templates (editor + ✦ AI assistant), all tickets, audit log.

Each account only gets its own team's portal. Demo accounts: `admin`, `alice` (user), `sara` (security), `nadim` (network); passwords are generated into `.secrets/users.json`.

## Access control (RBAC)
A role = a **team** (which portal and which workflow queue) + **permissions**: `ticket.create`, `ticket.view_all`, `workflow.approve`, `workflow.implement`, `knowledge.write`, `admin.users`, `admin.roles`, `admin.identity`, `admin.templates`, `admin.audit`. Built-in roles: Employee, Security analyst, Network engineer, Administrator; admins add custom ones (e.g. a read-only auditor, or a security lead). The portal resolves the caller's role on every request (cached 10 s), so changes and disabled accounts take effect almost immediately; each service enforces the permissions it needs. Safeguard: the last enabled holder of `admin.users` + `admin.roles` can't be removed or disabled. Every admin change is written to the audit log.

## Single sign-on (Microsoft Entra ID, Google, Okta, OIDC)
Admin portal → *Sign-in providers* → *Add provider*. OpenID Connect authorization-code flow with PKCE, state and nonce; ID tokens are verified against the provider's keys (signature, issuer, audience, expiry). Client secrets are stored encrypted (key derived from `JWT_SECRET`). Per provider: auto-create accounts on first sign-in (optionally only for listed email domains), a default role, and claim → role mappings applied at every sign-in.

Microsoft Entra ID: App registrations → New registration → Web redirect URI `https://<portal>/auth/oidc/<id>/callback` (shown in the form) → create a client secret → Token configuration → add the *groups* claim (or use app roles and the *roles* claim) → enter the tenant ID, client ID and secret, and map group object IDs to roles. Set `portal.publicUrl` (Helm) / `PUBLIC_URL` when the portal sits behind a proxy or ingress. Local ITSM passwords keep working as a fallback.

## AI assistant
Admin portal → *Request templates* → *Create with AI assistant*. Describe the request (“laptop request with model, reason and delivery date”); the assistant proposes a complete form, shown as a live preview; ask for changes in the chat; *Save template* or *Edit before saving*. It works with any OpenAI-compatible chat API with tool calling (`assistant.llm.*` in the chart, `LLM_*` in Compose). Locally it uses Qwen3.5-9B from the model-testing setup through its LiteLLM gateway (virtual key `itsm-assistant`), so prompts never leave the machine and every call is traced in Langfuse (tag `app:itsm`).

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
scripts/sso-test/mock-oidc.sh up &   # mock OIDC provider in the cluster (testing only)
MOCK_OIDC_LOCAL=http://127.0.0.1:3005 python3 scripts/e2e.py                  # adds the single sign-on checks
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
