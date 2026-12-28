#!/usr/bin/env python3
"""End-to-end test through the portal gateway (same calls the browser makes).

    python3 scripts/e2e.py [http://localhost:3002]

Uses the accounts in .secrets/users.json (or ITSM_USERS_FILE). Creates real tickets
(prefixed "[e2e]"). SSO checks run when the mock provider is up (scripts/sso-test/mock-oidc.sh):
    MOCK_OIDC_LOCAL=http://127.0.0.1:3005 python3 scripts/e2e.py
"""
import json
import os
import secrets
import sys
import urllib.parse
import urllib.error
import urllib.request
from http.cookiejar import CookieJar
from pathlib import Path

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://localhost:3002"
USERS_FILE = os.environ.get("ITSM_USERS_FILE", Path(__file__).parent.parent / ".secrets/users.json")
USERS = {u["role"]: u for u in json.loads(Path(USERS_FILE).read_text())}
failures = 0


class Session:
    def __init__(self, role=None, username=None, password=None, login=True):
        self.jar = CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        if role:
            username, password = USERS[role]["username"], USERS[role]["password"]
        if login:
            self.me = self.call("POST", "/auth/login", {"username": username, "password": password})

    def call(self, method, path, body=None, expect=None, timeout=30):
        req = urllib.request.Request(BASE + path, method=method,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=timeout) as r:
                status, data = r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            status, data = e.code, json.loads(e.read() or b"null")
        if expect is not None:
            check(status == expect, f"{method} {path} -> {status} (expected {expect})")
        elif status >= 400:
            raise AssertionError(f"{method} {path} -> {status}: {data}")
        return data

    def api(self, method, path, body=None, expect=None, timeout=30):
        return self.call(method, "/api/" + path, body, expect, timeout)


def check(ok, msg):
    global failures
    print(("  PASS " if ok else "  FAIL ") + msg)
    failures += not ok


def task_for(session, number):
    return next((t for t in session.api("GET", "workflow/tasks") if t["ticket_number"] == number), None)


def status_of(session, kind, tid):
    return session.api("GET", f"{kind}/tickets/{tid}")["status"]


print(f"ITSM end-to-end test against {BASE}")
user, sec, net = Session("user"), Session("security"), Session("network")
print(f"Signed in: {user.me['name']} / {sec.me['name']} / {net.me['name']}")

print("\n1. Raise one ticket of each type")
inc = user.api("POST", "incident/tickets", {"title": "[e2e] VPN drops every 10 minutes", "description": "Since this morning.",
               "details": {"category": "network", "affected_service": "VPN", "impact": 2, "urgency": 1}})
req = user.api("POST", "request/tickets", {"title": "[e2e] Firewall rule for reporting server",
               "details": {"template": "firewall-rule", "urgency": "high", "fields": {
                   "source": "10.20.0.0/24", "destination": "reports.internal", "protocol": "TCP", "ports": "443",
                   "duration": "90 days", "justification": "Monthly reports"}}})
chg = user.api("POST", "change/tickets", {"title": "[e2e] Upgrade core switch firmware",
               "details": {"change_type": "normal", "risk": "high", "implementation_plan": "Upgrade standby first",
                           "rollback_plan": "Boot previous image", "planned_start": "2026-12-10T22:00",
                           "planned_end": "2026-12-10T23:30"}})
for t, prio in ((inc, "P2"), (req, "P2"), (chg, "P2")):
    check(t["status"] == "pending_approval" and t["priority"] == prio,
          f"{t['number']} created: {t['status']}, {t['priority']}")

print("\n2. Access rules")
user.api("GET", "workflow/tasks", expect=403)
net.api("POST", f"workflow/tasks/{task_for(sec, inc['number'])['id']}/decision", {"action": "approve"}, expect=403)
landed = net.opener.open(BASE + "/portal/security", timeout=10).geturl()
check(landed.endswith("/portal/network"), "network user opening the security portal lands on the network portal")
user.api("GET", "incident/internal/tickets/1/status", expect=404)
anon = urllib.request.build_opener()
try:
    anon.open(BASE + "/api/incident/tickets", timeout=10)
    check(False, "anonymous API call rejected")
