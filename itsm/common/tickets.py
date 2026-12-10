"""Ticket service factory shared by the incident, request and change services.

Each service owns its own schema (tickets + comments) and type-specific fields
(`details`). Creating a ticket starts a workflow instance in the workflow engine;
the engine then drives the ticket status through /internal/tickets/{id}/status.
"""

import os
from dataclasses import dataclass
from typing import Awaitable, Callable

from fastapi import Depends, HTTPException, Query
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, create_model

from .service import Caller, call_service, get_caller, log, require_perm, require_role, service_app

STATUSES = ("new", "pending_approval", "pending_implementation", "in_progress",
            "resolved", "rejected", "cancelled")


@dataclass
class TicketKind:
    name: str                       # "incident" (also the schema and service name)
    prefix: str                     # "INC"
    label: str                      # "Incident"
    details_model: type[BaseModel]  # type-specific fields
    priority: Callable[[BaseModel], str] | None = None  # -> "P1".."P4"
    # Optional async hook (details, pool, caller) -> (stored details dict, priority); overrides
    # details_model.model_dump + priority, e.g. to validate against a request template.
    prepare: Callable[[BaseModel, object, "Caller"], Awaitable[tuple[dict, str]]] | None = None
    # Optional async hook (ticket row, pool, caller) run after the ticket and its workflow exist.
    after_create: Callable[[dict, object, "Caller"], Awaitable[None]] | None = None
    extra_schema_sql: str = ""
    on_startup: Callable[[object], Awaitable[None]] | None = None


class CommentIn(BaseModel):
    body: str = Field(min_length=1, max_length=5000)


class StatusIn(BaseModel):
    status: str
    workflow_id: int | None = None


