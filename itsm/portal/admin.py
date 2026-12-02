"""Admin API (/api/admin/...): users, roles (RBAC), sign-in providers, audit log.

Every change is written to portal.audit_log. Safeguard: at least one enabled user must
keep a role holding admin.users and admin.roles, so administrators can't lock themselves out.
"""
import re
import secrets
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, field_validator

from itsm.common.rbac import ADMIN_CORE, PERMISSIONS, TEAMS
from itsm.common.service import Caller, require_perm

from . import core
from .oidc import discover, redirect_uri

router = APIRouter(prefix="/api/admin")


async def admin(request: Request, *permissions: str) -> Caller:
    caller = await core.session_of(request)
    if not caller:
        raise HTTPException(401, "Not signed in")
    require_perm(caller, *permissions)
    return caller


async def ensure_admin_remains(conn) -> None:
    row = await (await conn.execute(
        """SELECT count(*) AS n FROM portal.users u JOIN portal.roles r ON r.key = u.role
            WHERE NOT u.disabled AND r.permissions @> %s""", (list(ADMIN_CORE),))).fetchone()
    if row["n"] == 0:
        raise HTTPException(409, "This would leave no enabled user able to manage users and roles")


async def role_exists(conn, key: str) -> None:
    if not await (await conn.execute("SELECT 1 FROM portal.roles WHERE key = %s", (key,))).fetchone():
        raise HTTPException(422, f"Unknown role '{key}'")


@router.get("/meta")
async def meta(request: Request):
    await admin(request, "admin.users", "admin.roles", "admin.identity")
    return {"permissions": PERMISSIONS, "teams": TEAMS}


# ── Roles ────────────────────────────────────────────────────────────────────

class RoleIn(BaseModel):
    key: str = Field(pattern=r"^[a-z][a-z0-9-]{1,39}$")
    name: str = Field(min_length=2, max_length=60)
    description: str = Field(default="", max_length=300)
    team: Literal["user", "security", "network", "admin"]
    permissions: list[str] = Field(default_factory=list)

    @field_validator("permissions")
    @classmethod
    def known(cls, perms):
        unknown = sorted(set(perms) - set(PERMISSIONS))
        if unknown:
            raise ValueError(f"unknown permissions: {', '.join(unknown)}")
        return sorted(set(perms))


@router.get("/roles")
async def list_roles(request: Request):
    await admin(request, "admin.roles", "admin.users", "admin.identity")
    async with core.pool.connection() as conn:
        return await (await conn.execute(
            """SELECT r.*, (SELECT count(*) FROM portal.users u WHERE u.role = r.key) AS users
                 FROM portal.roles r ORDER BY r.builtin DESC, r.team, r.name""")).fetchall()


@router.post("/roles", status_code=201)
async def create_role(body: RoleIn, request: Request):
    caller = await admin(request, "admin.roles")
    async with core.pool.connection() as conn, conn.transaction():
        row = await (await conn.execute(
            """INSERT INTO portal.roles (key, name, description, team, permissions) VALUES (%s, %s, %s, %s, %s)
               ON CONFLICT (key) DO NOTHING RETURNING *""",
            (body.key, body.name, body.description, body.team, body.permissions))).fetchone()
        if not row:
            raise HTTPException(409, f"A role '{body.key}' already exists")
        await core.audit(conn, caller.username, "role.created", body.key, body.model_dump())
    return row


@router.put("/roles/{key}")
async def update_role(key: str, body: RoleIn, request: Request):
    caller = await admin(request, "admin.roles")
    if body.key != key:
        raise HTTPException(422, "The role key can't be changed")
    async with core.pool.connection() as conn, conn.transaction():
        old = await (await conn.execute("SELECT * FROM portal.roles WHERE key = %s FOR UPDATE", (key,))).fetchone()
        if not old:
            raise HTTPException(404, "Role not found")
        if old["builtin"] and body.team != old["team"]:
            raise HTTPException(422, "The team of a built-in role can't be changed")
        row = await (await conn.execute(
            """UPDATE portal.roles SET name = %s, description = %s, team = %s, permissions = %s, updated_at = now()
                WHERE key = %s RETURNING *""",
            (body.name, body.description, body.team, body.permissions, key))).fetchone()
        await ensure_admin_remains(conn)
        await core.audit(conn, caller.username, "role.updated", key,
                         {"permissions": {"from": old["permissions"], "to": body.permissions},
                          "team": {"from": old["team"], "to": body.team}})
    core.invalidate()
    return row