except urllib.error.HTTPError as e:
    check(e.code == 401, f"anonymous API call rejected ({e.code})")

print("\n3. Security approves the incident and request, rejects the change")
for t in (inc, req):
    task = task_for(sec, t["number"])
    check(task is not None, f"{t['number']} is in the security queue")
    sec.api("POST", f"workflow/tasks/{task['id']}/decision", {"action": "approve", "note": "Approved"})
    check(status_of(user, t["type"], t["id"]) == "pending_implementation", f"{t['number']} -> pending_implementation")
sec.api("POST", f"workflow/tasks/{task_for(sec, chg['number'])['id']}/decision", {"action": "reject"}, expect=422)
sec.api("POST", f"workflow/tasks/{task_for(sec, chg['number'])['id']}/decision",
        {"action": "reject", "note": "Needs a maintenance window outside business hours"})
check(status_of(user, "change", chg["id"]) == "rejected", f"{chg['number']} -> rejected")

print("\n4. Network starts and completes the approved work")
task = task_for(net, inc["number"])
net.api("POST", f"workflow/tasks/{task['id']}/start")
check(status_of(user, "incident", inc["id"]) == "in_progress", f"{inc['number']} -> in_progress")
net.api("POST", f"workflow/tasks/{task['id']}/decision", {"action": "complete", "note": "Replaced VPN concentrator cert"})
check(status_of(user, "incident", inc["id"]) == "resolved", f"{inc['number']} -> resolved")
net.api("POST", f"workflow/tasks/{task['id']}/decision", {"action": "complete"}, expect=409)
task = task_for(net, req["number"])
net.api("POST", f"workflow/tasks/{task['id']}/decision", {"action": "complete", "note": "Rule added"})
check(status_of(user, "request", req["id"]) == "resolved", f"{req['number']} -> resolved")

print("\n5. Timeline, comments and cancellation")
wf = user.api("GET", f"workflow/instances/by-ticket/incident/{inc['id']}")
check([e["action"] for e in wf["events"]] == ["submitted", "step_opened", "approved", "step_opened", "started",
                                               "completed", "completed"],
      "incident timeline: " + ", ".join(e["action"] for e in wf["events"]))
user.api("POST", f"incident/tickets/{inc['id']}/comments", {"body": "Thanks, working now."})
check(len(net.api("GET", f"incident/tickets/{inc['id']}/comments")) == 1, "comment visible to the network team")
extra = user.api("POST", "incident/tickets", {"title": "[e2e] Printer offline", "details": {"category": "hardware"}})
user.api("POST", f"incident/tickets/{extra['id']}/cancel")
check(status_of(user, "incident", extra["id"]) == "cancelled", f"{extra['number']} cancelled by requester")
check(task_for(sec, extra["number"]) is None, "cancelled ticket left the security queue")

print("\n6. Knowledge base")
hits = user.api("GET", "knowledge/suggest?q=vpn+keeps+disconnecting")
check(any("VPN" in h["title"] for h in hits), "suggest for a VPN problem includes the VPN article: "
      + " | ".join(h["title"] for h in hits))
user.api("POST", "knowledge/articles", {"title": "x" * 5, "body": "y" * 20}, expect=403)
art = net.api("POST", "knowledge/articles", {"title": "[e2e] Resetting a stuck switch port", "category": "network",
              "body": "Shut and no-shut the interface, then check the error counters.", "tags": ["switch"]})
check(any(a["id"] == art["id"] for a in user.api("GET", "knowledge/articles?q=switch+port")), f"{art['number']} searchable")

# ── v0.2: RBAC, admin, templates, assistant, SSO ─────────────────────────────
tag = secrets.token_hex(3)
admin = Session("admin")

print("\n7. Admin and RBAC")
check(admin.me["team"] == "admin" and admin.me["portal"] == "/portal/admin", "admin signs in to the admin portal")
user.api("GET", "admin/users", expect=403)
sec.api("GET", "admin/roles", expect=403)
roles = {r["key"]: r for r in admin.api("GET", "admin/roles")}
check({"user", "security", "network", "admin"} <= set(roles), "built-in roles present: " + ", ".join(sorted(roles)))
role_key = f"e2e-viewer-{tag}"
admin.api("POST", "admin/roles", {"key": role_key, "name": "E2E security viewer", "team": "security",
                                  "permissions": ["ticket.view_all"]})
