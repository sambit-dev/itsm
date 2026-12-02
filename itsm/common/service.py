"""Shared plumbing for every ITSM microservice.

- PostgreSQL: one database, one schema per service, async connection pool.
- Caller identity: services sit behind the portal (gateway). The portal authenticates
  the user and forwards X-User / X-User-Name / X-Role (the user's team) / X-Permissions
  plus a shared internal token; services reject any request without that token.
  Service-to-service calls use the "system" role, which holds every permission.
"""
from __future__ import annotations

import asyncio
import hmac
import logging
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Awaitable, Callable
from urllib.parse import quote, unquote

import httpx
import psycopg
from fastapi import FastAPI, Header, HTTPException
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("itsm")

TEAMS = ("user", "security", "network", "admin", "system")


# ── Caller identity ──────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Caller:
    username: str
    name: str
    role: str                                  # the caller's team: user | security | network | admin | system
    permissions: frozenset[str] = field(default_factory=frozenset)

    @property
    def team(self) -> str:
        return self.role

    def can(self, permission: str) -> bool:
        return self.role == "system" or permission in self.permissions

    @property
    def is_staff(self) -> bool:
        """May see every ticket, not only their own."""
        return self.can("ticket.view_all")


async def get_caller(
    x_internal_token: str = Header(default=""),
    x_user: str = Header(default=""),
    x_user_name: str = Header(default=""),
    x_role: str = Header(default=""),
    x_permissions: str = Header(default=""),
) -> Caller:
    if not x_internal_token or not hmac.compare_digest(x_internal_token, os.environ["INTERNAL_TOKEN"]):
        raise HTTPException(401, "Missing or invalid internal token")
    if x_role not in TEAMS or not x_user:
        raise HTTPException(401, "Missing caller identity")
    perms = frozenset(p for p in x_permissions.split(",") if p)
    return Caller(unquote(x_user), unquote(x_user_name) or unquote(x_user), x_role, perms)


def require_role(caller: Caller, *roles: str) -> None:
    if caller.role not in roles:
        raise HTTPException(403, f"This action needs one of the roles: {', '.join(roles)}")


def require_perm(caller: Caller, *permissions: str) -> None:
    """Allow the call if the caller holds any of the permissions."""
    if not any(caller.can(p) for p in permissions):
        raise HTTPException(403, f"You need the permission {' or '.join(permissions)}")


def identity_headers(caller: Caller) -> dict[str, str]:
    return {
        "X-Internal-Token": os.environ["INTERNAL_TOKEN"],
        "X-User": quote(caller.username),
        "X-User-Name": quote(caller.name),
        "X-Role": caller.role,
        "X-Permissions": ",".join(sorted(caller.permissions)),
    }


SYSTEM = Caller("system", "ITSM system", "system")


async def call_service(method: str, url: str, caller: Caller = SYSTEM, json: dict | None = None,
                       timeout: float = 10.0) -> dict:
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.request(method, url, json=json, headers=identity_headers(caller))
    if resp.status_code >= 400:
        detail = resp.json().get("detail") if resp.headers.get("content-type", "").startswith("application/json") else resp.text
        raise HTTPException(resp.status_code, detail or f"{method} {url} failed")
    return resp.json() if resp.content else {}


# ── Database ─────────────────────────────────────────────────────────────────

async def _wait_for_db(dsn: str, attempts: int = 90) -> None:
    for attempt in range(1, attempts + 1):
        try:
            conn = await psycopg.AsyncConnection.connect(dsn, connect_timeout=3)
            await conn.close()
            return
        except psycopg.OperationalError as e:
            if attempt % 5 == 1:
                log.info("Waiting for PostgreSQL (%s)", str(e).strip().splitlines()[0])
            await asyncio.sleep(2)
    raise RuntimeError("PostgreSQL did not become reachable")


def simple_app(title: str) -> FastAPI:
    """FastAPI app for a service without a database (/healthz only reports the process)."""
    app = FastAPI(title=title)

    @app.get("/healthz", include_in_schema=False)
    async def healthz():
        return {"status": "ok", "service": title, "version": os.getenv("APP_VERSION", "dev")}

    return app


def service_app(
    title: str,
    schema: str,
    schema_sql: str,
    on_startup: Callable[[AsyncConnectionPool], Awaitable[None]] | None = None,
) -> tuple[FastAPI, AsyncConnectionPool]:
    """FastAPI app with a connection pool, schema bootstrap and /healthz."""
    dsn = os.environ["DATABASE_URL"]
    pool = AsyncConnectionPool(
        dsn,
        min_size=1,
        max_size=int(os.getenv("DB_POOL_MAX", "5")),
        open=False,
        kwargs={"row_factory": dict_row, "autocommit": True},
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        await _wait_for_db(dsn)
        await pool.open(wait=True)
        async with pool.connection() as conn, conn.transaction():
            # Serialise schema creation across replicas of the same service.
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (f"itsm-schema-{schema}",))
            await conn.execute(schema_sql)
        if on_startup:
            await on_startup(pool)
        log.info("%s ready", title)
        yield
        await pool.close()

    app = FastAPI(title=title, lifespan=lifespan)

    @app.get("/healthz", include_in_schema=False)
    async def healthz():
        async with pool.connection() as conn:
            await conn.execute("SELECT 1")
        return {"status": "ok", "service": title, "version": os.getenv("APP_VERSION", "dev")}

    return app, pool
