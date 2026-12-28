# ITSM – IT Service Management

A small ServiceNow-style service desk: employees raise incidents, requests and changes; **every ticket is approved by the Security team and then implemented by the Network team**. Admins manage role-based access, single sign-on (Microsoft Entra ID or any OpenID Connect provider) and the request catalogue, with an AI assistant that drafts request forms from a chat. Microservices on Kubernetes with PostgreSQL.

```
browser ──> portal (login, 3 portals, API gateway)                namespace: itsm
              │  adds caller identity + internal token
              ├─> incident ─┐
              ├─> request  ─┼─ create ticket ──> workflow engine ── status callbacks ──┐
              ├─> change   ─┘                      security approval → network implementation
              ├─> workflow  (queues, approve / reject / start / complete, timeline)
              ├─> support  ─┘  AI triage first: answer from product docs, else ticket
              │      ├─ crawl + chunk docs ─> embeddings API ─> Qdrant (vector store)
              │      └─ retrieve passages ─> chat model (answer / clarify / escalate)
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
| `support` | `support.*` | `SUP…` support requests for applications such as ChatGPT. Products, their documentation index (vectors in Qdrant), assistant conversations and outcomes. |
| `assistant` | (none) | Chat that designs request templates via tool calling; every proposal is validated against the template schema (with automatic repair rounds) before the admin sees it. |

Ticket lifecycle: `pending_approval` → `pending_implementation` → `in_progress` → `resolved` (or `rejected` / `cancelled`).

## Portals
- **User** (`/portal/user`): raise a ticket, get support for an application from the AI assistant (answers from the documentation first), track your tickets with a progress tracker and timeline, comment, cancel, search knowledge.
- **Security** (`/portal/security`): approval queue with stats, approve / reject with a note, all tickets, write articles.
- **Network** (`/portal/network`): implementation queue (whole team / assigned to me), start work, mark implemented, all tickets, write articles.
- **Admin** (`/portal/admin`): users (create, change role, disable, reset password), roles (permission matrix, custom roles), sign-in providers, request templates (editor + ✦ AI assistant), support products (documentation index, assistant outcomes), all tickets, audit log.

Each account only gets its own team's portal. Demo accounts: `admin`, `alice` (user), `sara` (security), `nadim` (network); passwords are generated into `.secrets/users.json`.

## Access control (RBAC)
A role = a **team** (which portal and which workflow queue) + **permissions**: `ticket.create`, `ticket.view_all`, `workflow.approve`, `workflow.implement`, `knowledge.write`, `admin.users`, `admin.roles`, `admin.identity`, `admin.templates`, `admin.audit`. Built-in roles: Employee, Security analyst, Network engineer, Administrator; admins add custom ones (e.g. a read-only auditor, or a security lead). The portal resolves the caller's role on every request (cached 10 s), so changes and disabled accounts take effect almost immediately; each service enforces the permissions it needs. Safeguard: the last enabled holder of `admin.users` + `admin.roles` can't be removed or disabled. Every admin change is written to the audit log.

## Single sign-on (Microsoft Entra ID, Google, Okta, OIDC)
Admin portal → *Sign-in providers* → *Add provider*. OpenID Connect authorization-code flow with PKCE, state and nonce; ID tokens are verified against the provider's keys (signature, issuer, audience, expiry). Client secrets are stored encrypted (key derived from `JWT_SECRET`). Per provider: auto-create accounts on first sign-in (optionally only for listed email domains), a default role, and claim → role mappings applied at every sign-in.

Microsoft Entra ID: App registrations → New registration → Web redirect URI `https://<portal>/auth/oidc/<id>/callback` (shown in the form) → create a client secret → Token configuration → add the *groups* claim (or use app roles and the *roles* claim) → enter the tenant ID, client ID and secret, and map group object IDs to roles. Set `portal.publicUrl` (Helm) / `PUBLIC_URL` when the portal sits behind a proxy or ingress. Local ITSM passwords keep working as a fallback.

## Support requests and the support assistant
User portal → *Get support* (or the *Get support* card on *Raise a ticket*) → pick the application, e.g. **ChatGPT**, and describe the problem (“How do I create an agent?”). Before anything reaches a team, the assistant checks the documentation:

1. **Retrieve.** The question is embedded (`EMBEDDING_MODEL`, Qwen3-Embedding-0.6B locally, with its query instruction) and the 6 closest passages of that product's documentation are fetched from **Qdrant** (cosine ≥ 0.30, only the product's current index).
2. **Decide.** The chat model reads only those passages and calls a `respond` tool with one of three decisions:
   - **answer**: the documentation covers it. Steps with numbered citations; the sources are shown as links. An answer that cites no passage is turned into *escalate* (grounding check).
   - **clarify**: one short question when it can't tell what's meant.
   - **escalate**: not in the documentation, or someone has to act (licence, feature an admin must enable, workspace/SSO settings, billing, a fault, or the employee asks for a person).
3. **Close or raise.** After an answer the employee chooses *This solved it* (no ticket; counted as resolved by the assistant) or *I still need help*. On *escalate* or *still need help*, a support request form appears, pre-filled by the assistant (title, summary, type of problem, urgency). The submitted `SUP…` ticket carries the whole conversation with its sources, shown to Security and Network on the ticket, and goes through the normal workflow. Employees can also skip the assistant and raise a request directly.