def build_ticket_service(kind: TicketKind):
    s = kind.name
    schema_sql = f"""
    CREATE SCHEMA IF NOT EXISTS {s};
    CREATE SEQUENCE IF NOT EXISTS {s}.number_seq START 1001;
    CREATE TABLE IF NOT EXISTS {s}.tickets (
        id             BIGSERIAL PRIMARY KEY,
        number         TEXT UNIQUE NOT NULL,
        title          TEXT NOT NULL,
        description    TEXT NOT NULL DEFAULT '',
        details        JSONB NOT NULL DEFAULT '{{}}',
        priority       TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'new',
        requester      TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        workflow_id    BIGINT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        resolved_at    TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS tickets_requester_idx ON {s}.tickets (requester, created_at DESC);
    CREATE INDEX IF NOT EXISTS tickets_status_idx ON {s}.tickets (status, updated_at DESC);
    CREATE TABLE IF NOT EXISTS {s}.comments (
        id          BIGSERIAL PRIMARY KEY,
        ticket_id   BIGINT NOT NULL REFERENCES {s}.tickets(id) ON DELETE CASCADE,
        author      TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL,
        body        TEXT NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS comments_ticket_idx ON {s}.comments (ticket_id, created_at);
    """
    app, pool = service_app(f"{kind.label} service", s, schema_sql + kind.extra_schema_sql,
                            on_startup=kind.on_startup)
    app.state.pool = pool
    workflow_url = os.environ["WORKFLOW_URL"].rstrip("/")

    NewTicket = create_model(
        f"New{kind.label}",
        title=(str, Field(min_length=3, max_length=200)),
        description=(str, Field(default="", max_length=10000)),
        details=(kind.details_model, ...),
    )

    def present(row: dict) -> dict:
        return {**row, "type": kind.name, "type_label": kind.label}

    async def load(ticket_id: int, caller: Caller) -> dict:
        async with pool.connection() as conn:
            row = await (await conn.execute(f"SELECT * FROM {s}.tickets WHERE id = %s", (ticket_id,))).fetchone()
        if not row or (not caller.can("ticket.view_all") and row["requester"] != caller.username):
            raise HTTPException(404, f"{kind.label} not found")
        return row

    @app.post("/tickets", status_code=201)
    async def create_ticket(body: NewTicket, caller: Caller = Depends(get_caller)):  # type: ignore[valid-type]
        require_perm(caller, "ticket.create")
        if kind.prepare:
            details, priority = await kind.prepare(body.details, pool, caller)
        else:
            details, priority = body.details.model_dump(mode="json"), kind.priority(body.details)
        async with pool.connection() as conn:
            row = await (await conn.execute(
                f"""INSERT INTO {s}.tickets (number, title, description, details, priority, requester, requester_name)
                    VALUES (%s || lpad(nextval('{s}.number_seq')::text, 7, '0'), %s, %s, %s, %s, %s, %s)
                    RETURNING *""",
                (kind.prefix, body.title, body.description, Jsonb(details),
                 priority, caller.username, caller.name),
            )).fetchone()
        try:
            await call_service("POST", f"{workflow_url}/instances", json={
                "ticket_type": kind.name, "ticket_id": row["id"], "ticket_number": row["number"],
                "title": row["title"], "priority": priority,
                "requester": caller.username, "requester_name": caller.name,
            })
        except Exception as e:
            log.error("Could not start workflow for %s: %s", row["number"], e)
            async with pool.connection() as conn:
                await conn.execute(f"DELETE FROM {s}.tickets WHERE id = %s", (row["id"],))
            raise HTTPException(503, "The workflow engine is unavailable, so the ticket was not created. Please try again.")
        log.info("%s %s raised by %s", kind.label, row["number"], caller.username)
        if kind.after_create:
            try:
                await kind.after_create(row, pool, caller)
            except Exception as e:  # the ticket exists; don't fail the request over bookkeeping
                log.error("after_create for %s failed: %s", row["number"], e)
        return present(await load(row["id"], caller))

    @app.get("/tickets")
    async def list_tickets(
        caller: Caller = Depends(get_caller),
        status: str | None = None,
        q: str | None = None,
        mine: bool = False,
        limit: int = Query(200, ge=1, le=500),
    ):
        where, params = [], []
        if mine or not caller.can("ticket.view_all"):
            where.append("requester = %s")
            params.append(caller.username)
        if status:
            where.append("status = ANY(%s)")
            params.append(status.split(","))
        if q:
            where.append("(title ILIKE %s OR number ILIKE %s OR description ILIKE %s)")
            params += [f"%{q}%"] * 3
        sql = f"SELECT * FROM {s}.tickets"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY updated_at DESC LIMIT %s"
        async with pool.connection() as conn:
            rows = await (await conn.execute(sql, (*params, limit))).fetchall()
        return [present(r) for r in rows]

    @app.get("/tickets/{ticket_id}")
    async def get_ticket(ticket_id: int, caller: Caller = Depends(get_caller)):
        return present(await load(ticket_id, caller))

    @app.get("/tickets/{ticket_id}/comments")
    async def list_comments(ticket_id: int, caller: Caller = Depends(get_caller)):
        await load(ticket_id, caller)
        async with pool.connection() as conn:
            return await (await conn.execute(
                f"SELECT * FROM {s}.comments WHERE ticket_id = %s ORDER BY created_at", (ticket_id,))).fetchall()

    @app.post("/tickets/{ticket_id}/comments", status_code=201)
    async def add_comment(ticket_id: int, body: CommentIn, caller: Caller = Depends(get_caller)):
        await load(ticket_id, caller)
        async with pool.connection() as conn:
            row = await (await conn.execute(
                f"""INSERT INTO {s}.comments (ticket_id, author, author_name, author_role, body)
                    VALUES (%s, %s, %s, %s, %s) RETURNING *""",
                (ticket_id, caller.username, caller.name, caller.role, body.body))).fetchone()
            await conn.execute(f"UPDATE {s}.tickets SET updated_at = now() WHERE id = %s", (ticket_id,))
        return row

    @app.post("/tickets/{ticket_id}/cancel")
    async def cancel_ticket(ticket_id: int, caller: Caller = Depends(get_caller)):
        row = await load(ticket_id, caller)
        if row["requester"] != caller.username:
            raise HTTPException(403, "Only the requester can cancel this ticket")
        if row["status"] != "pending_approval" or not row["workflow_id"]:
            raise HTTPException(409, "Only tickets still awaiting security approval can be cancelled")
        await call_service("POST", f"{workflow_url}/instances/{row['workflow_id']}/cancel", caller=caller)
        return present(await load(ticket_id, caller))

    @app.post("/internal/tickets/{ticket_id}/status", include_in_schema=False)
    async def set_status(ticket_id: int, body: StatusIn, caller: Caller = Depends(get_caller)):
        require_role(caller, "system")
        if body.status not in STATUSES:
            raise HTTPException(422, f"Unknown status {body.status}")
        async with pool.connection() as conn:
            row = await (await conn.execute(
                f"""UPDATE {s}.tickets
                       SET status = %s, updated_at = now(),
                           workflow_id = COALESCE(%s, workflow_id),
                           resolved_at = CASE WHEN %s IN ('resolved','rejected','cancelled') THEN now() ELSE NULL END
                     WHERE id = %s RETURNING id, number, status""",
                (body.status, body.workflow_id, body.status, ticket_id))).fetchone()
        if not row:
            raise HTTPException(404, "Ticket not found")
        return row

    return app
