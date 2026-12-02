"""Portal: login, the three web portals (user / security / network) and the API gateway.

The browser only talks to this service. It authenticates users (scrypt password hashes,
signed session cookie) and proxies /api/<service>/... to the internal services, adding
the caller's identity and the shared internal token. Internal endpoints are not exposed.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import time
from pathlib import Path

import httpx
import jwt
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from itsm.common.service import Caller, identity_headers, log, service_app

PORTAL_ROLES = ("user", "security", "network")
STATIC = Path(__file__).parent / "static"
COOKIE = "itsm_session"
SESSION_HOURS = int(os.getenv("SESSION_HOURS", "8"))
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "false").lower() == "true"  # set true when served over HTTPS

SERVICES = {
    "incident": os.environ.get("INCIDENT_URL", "http://incident:8000"),
    "request": os.environ.get("REQUEST_URL", "http://request:8000"),
    "change": os.environ.get("CHANGE_URL", "http://change:8000"),
    "workflow": os.environ.get("WORKFLOW_URL", "http://workflow:8000"),
    "knowledge": os.environ.get("KNOWLEDGE_URL", "http://knowledge:8000"),
}

SCHEMA_SQL = """
CREATE SCHEMA IF NOT EXISTS portal;
CREATE TABLE IF NOT EXISTS portal.users (
    username      TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('user', 'security', 'network')),
    password_hash TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login    TIMESTAMPTZ
);
"""


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, salt, digest = stored.split("$")
    except ValueError:
        return False
    candidate = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1)
    return hmac.compare_digest(candidate.hex(), digest)


async def seed_users(pool):
    """Create the users listed in SEED_USERS (JSON) if they don't exist yet."""
    users = json.loads(os.environ.get("SEED_USERS", "[]"))
    async with pool.connection() as conn:
        for u in users:
            if u.get("role") not in PORTAL_ROLES:
                continue
            await conn.execute(
                """INSERT INTO portal.users (username, name, role, password_hash) VALUES (%s, %s, %s, %s)
                   ON CONFLICT (username) DO NOTHING""",
                (u["username"], u["name"], u["role"], hash_password(u["password"])))
    log.info("Seed users ensured: %s", ", ".join(f"{u['username']} ({u['role']})" for u in users))


app, pool = service_app("ITSM portal", "portal", SCHEMA_SQL, on_startup=seed_users)
app.mount("/static", StaticFiles(directory=STATIC), name="static")
http = httpx.AsyncClient(timeout=30)


# ── Sessions ─────────────────────────────────────────────────────────────────

def _secret() -> str:
    return os.environ["JWT_SECRET"]


def session_of(request: Request) -> Caller | None:
    token = request.cookies.get(COOKIE)
    if not token:
        return None
    try:
        claims = jwt.decode(token, _secret(), algorithms=["HS256"])
    except jwt.PyJWTError:
        return None
    return Caller(claims["sub"], claims["name"], claims["role"])


class LoginIn(BaseModel):
    username: str
    password: str


@app.post("/auth/login")
async def login(body: LoginIn, response: Response):
    async with pool.connection() as conn:
        user = await (await conn.execute(
            "SELECT * FROM portal.users WHERE username = %s", (body.username.strip().lower(),))).fetchone()
    if not user or not verify_password(body.password, user["password_hash"]):
        await asyncio.sleep(0.5)  # slow down guessing
        raise HTTPException(401, "Incorrect username or password")
    async with pool.connection() as conn:
        await conn.execute("UPDATE portal.users SET last_login = now() WHERE username = %s", (user["username"],))
    token = jwt.encode({"sub": user["username"], "name": user["name"], "role": user["role"],
                        "exp": int(time.time()) + SESSION_HOURS * 3600}, _secret(), algorithm="HS256")
    response.set_cookie(COOKIE, token, max_age=SESSION_HOURS * 3600, httponly=True, samesite="lax",
                        secure=COOKIE_SECURE)
    return {"username": user["username"], "name": user["name"], "role": user["role"],
            "portal": f"/portal/{user['role']}"}


@app.post("/auth/logout")
async def logout(response: Response):
    response.delete_cookie(COOKIE)
    return {"ok": True}


@app.get("/auth/me")
async def me(request: Request):
    caller = session_of(request)
    if not caller:
        raise HTTPException(401, "Not signed in")
    return {"username": caller.username, "name": caller.name, "role": caller.role}


# ── Pages ────────────────────────────────────────────────────────────────────

@app.get("/", include_in_schema=False)
async def root(request: Request):
    caller = session_of(request)
    return RedirectResponse(f"/portal/{caller.role}" if caller else "/login")


@app.get("/login", include_in_schema=False)
async def login_page():
    return FileResponse(STATIC / "login.html")


@app.get("/portal/{role}", include_in_schema=False)
async def portal_page(role: str, request: Request):
    caller = session_of(request)
    if not caller:
        return RedirectResponse("/login")
    if role != caller.role:  # each person only gets their own team's portal
        return RedirectResponse(f"/portal/{caller.role}")
    return FileResponse(STATIC / "portal.html", headers={"Cache-Control": "no-store"})


# ── API gateway ──────────────────────────────────────────────────────────────

@app.api_route("/api/{service}/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
               include_in_schema=False)
async def gateway(service: str, path: str, request: Request):
    caller = session_of(request)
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