@router.delete("/roles/{key}")
async def delete_role(key: str, request: Request):
    caller = await admin(request, "admin.roles")
    async with core.pool.connection() as conn, conn.transaction():
        role = await (await conn.execute("SELECT * FROM portal.roles WHERE key = %s FOR UPDATE", (key,))).fetchone()
        if not role:
            raise HTTPException(404, "Role not found")
        if role["builtin"]:
            raise HTTPException(422, "Built-in roles can't be deleted")
        used = await (await conn.execute("SELECT count(*) AS n FROM portal.users WHERE role = %s", (key,))).fetchone()
        idps = await (await conn.execute(
            """SELECT count(*) AS n FROM portal.identity_providers
                WHERE default_role = %s OR role_mappings @> %s""", (key, Jsonb([{"role": key}])))).fetchone()
        if used["n"] or idps["n"]:
            raise HTTPException(409, f"Role '{key}' is still used by {used['n']} user(s) and {idps['n']} sign-in provider(s)")
        await conn.execute("DELETE FROM portal.roles WHERE key = %s", (key,))
        await core.audit(conn, caller.username, "role.deleted", key)
    return {"ok": True}


# ── Users ────────────────────────────────────────────────────────────────────

class UserIn(BaseModel):
    username: str = Field(pattern=r"^[a-z0-9][a-z0-9._@-]{1,59}$")
    name: str = Field(min_length=1, max_length=100)
    email: str | None = Field(default=None, max_length=200)
    role: str
    password: str | None = Field(default=None, min_length=10, max_length=200)


class UserPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    email: str | None = Field(default=None, max_length=200)
    role: str | None = None
    disabled: bool | None = None


USER_COLUMNS = ("u.username, u.name, u.email, u.role, r.name AS role_name, r.team, u.auth_source, u.disabled, "
                "u.created_at, u.last_login")


@router.get("/users")
async def list_users(request: Request):
    await admin(request, "admin.users")
    async with core.pool.connection() as conn:
        return await (await conn.execute(
            f"SELECT {USER_COLUMNS} FROM portal.users u LEFT JOIN portal.roles r ON r.key = u.role "
            "ORDER BY u.disabled, u.username")).fetchall()


@router.post("/users", status_code=201)
async def create_user(body: UserIn, request: Request):
    caller = await admin(request, "admin.users")
    password = body.password or secrets.token_urlsafe(12)
    async with core.pool.connection() as conn, conn.transaction():
        await role_exists(conn, body.role)
        row = await (await conn.execute(
            """INSERT INTO portal.users (username, name, email, role, password_hash) VALUES (%s, %s, %s, %s, %s)
               ON CONFLICT (username) DO NOTHING RETURNING username""",
            (body.username, body.name, body.email, body.role, core.hash_password(password)))).fetchone()
        if not row:
            raise HTTPException(409, f"User '{body.username}' already exists")
        await core.audit(conn, caller.username, "user.created", body.username, {"role": body.role})
    # The password is returned once so the admin can hand it over.
    return {"username": body.username, "password": None if body.password else password}


