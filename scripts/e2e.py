#!/usr/bin/env python3
"""End-to-end test through the portal gateway (same calls the browser makes).

    python3 scripts/e2e.py [http://localhost:3002]

Uses the accounts in .secrets/users.json (or ITSM_USERS_FILE). Creates real tickets
(prefixed "[e2e]").
"""
import json
import os
import sys
import urllib.error
import urllib.request
from http.cookiejar import CookieJar
from pathlib import Path

BASE = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://localhost:3002"
USERS_FILE = os.environ.get("ITSM_USERS_FILE", Path(__file__).parent.parent / ".secrets/users.json")
USERS = {u["role"]: u for u in json.loads(Path(USERS_FILE).read_text())}
failures = 0


class Session:
    def __init__(self, role):
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
        u = USERS[role]
        self.me = self.call("POST", "/auth/login", {"username": u["username"], "password": u["password"]})

    def call(self, method, path, body=None, expect=None):
        req = urllib.request.Request(BASE + path, method=method,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=30) as r:
                status, data = r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            status, data = e.code, json.loads(e.read() or b"null")
        if expect is not None:
            check(status == expect, f"{method} {path} -> {status} (expected {expect})")
        elif status >= 400:
            raise AssertionError(f"{method} {path} -> {status}: {data}")
        return data

    def api(self, method, path, body=None, expect=None):
        return self.call(method, "/api/" + path, body, expect)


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
               "details": {"item": "firewall_rule", "justification": "Monthly reports", "urgency": "high"}})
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

print(f"\n{'ALL PASSED' if not failures else f'{failures} FAILED'}")
sys.exit(1 if failures else 0)