created = admin.api("POST", "admin/users", {"username": f"e2e-{tag}", "name": "E2E Viewer", "role": role_key})
check(bool(created["password"]), "new user gets a generated one-time password")
viewer = Session(username=created["username"], password=created["password"])
check(viewer.me["team"] == "security", "custom role on the security team lands on the security portal")
check(len(viewer.api("GET", "incident/tickets")) > 0, "viewer (ticket.view_all) sees all incidents")
viewer.api("GET", "workflow/tasks", expect=403)
viewer.api("POST", "incident/tickets", {"title": "nope", "details": {}}, expect=403)
r = roles_now = {x["key"]: x for x in admin.api("GET", "admin/roles")}[role_key]
admin.api("PUT", f"admin/roles/{role_key}", {**{k: r[k] for k in ("key", "name", "description", "team")},
                                              "permissions": ["ticket.view_all", "workflow.approve"]})
check(isinstance(viewer.api("GET", "workflow/tasks"), list), "granting workflow.approve opens the approval queue at once")
probe = user.api("POST", "incident/tickets", {"title": f"[e2e] RBAC probe {tag}", "details": {"category": "other"}})
t = task_for(viewer, probe["number"])
viewer.api("POST", f"workflow/tasks/{t['id']}/decision", {"action": "approve", "note": "custom role approval"})
check(status_of(user, "incident", probe["id"]) == "pending_implementation", "custom role can approve once granted")
a = roles["admin"]
admin.api("PUT", "admin/roles/admin", {**{k: a[k] for k in ("key", "name", "description", "team")},
                                       "permissions": [p for p in a["permissions"] if p != "admin.roles"]}, expect=409)
admin.api("PATCH", "admin/users/admin", {"disabled": True}, expect=422)
reset = admin.api("POST", f"admin/users/{created['username']}/reset-password")
Session(username=created["username"], password=created["password"], login=False).call(
    "POST", "/auth/login", {"username": created["username"], "password": created["password"]}, expect=401)
viewer2 = Session(username=created["username"], password=reset["password"])
check(viewer2.me["username"] == created["username"], "password reset: old password rejected, new one works")
admin.api("PATCH", f"admin/users/{created['username']}", {"disabled": True})
viewer2.api("GET", "incident/tickets", expect=401)
Session(login=False).call("POST", "/auth/login", {"username": created["username"], "password": reset["password"]}, expect=403)
audit = admin.api("GET", "admin/audit")
check({"role.created", "user.created", "role.updated", "user.password_reset", "user.updated"} <= {x["action"] for x in audit},
      "audit log records role/user changes")

print("\n8. Request templates")
tkey = f"e2e-laptop-{tag}"
spec = {"key": tkey, "name": "E2E laptop", "description": "Test form", "category": "hardware", "fields": [
    {"key": "model", "label": "Model", "type": "select", "required": True, "options": ["13-inch", "15-inch"]},
    {"key": "needed_on", "label": "Needed on", "type": "date", "required": True},
    {"key": "accessories", "label": "Accessories", "type": "number"},
    {"key": "policy_ok", "label": "I accept the device policy", "type": "checkbox", "required": True}]}
user.api("POST", "request/templates", spec, expect=403)
admin.api("POST", "request/templates", {**spec, "fields": [{"key": "x", "label": "X", "type": "select", "options": ["one"]}]},
          expect=422)
admin.api("POST", "request/templates", spec)
check(any(x["key"] == tkey for x in user.api("GET", "request/templates")), "new template visible to employees")
check(len([x for x in user.api("GET", "request/templates") if x["source"] == "seed"]) == 7, "7 seed templates")
user.api("POST", "request/tickets", {"title": "[e2e] laptop", "details": {"template": tkey, "fields": {"model": "17-inch"}}},
         expect=422)
lap = user.api("POST", "request/tickets", {"title": "[e2e] laptop", "details": {"template": tkey, "urgency": "low", "fields": {
    "model": "13-inch", "needed_on": "2026-12-20", "accessories": "2", "policy_ok": True}}})