The conversation is kept on the server (the browser only sends the new message), so the transcript attached to a ticket is what the employee and the assistant actually said. A conversation belongs to its requester and can become at most one ticket.

**Admin portal → Support products**: add an application with its documentation URLs (the crawler starts there, follows links under the *Only follow links under* prefix, up to *Max pages*, two hops, honours robots.txt and waits 1 s between requests), plus **service desk guidance**: your organisation's rules, which the assistant treats as overriding the public documentation (e.g. “ChatGPT seats are requested through the Software licence form”, “Agents are disabled in our workspace”). *Re-index now* crawls, chunks (about 1,400 characters along headings), embeds and writes a new index generation to Qdrant, switches the product to it and then deletes the old one, so searches never see a half-built index. If the pod dies mid-run, another run takes over once its heartbeat is two minutes old. The page also shows, per product, conversations in the last 30 days, how many the assistant solved and how many became tickets.

ChatGPT is seeded with 11 OpenAI Help Center articles (GPTs, plugins, ChatGPT Work and agents, projects, connected apps, MCP, skills, scheduled tasks, workspace settings, RBAC), crawled up to 60 pages, and indexed on first start. Re-index regularly: these docs change often (custom GPT creation, for example, is being retired in favour of plugins).

Configuration: the chat model and key are the same as the template assistant's (`assistant.llm.*`); `support.embeddingModel` names an embeddings model on the same OpenAI-compatible API; `qdrant.*` runs a bundled single-node Qdrant (API key generated into the chart Secret, PVC) or points at an external one (`qdrant.enabled=false`, `qdrant.externalUrl`, `qdrant.apiKey`). With `auth.existingSecret`, add `QDRANT_API_KEY` to that Secret. The support pods need outbound HTTPS to the documentation sites (on AKS, allow the hosts through the hub firewall, e.g. `help.openai.com`).

## AI assistant
Admin portal → *Request templates* → *Create with AI assistant*. Describe the request (“laptop request with model, reason and delivery date”); the assistant proposes a complete form, shown as a live preview; ask for changes in the chat; *Save template* or *Edit before saving*. It works with any OpenAI-compatible chat API with tool calling (`assistant.llm.*` in the chart, `LLM_*` in Compose). Locally it uses Qwen3.5-9B from the model-testing setup through its LiteLLM gateway (virtual key `itsm-assistant`), so prompts never leave the machine and every call is traced in Langfuse (tag `app:itsm`).

**Intent search.** Before drafting, the assistant embeds the admin's description with the embeddings model (`support.embeddingModel`, e.g. `qwen3-embedding-0.6b`) and searches Qdrant (collection `itsm_template_intents`) holding every request template and the most recent 500 request, support and incident tickets (test tickets and forms from the e2e suite excluded). The index is synced incrementally, at most once a minute: only new or changed items are embedded again. What it finds goes to the language model as evidence:
- a **near-duplicate** existing form (similarity ≥ 0.58 and at least 0.05 ahead of the next form; never the catch-all *Something else*): the assistant points to it and offers to extend it instead of creating a second one; a draft that keeps that form's key is saved as an update;
- **related forms** (≥ 0.45): their field conventions are reused;
- **similar past tickets** (≥ 0.55): the details requesters gave, or had to be asked for, become fields, and recurring values become select options.

The preview shows the intent the model understood, the closest forms and the similar tickets with their match scores, marking the ones the draft is based on. Ticket evidence is used only for admins who may see every ticket (`ticket.view_all`). Without an embeddings model the assistant drafts from the chat alone. The thresholds are calibrated for `qwen3-embedding-0.6b`; another model needs its own (`INTENT_DUPLICATE_SCORE`, `INTENT_DUPLICATE_MARGIN`, `INTENT_RELATED_SCORE`, `INTENT_TICKET_SCORE`); force a re-sync with `POST /api/assistant/intent/sync`.

## Front end
The portals and the sign-in page are a React app in `frontend/` (Vite, plain JSX, no other runtime dependencies). The image builds it in a Node stage of the `Dockerfile` and serves the output from `itsm/portal/static` (generated, not in git); the portal service still decides which page each team gets, and routes stay hash-based (`/portal/<team>#/ticket/request/12`).

- `src/App.jsx`: top bar, navigation filtered by permission, route table
- `src/views/`: one file per area (new ticket, ticket lists and queues, ticket detail, knowledge, support, request templates, admin)
- `src/lib/`: API client (`api()` → `/api/<service>/…`), hooks (`useAsync`, `useAction`), constants; `src/components/`: shared UI

Live development against a running portal (e.g. the kind port-forward on :3002): `cd frontend && npm install && npm run dev`, then open http://localhost:5173/login (`ITSM_URL` points the proxy elsewhere). No Node on the machine: `docker run --rm -it -p 5173:5173 -v "$PWD/frontend:/web" -w /web -e ITSM_URL=http://host.docker.internal:3002 node:22-alpine sh -c 'npm i && npx vite --host'`.

## Deploy

The same image runs everywhere; it is configured only through environment variables, runs as UID 10001 and works with a read-only root filesystem.

| Where | How |
|---|---|
| Any Kubernetes | Helm chart `charts/itsm` (or the packaged `dist/itsm-<version>.tgz`) |
| Local kind cluster | `make kind` (`scripts/up.sh`): build, load into kind, `helm upgrade --install`, open http://localhost:3002 (`NO_OPEN=1` to skip opening the browser) |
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
