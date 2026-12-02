"""Portal core: database schema, users and roles, sessions, secrets encryption, audit log."""
import base64
import hashlib
import hmac
import json
import os
import time

import jwt
from cryptography.fernet import Fernet, InvalidToken
from fastapi import Request, Response
from psycopg.types.json import Jsonb

from itsm.common.rbac import BUILTIN_ROLES
from itsm.common.service import Caller, log, service_app

COOKIE = "itsm_session"
SESSION_HOURS = int(os.getenv("SESSION_HOURS", "8"))
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "false").lower() == "true"  # set true when served over HTTPS
CACHE_SECONDS = 10

SCHEMA_SQL = """
CREATE SCHEMA IF NOT EXISTS portal;

CREATE TABLE IF NOT EXISTS portal.roles (
    key         TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    team        TEXT NOT NULL CHECK (team IN ('user', 'security', 'network', 'admin')),
    permissions TEXT[] NOT NULL DEFAULT '{}',
    builtin     BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal.users (
    username      TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    role          TEXT NOT NULL,
    password_hash TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login    TIMESTAMPTZ
);
-- v0.2: any role from portal.roles, SSO accounts (no password), disabling.
ALTER TABLE portal.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE portal.users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE portal.users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE portal.users ADD COLUMN IF NOT EXISTS auth_source TEXT NOT NULL DEFAULT 'local';
ALTER TABLE portal.users ADD COLUMN IF NOT EXISTS external_subject TEXT;
ALTER TABLE portal.users ADD COLUMN IF NOT EXISTS disabled BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS users_external_idx
    ON portal.users (auth_source, external_subject) WHERE external_subject IS NOT NULL;

CREATE TABLE IF NOT EXISTS portal.identity_providers (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    kind              TEXT NOT NULL,                       -- entra | google | okta | oidc
    discovery_url     TEXT NOT NULL,
    client_id         TEXT NOT NULL,
    client_secret_enc TEXT,
    scopes            TEXT NOT NULL DEFAULT 'openid profile email',
    enabled           BOOLEAN NOT NULL DEFAULT true,
    auto_provision    BOOLEAN NOT NULL DEFAULT true,
    default_role      TEXT NOT NULL DEFAULT 'user',
    allowed_domains   TEXT[] NOT NULL DEFAULT '{}',
    role_claim        TEXT NOT NULL DEFAULT 'groups',
    role_mappings     JSONB NOT NULL DEFAULT '[]',         -- [{"value": "<group id>", "role": "security"}]
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal.audit_log (
    id     BIGSERIAL PRIMARY KEY,
    at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor  TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    detail JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_at_idx ON portal.audit_log (at DESC);
"""


# ── Passwords and secrets ────────────────────────────────────────────────────

def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str | None) -> bool:
    try:
        _, salt, digest = (stored or "").split("$")
    except ValueError:
        return False
    candidate = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1)
    return hmac.compare_digest(candidate.hex(), digest)


def _jwt_secret() -> str:
    return os.environ["JWT_SECRET"]


def _fernet() -> Fernet:
    # Derived from JWT_SECRET: rotating JWT_SECRET means re-entering IdP client secrets.
    key = hashlib.sha256(f"itsm-idp-secrets:{_jwt_secret()}".encode()).digest()
    return Fernet(base64.urlsafe_b64encode(key))


def encrypt(value: str) -> str:
    return _fernet().encrypt(value.encode()).decode()


def decrypt(value: str | None) -> str:
    if not value:
        return ""
    try:
        return _fernet().decrypt(value.encode()).decode()
    except InvalidToken:
        log.error("Could not decrypt a stored IdP secret (was JWT_SECRET rotated?)")
        return ""


def sign(claims: dict, minutes: int) -> str:
    return jwt.encode({**claims, "exp": int(time.time()) + minutes * 60}, _jwt_secret(), algorithm="HS256")


def unsign(token: str | None) -> dict | None:
    if not token:
        return None
    try:
        return jwt.decode(token, _jwt_secret(), algorithms=["HS256"])
    except jwt.PyJWTError:
        return None


# ── Startup: built-in roles and seed users ───────────────────────────────────

async def bootstrap(pool):
    async with pool.connection() as conn:
        for r in BUILTIN_ROLES:  # created once; admins may change permissions later
            await conn.execute(
                """INSERT INTO portal.roles (key, name, description, team, permissions, builtin)
                   VALUES (%s, %s, %s, %s, %s, true) ON CONFLICT (key) DO UPDATE SET builtin = true""",
                (r["key"], r["name"], r["description"], r["team"], r["permissions"]))
        roles = {row["key"] for row in await (await conn.execute("SELECT key FROM portal.roles")).fetchall()}
        users = json.loads(os.environ.get("SEED_USERS", "[]"))
        for u in users:
            if u.get("role") not in roles:
                log.warning("Seed user %s skipped: unknown role %s", u.get("username"), u.get("role"))
                continue
            await conn.execute(
                """INSERT INTO portal.users (username, name, role, password_hash) VALUES (%s, %s, %s, %s)
                   ON CONFLICT (username) DO NOTHING""",
                (u["username"], u["name"], u["role"], hash_password(u["password"])))
    log.info("Seed users ensured: %s", ", ".join(f"{u['username']} ({u['role']})" for u in users))


app, pool = service_app("ITSM portal", "portal", SCHEMA_SQL, on_startup=bootstrap)


# ── Sessions ─────────────────────────────────────────────────────────────────

_cache: dict[str, tuple[float, Caller | None]] = {}


def invalidate(username: str | None = None) -> None:
    """Drop cached identities so role or account changes apply on the next request."""
    if username is None:
        _cache.clear()
    else:
        _cache.pop(username, None)


async def load_caller(username: str) -> Caller | None:
    hit = _cache.get(username)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """SELECT u.username, u.name, u.disabled, r.team, r.permissions
                 FROM portal.users u JOIN portal.roles r ON r.key = u.role
                WHERE u.username = %s""", (username,))).fetchone()
    caller = None if not row or row["disabled"] else \
        Caller(row["username"], row["name"], row["team"], frozenset(row["permissions"]))
    _cache[username] = (time.monotonic() + CACHE_SECONDS, caller)
    return caller


async def session_of(request: Request) -> Caller | None:
    claims = unsign(request.cookies.get(COOKIE))
    return await load_caller(claims["sub"]) if claims and "sub" in claims else None


def start_session(response: Response, username: str) -> None:
    response.set_cookie(COOKIE, sign({"sub": username}, SESSION_HOURS * 60), max_age=SESSION_HOURS * 3600,
                        httponly=True, samesite="lax", secure=COOKIE_SECURE)


def public_base(request: Request) -> str:
    """External URL of the portal (for OIDC redirect URIs)."""
    return (os.environ.get("PUBLIC_URL") or str(request.base_url)).rstrip("/")


async def audit(conn, actor: str, action: str, target: str | None = None, detail: dict | None = None):
    await conn.execute("INSERT INTO portal.audit_log (actor, action, target, detail) VALUES (%s, %s, %s, %s)",
                       (actor, action, target, Jsonb(detail or {})))