answers = {x["label"]: x["value"] for x in lap["details"]["answers"]}
check(answers == {"Model": "13-inch", "Needed on": "2026-12-20", "Accessories": 2, "I accept the device policy": True}
      and lap["priority"] == "P4", f"request stores typed answers with labels: {answers}")
admin.api("PUT", f"request/templates/{tkey}", {**spec, "active": False})
check(all(x["key"] != tkey for x in user.api("GET", "request/templates")), "hidden template disappears for employees")
user.api("POST", "request/tickets", {"title": "x", "details": {"template": tkey, "fields": {}}}, expect=422)

print("\n9. AI assistant")
st = admin.api("GET", "assistant/status")
user.api("GET", "assistant/status", expect=403)
if st.get("reachable"):
    res = admin.api("POST", "assistant/template-chat", {"messages": [{"role": "user", "content":
        "A form to request access to a shared network drive: drive path, read-only or read-write, "
        "until when, and a checkbox confirming the line manager agreed."}]}, timeout=300)
    tpl = res.get("template")
    check(bool(tpl), f"assistant proposed a valid template: {tpl and tpl['key']} with "
                     f"{tpl and len(tpl['fields'])} fields ({', '.join(f['type'] for f in tpl['fields']) if tpl else res})")
    if tpl:
        types = {f["type"] for f in tpl["fields"]}
        check("select" in types and ("checkbox" in types or "date" in types), "proposal uses select/checkbox/date where apt")
        print("     reply:", res["reply"][:160])
        res2 = admin.api("POST", "assistant/template-chat", {"draft": tpl, "messages": [
            {"role": "user", "content": "A form to request access to a shared network drive"},
            {"role": "assistant", "content": res["reply"]},
            {"role": "user", "content": "Also add a required field for the employee ID."}]}, timeout=300)
        t2 = res2.get("template")
        check(bool(t2) and len(t2["fields"]) == len(tpl["fields"]) + 1, "follow-up edit adds exactly one field")
    if st.get("intent", {}).get("enabled"):
        it = res.get("intent") or {}
        check(it.get("available") is not False and isinstance(it.get("templates"), list),
              f"chat reply carries the intent analysis (closest: "
              f"{[(t['key'], t['score']) for t in it.get('templates', [])]}, tickets: {len(it.get('tickets', []))})")
        synced = admin.api("POST", "assistant/intent/sync", timeout=300)
        check(not synced["error"] and synced["templates"] >= 7, f"intent index holds {synced['templates']} templates, "
                                                                f"{synced['tickets']} tickets")
        dup = admin.api("POST", "assistant/template-chat", {"messages": [{"role": "user", "content":
              "A form for employees to get VPN remote access to the corporate network, with an access profile "
              "and start and end dates."}]}, timeout=300)
        di = dup.get("intent") or {}
        check(di.get("duplicate_of") == "vpn-access", f"near-duplicate of the VPN form is detected "
              f"({di.get('duplicate_of')}, {[(t['key'], t['score']) for t in di.get('templates', [])]})")
        check(dup.get("template") is None or dup["template"]["key"] == "vpn-access",
              f"assistant doesn't create a second VPN form ({dup.get('template') and dup['template']['key']}): "
              f"{dup['reply'][:160]}")
        ext = admin.api("POST", "assistant/template-chat", {"messages": [
            {"role": "user", "content": "A form for employees to get VPN remote access to the corporate network, "
                                        "with an access profile and start and end dates."},
            {"role": "assistant", "content": dup["reply"]},
            {"role": "user", "content": "Extend the existing one: add a required field for the device type "
                                        "(company laptop or personal device)."}]}, timeout=300)
        et = ext.get("template")
        check(bool(et) and et["key"] == "vpn-access" and ext.get("existing"),
              f"'extend it' drafts an update of vpn-access ({et and et['key']}, existing={ext.get('existing')}, "
              f"{et and len(et['fields'])} fields)")
    else:
        print(f"  SKIP intent search off ({st.get('intent')})")
else:
    print(f"  SKIP model not reachable ({st})")

