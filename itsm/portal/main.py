"""Portal: login (local + single sign-on), the four web portals and the API gateway.

The browser only talks to this service. It authenticates users, resolves their role and
permissions (RBAC), and proxies /api/<service>/... to the internal services with the
caller's identity, team and permissions plus the shared internal token. Internal
endpoints are not exposed. Admin endpoints live under /api/admin (see admin.py).
"""
import asyncio
import os
from pathlib import Path

import httpx
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from itsm.common.service import identity_headers, log

from . import admin, core, oidc

app = core.app
STATIC = Path(__file__).parent / "static"
PORTALS = ("user", "security", "network", "admin")

SERVICES = {
    "incident": os.environ.get("INCIDENT_URL", "http://incident:8000"),
    "request": os.environ.get("REQUEST_URL", "http://request:8000"),
    "change": os.environ.get("CHANGE_URL", "http://change:8000"),
    "workflow": os.environ.get("WORKFLOW_URL", "http://workflow:8000"),
    "knowledge": os.environ.get("KNOWLEDGE_URL", "http://knowledge:8000"),
    "assistant": os.environ.get("ASSISTANT_URL", "http://assistant:8000"),
    "support": os.environ.get("SUPPORT_URL", "http://support:8000"),
}

app.mount("/static", StaticFiles(directory=STATIC), name="static")
app.include_router(oidc.router)
app.include_router(admin.router)   # before the gateway catch-all below
http = httpx.AsyncClient(timeout=httpx.Timeout(30, read=240))  # the assistant can take a while


# ── Local sign-in ────────────────────────────────────────────────────────────

class LoginIn(BaseModel):
    username: str
    password: str


@app.post("/auth/login")
async def login(body: LoginIn, response: Response):
    username = body.username.strip().lower()
    async with core.pool.connection() as conn:
        user = await (await conn.execute("SELECT * FROM portal.users WHERE username = %s", (username,))).fetchone()
    if not user or user["auth_source"] != "local" or not core.verify_password(body.password, user["password_hash"]):
        await asyncio.sleep(0.5)  # slow down guessing
        raise HTTPException(401, "Incorrect username or password")
    if user["disabled"]:
        raise HTTPException(403, "This account is disabled")
    caller = await core.load_caller(username)
    if not caller:
        raise HTTPException(403, "This account has no valid role. Ask an administrator")
    async with core.pool.connection() as conn:
        await conn.execute("UPDATE portal.users SET last_login = now() WHERE username = %s", (username,))
    core.start_session(response, username)
    return {"username": username, "name": caller.name, "team": caller.team, "portal": f"/portal/{caller.team}"}


@app.post("/auth/logout")
async def logout(response: Response):
    response.delete_cookie(core.COOKIE)
    return {"ok": True}


@app.get("/auth/me")
async def me(request: Request):
    caller = await core.session_of(request)
    if not caller:
        raise HTTPException(401, "Not signed in")
    async with core.pool.connection() as conn:
        row = await (await conn.execute(
            """SELECT u.role, r.name AS role_name, u.auth_source, u.email FROM portal.users u
                 JOIN portal.roles r ON r.key = u.role WHERE u.username = %s""", (caller.username,))).fetchone()
    return {"username": caller.username, "name": caller.name, "team": caller.team,
            "permissions": sorted(caller.permissions), **row}


# ── Pages ────────────────────────────────────────────────────────────────────

@app.get("/", include_in_schema=False)
async def root(request: Request):
    caller = await core.session_of(request)
    return RedirectResponse(f"/portal/{caller.team}" if caller else "/login")


@app.get("/login", include_in_schema=False)
async def login_page():
    return FileResponse(STATIC / "login.html", headers={"Cache-Control": "no-store"})


@app.get("/portal/{team}", include_in_schema=False)
async def portal_page(team: str, request: Request):
    caller = await core.session_of(request)
    if not caller:
        return RedirectResponse("/login")
    if team != caller.team or team not in PORTALS:  # each person only gets their own team's portal
        return RedirectResponse(f"/portal/{caller.team}")
    return FileResponse(STATIC / "portal.html", headers={"Cache-Control": "no-store"})


# ── API gateway ──────────────────────────────────────────────────────────────

@app.api_route("/api/{service}/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
               include_in_schema=False)
async def gateway(service: str, path: str, request: Request):
    caller = await core.session_of(request)
    if not caller:
        raise HTTPException(401, "Not signed in")
    if service not in SERVICES or path.startswith("internal"):
        raise HTTPException(404, "Not found")
    headers = identity_headers(caller)
    if "content-type" in request.headers:
        headers["Content-Type"] = request.headers["content-type"]
    try:
        upstream = await http.request(request.method, f"{SERVICES[service]}/{path}",
                                      params=request.query_params, content=await request.body(), headers=headers)
    except httpx.HTTPError as e:
        log.error("Gateway: %s unavailable: %s", service, e)
        raise HTTPException(503, f"The {service} service is unavailable")
    return Response(upstream.content, status_code=upstream.status_code,
                    media_type=upstream.headers.get("content-type"))