@router.patch("/users/{username}")
async def update_user(username: str, body: UserPatch, request: Request):
    caller = await admin(request, "admin.users")
    if body.disabled and username == caller.username:
        raise HTTPException(422, "You can't disable your own account")
    changes = body.model_dump(exclude_none=True)
    if not changes:
        raise HTTPException(422, "Nothing to change")
    async with core.pool.connection() as conn, conn.transaction():
        old = await (await conn.execute("SELECT * FROM portal.users WHERE username = %s FOR UPDATE",
                                        (username,))).fetchone()
        if not old:
            raise HTTPException(404, "User not found")
        if "role" in changes:
            await role_exists(conn, changes["role"])
        sets = ", ".join(f"{k} = %s" for k in changes)
        await conn.execute(f"UPDATE portal.users SET {sets} WHERE username = %s", (*changes.values(), username))
        await ensure_admin_remains(conn)
        await core.audit(conn, caller.username, "user.updated", username,
                         {k: {"from": old[k], "to": v} for k, v in changes.items()})
    core.invalidate(username)
    return {"ok": True}


@router.post("/users/{username}/reset-password")
async def reset_password(username: str, request: Request):
    caller = await admin(request, "admin.users")
    password = secrets.token_urlsafe(12)
    async with core.pool.connection() as conn, conn.transaction():
        user = await (await conn.execute("SELECT auth_source FROM portal.users WHERE username = %s",
                                         (username,))).fetchone()
        if not user:
            raise HTTPException(404, "User not found")
        if user["auth_source"] != "local":
            raise HTTPException(422, "This user signs in through a sign-in provider and has no ITSM password")
        await conn.execute("UPDATE portal.users SET password_hash = %s WHERE username = %s",
                           (core.hash_password(password), username))
        await core.audit(conn, caller.username, "user.password_reset", username)
    return {"username": username, "password": password}


# ── Sign-in providers (OIDC) ─────────────────────────────────────────────────

class RoleMapping(BaseModel):
    value: str = Field(min_length=1, max_length=200)
    role: str


class IdpIn(BaseModel):
    id: str = Field(pattern=r"^[a-z][a-z0-9-]{1,30}$")
    name: str = Field(min_length=2, max_length=60)
    kind: Literal["entra", "google", "okta", "oidc"]
    discovery_url: str = Field(max_length=500)
    client_id: str = Field(min_length=1, max_length=300)
    client_secret: str | None = Field(default=None, max_length=1000)  # empty on update = keep
    scopes: str = Field(default="openid profile email", max_length=300)
    enabled: bool = True
    auto_provision: bool = True
    default_role: str = "user"
    allowed_domains: list[str] = Field(default_factory=list, max_length=50)
    role_claim: str = Field(default="groups", max_length=100)
    role_mappings: list[RoleMapping] = Field(default_factory=list, max_length=100)

    @field_validator("discovery_url")
    @classmethod
    def url(cls, v):
        if not re.match(r"^https?://", v):
            raise ValueError("must start with https:// (http:// only for local testing)")
        return v.strip()

    @field_validator("scopes")
    @classmethod
    def openid_scope(cls, v):
        if "openid" not in v.split():
            raise ValueError("scopes must include openid")
        return v


def _present_idp(row: dict, request: Request) -> dict:
    out = {k: v for k, v in row.items() if k != "client_secret_enc"}
    out["has_secret"] = bool(row["client_secret_enc"])
    out["redirect_uri"] = redirect_uri(request, row["id"])
    return out


async def _check_idp_roles(conn, body: IdpIn):
    for key in {body.default_role, *(m.role for m in body.role_mappings)}:
        await role_exists(conn, key)


@router.get("/idps")
async def list_idps(request: Request):
    await admin(request, "admin.identity")
    async with core.pool.connection() as conn:
        rows = await (await conn.execute("SELECT * FROM portal.identity_providers ORDER BY name")).fetchall()
    return {"providers": [_present_idp(r, request) for r in rows],
            "redirect_uri_template": redirect_uri(request, "<id>")}