if os.environ.get("MOCK_OIDC_LOCAL"):
    print("\n10. Single sign-on (mock OIDC provider)")
    mock_local = os.environ["MOCK_OIDC_LOCAL"].rstrip("/")
    internal = f"http://mock-oidc.{os.environ.get('NAMESPACE', 'itsm')}.svc.cluster.local:8080"
    idp_id = f"mock-{tag}"
    test = admin.api("POST", "admin/idps/test", {"discovery_url": f"{internal}/.well-known/openid-configuration"})
    check(test["ok"] and test["issuer"] == internal, f"discovery test reaches the provider: {test.get('issuer')}")
    idp = admin.api("POST", "admin/idps", {
        "id": idp_id, "name": "Mock Entra", "kind": "oidc", "discovery_url": f"{internal}/.well-known/openid-configuration",
        "client_id": "itsm-test", "client_secret": "mock-client-secret", "default_role": "user",
        "allowed_domains": ["example.org"], "role_claim": "groups",
        "role_mappings": [{"value": "11111111-sec-group", "role": "security"}]})
    check(idp["has_secret"] and "client_secret_enc" not in idp and idp["redirect_uri"].endswith(f"/auth/oidc/{idp_id}/callback"),
          "provider saved; secret not returned; redirect URI shown")
    check(any(p["id"] == idp_id for p in Session(login=False).call("GET", "/auth/providers")), "provider listed on login page")

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None

    def sso(login_hint, tamper_state=False):
        jar = CookieJar()
        op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
        def get(url):
            try:
                return op.open(url, timeout=20)
            except urllib.error.HTTPError as e:
                return e
        r1 = get(f"{BASE}/auth/oidc/{idp_id}/login")
        auth_url = r1.headers["Location"].replace(internal, mock_local) + f"&login_hint={login_hint}"
        r2 = get(auth_url)
        cb = r2.headers["Location"]
        if tamper_state:
            cb = cb.replace("state=", "state=x")
        r3 = get(cb)
        sess = Session(login=False)
        sess.jar = jar
        sess.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        return r3.headers.get("Location", ""), sess

    loc, fatima = sso("fatima")
    me = fatima.call("GET", "/auth/me")
    check(loc == "/portal/security" and me["team"] == "security" and me["auth_source"] == idp_id,
          f"Entra-style group claim maps fatima to security: {loc}, {me.get('username')}")
    check(isinstance(fatima.api("GET", "workflow/tasks"), list), "SSO user can work the approval queue")
    loc, omar = sso("omar")
    check(loc == "/portal/user" and omar.call("GET", "/auth/me")["role"] == "user", "no mapped group: default role user")
    loc, _ = sso("eve")
    check(loc.startswith("/login?error=") and "organisation" in urllib.parse.unquote(loc), "email domain not allowed: refused")
    loc, _ = sso("omar", tamper_state=True)
    check(loc.startswith("/login?error="), "tampered state is rejected")
    users = {u["username"]: u for u in admin.api("GET", "admin/users")}
    check(users.get("fatima@example.org", {}).get("auth_source") == idp_id, "SSO user listed with its provider")
    admin.api("POST", f"admin/users/fatima@example.org/reset-password", expect=422)
    loc, _ = sso("fatima")
    check(loc == "/portal/security", "returning SSO user signs in to the same account")
    admin.api("PUT", f"admin/idps/{idp_id}", {**{k: idp[k] for k in ("id", "name", "kind", "discovery_url", "client_id",
              "scopes", "auto_provision", "default_role", "allowed_domains", "role_claim", "role_mappings")}, "enabled": False})
    check(all(p["id"] != idp_id for p in Session(login=False).call("GET", "/auth/providers")), "disabled provider hidden")
else:
    print("\n10. Single sign-on: SKIP (start scripts/sso-test/mock-oidc.sh and set MOCK_OIDC_LOCAL)")

print("\n11. Support requests and the support assistant")
products = {p["key"]: p for p in user.api("GET", "support/products")}
check("chatgpt" in products, f"ChatGPT is offered for support ({', '.join(products)})")
user.api("GET", "support/stats", expect=403)
user.api("POST", "support/products", {"key": "x-test", "name": "X test"}, expect=403)
direct = user.api("POST", "support/tickets", {"title": "[e2e] ChatGPT seat for a new joiner",
                  "description": "Please add a seat.", "details": {"product": "chatgpt", "urgency": "low", "category": "access-licence"}})
check(direct["status"] == "pending_approval" and direct["priority"] == "P4" and direct["number"].startswith("SUP"),
      f"{direct['number']} raised directly enters the workflow ({direct['status']}, {direct['priority']})")
check(task_for(sec, direct["number"]) is not None, f"{direct['number']} is in the security queue")
user.api("POST", "support/tickets", {"title": "[e2e] x", "details": {"product": "nope"}}, expect=422)
if products.get("chatgpt", {}).get("index_status") == "ready":
    ans = user.api("POST", "support/chat", {"product": "chatgpt", "message": "How do I create an agent?"}, timeout=240)
    print(f"     decision={ans['decision']} sources={[s['title'] for s in ans['sources']]}\n     reply: {ans['message'][:220]}")
    check(ans["decision"] in ("answer", "clarify") and (ans["decision"] != "answer" or ans["sources"]),
          "a documented how-to question is answered from the documentation (with sources) or clarified")
    sec.api("POST", f"support/sessions/{ans['session_id']}/resolve", expect=404)
    user.api("POST", f"support/sessions/{ans['session_id']}/resolve")
    user.api("POST", "support/chat", {"product": "chatgpt", "message": "thanks", "session_id": ans["session_id"]}, expect=409)
    esc = user.api("POST", "support/chat", {"product": "chatgpt", "message":
                   "Please give me a ChatGPT Enterprise licence, my manager approved it."}, timeout=240)
    print(f"     decision={esc['decision']} draft={esc['ticket_draft']['title']!r}")
    check(esc["decision"] == "escalate", "a licence request is escalated to the support team")
    t = user.api("POST", "support/tickets", {"title": esc["ticket_draft"]["title"], "description": esc["ticket_draft"]["description"],
                 "details": {"product": "chatgpt", "urgency": esc["ticket_draft"]["urgency"],
                             "category": esc["ticket_draft"]["category"], "session_id": esc["session_id"]}})
    conv = t["details"].get("ai_triage", {}).get("conversation", [])
    check(len(conv) == 2 and conv[0]["role"] == "user", f"{t['number']} carries the assistant conversation ({len(conv)} messages)")
    net.api("POST", "support/tickets", {"title": "[e2e] steal", "details": {"product": "chatgpt", "session_id": esc["session_id"]}},
            expect=422)
    user.api("POST", "support/tickets", {"title": "[e2e] again", "details": {"product": "chatgpt", "session_id": esc["session_id"]}},
             expect=409)
    st = {s["key"]: s for s in admin.api("GET", "support/stats")}["chatgpt"]
    check(st["resolved_by_ai"] >= 1 and st["escalated"] >= 1, f"stats count solved and escalated conversations: {st}")
    ast = admin.api("GET", "assistant/status")
    if ast.get("reachable") and ast.get("intent", {}).get("enabled"):
        # Escalated support tickets are evidence for the template assistant: unmet demand for a form.
        admin.api("POST", "assistant/intent/sync", timeout=300)
        res = admin.api("POST", "assistant/template-chat", {"messages": [{"role": "user", "content":
              "A request form for ChatGPT Enterprise licences"}]}, timeout=300)
        it = res.get("intent") or {}
        nums = [x["number"] for x in it.get("tickets", [])]
        check(t["number"] in nums, f"template assistant finds the escalated {t['number']} as evidence "
                                   f"({[(x['number'], x['score']) for x in it.get('tickets', [])][:4]})")
        print("     intent:", it.get("summary"), "| based on:",
              [x["number"] for x in it.get("tickets", []) if x["used"]] + [x["key"] for x in it.get("templates", []) if x["used"]])
        if res.get("template"):
            print("     fields:", [f["label"] for f in res["template"]["fields"]])
else:
    print(f"  SKIP assistant checks: ChatGPT documentation index is {products.get('chatgpt', {}).get('index_status')}")

print(f"\n{'ALL PASSED' if not failures else f'{failures} FAILED'}")
sys.exit(1 if failures else 0)