@router.post("/idps", status_code=201)
async def create_idp(body: IdpIn, request: Request):
    caller = await admin(request, "admin.identity")
    if not body.client_secret:
        raise HTTPException(422, "A client secret is required")
    async with core.pool.connection() as conn, conn.transaction():
        await _check_idp_roles(conn, body)
        row = await (await conn.execute(
            """INSERT INTO portal.identity_providers (id, name, kind, discovery_url, client_id, client_secret_enc, scopes,
                       enabled, auto_provision, default_role, allowed_domains, role_claim, role_mappings)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (id) DO NOTHING RETURNING *""",
            (body.id, body.name, body.kind, body.discovery_url, body.client_id, core.encrypt(body.client_secret),
             body.scopes, body.enabled, body.auto_provision, body.default_role, body.allowed_domains,
             body.role_claim, Jsonb([m.model_dump() for m in body.role_mappings])))).fetchone()
        if not row:
            raise HTTPException(409, f"A provider '{body.id}' already exists")
        await core.audit(conn, caller.username, "idp.created", body.id,
                         {"kind": body.kind, "discovery_url": body.discovery_url})
    return _present_idp(row, request)


@router.put("/idps/{idp_id}")
async def update_idp(idp_id: str, body: IdpIn, request: Request):
    caller = await admin(request, "admin.identity")
    if body.id != idp_id:
        raise HTTPException(422, "The provider id can't be changed")
    async with core.pool.connection() as conn, conn.transaction():
        await _check_idp_roles(conn, body)
        row = await (await conn.execute(
            """UPDATE portal.identity_providers SET name = %s, kind = %s, discovery_url = %s, client_id = %s,
                      client_secret_enc = COALESCE(%s, client_secret_enc), scopes = %s, enabled = %s,
                      auto_provision = %s, default_role = %s, allowed_domains = %s, role_claim = %s,
                      role_mappings = %s, updated_at = now()
                WHERE id = %s RETURNING *""",
            (body.name, body.kind, body.discovery_url, body.client_id,
             core.encrypt(body.client_secret) if body.client_secret else None, body.scopes, body.enabled,
             body.auto_provision, body.default_role, body.allowed_domains, body.role_claim,
             Jsonb([m.model_dump() for m in body.role_mappings]), idp_id))).fetchone()
        if not row:
            raise HTTPException(404, "Provider not found")
        await core.audit(conn, caller.username, "idp.updated", idp_id,
                         {"enabled": body.enabled, "secret_changed": bool(body.client_secret)})
    return _present_idp(row, request)


@router.delete("/idps/{idp_id}")
async def delete_idp(idp_id: str, request: Request):
    caller = await admin(request, "admin.identity")
    async with core.pool.connection() as conn, conn.transaction():
        users = await (await conn.execute("SELECT count(*) AS n FROM portal.users WHERE auth_source = %s",
                                          (idp_id,))).fetchone()
        if users["n"]:
            raise HTTPException(409, f"{users['n']} user(s) sign in with this provider. Disable it instead")
        deleted = await (await conn.execute("DELETE FROM portal.identity_providers WHERE id = %s RETURNING id",
                                            (idp_id,))).fetchone()
        if not deleted:
            raise HTTPException(404, "Provider not found")
        await core.audit(conn, caller.username, "idp.deleted", idp_id)
    return {"ok": True}


@router.post("/idps/test")
async def test_idp(request: Request, body: dict):
    """Fetch a discovery document to check the URL before saving."""
    await admin(request, "admin.identity")
    url = str(body.get("discovery_url", ""))
    if not re.match(r"^https?://", url):
        raise HTTPException(422, "Enter a discovery URL starting with https://")
    try:
        doc = await discover(url)
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
    return {"ok": True, "issuer": doc["issuer"], "authorization_endpoint": doc["authorization_endpoint"],
            "scopes_supported": doc.get("scopes_supported", [])[:20]}


# ── Audit log ────────────────────────────────────────────────────────────────

@router.get("/audit")
async def audit_log(request: Request, limit: int = 200):
    await admin(request, "admin.audit")
    async with core.pool.connection() as conn:
        return await (await conn.execute(
            "SELECT * FROM portal.audit_log ORDER BY at DESC LIMIT %s", (min(max(limit, 1), 1000),))).fetchall()
