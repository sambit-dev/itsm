"""Workflow engine.

Runs a workflow instance per ticket from a step definition stored in the database.
Each step creates a task for a team; approving/completing a task opens the next step,
rejecting it ends the workflow. Every transition is recorded as an event, and the
owning ticket service is told the new ticket status.

Default definition (all ticket types):
    submitted -> Security approval (security, approve/reject)
              -> Network implementation (network, start/complete)
              -> resolved
"""
from __future__ import annotations

import os
from typing import Literal

from fastapi import Depends, HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from itsm.common.service import (SYSTEM, Caller, call_service, get_caller, log, require_perm,
                                 require_role, service_app)

WORK_PERMISSIONS = ("workflow.approve", "workflow.implement")
STEP_PERMISSION = {"approval": "workflow.approve", "task": "workflow.implement"}

DEFAULT_KEY = "security-approval-network-implementation"
DEFINITIONS = [{
    "key": DEFAULT_KEY,
    "name": "Security approval, then network implementation",
    "spec": {
        "steps": [
            {"key": "security_approval", "name": "Security approval", "team": "security",
             "kind": "approval", "permission": "workflow.approve", "status": "pending_approval"},
            {"key": "network_implementation", "name": "Network implementation", "team": "network",
             "kind": "task", "permission": "workflow.implement", "status": "pending_implementation",
             "working_status": "in_progress"},
        ],
        "completed_status": "resolved",
        "rejected_status": "rejected",
        "cancelled_status": "cancelled",
    },
}]

TICKET_SERVICES = {
    "incident": os.environ.get("INCIDENT_URL", "http://incident:8000"),
    "request": os.environ.get("REQUEST_URL", "http://request:8000"),
    "change": os.environ.get("CHANGE_URL", "http://change:8000"),
    "support": os.environ.get("SUPPORT_URL", "http://support:8000"),
}

SCHEMA_SQL = """
CREATE SCHEMA IF NOT EXISTS workflow;
CREATE TABLE IF NOT EXISTS workflow.definitions (
    key        TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    spec       JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workflow.instances (
    id             BIGSERIAL PRIMARY KEY,
    definition_key TEXT NOT NULL REFERENCES workflow.definitions(key),
    ticket_type    TEXT NOT NULL,
    ticket_id      BIGINT NOT NULL,
    ticket_number  TEXT NOT NULL,
    title          TEXT NOT NULL,
    priority       TEXT NOT NULL,
    requester      TEXT NOT NULL,
    requester_name TEXT NOT NULL,
    state          TEXT NOT NULL DEFAULT 'running',   -- running | completed | rejected | cancelled
    current_step   TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (ticket_type, ticket_id)
);
CREATE TABLE IF NOT EXISTS workflow.tasks (
    id            BIGSERIAL PRIMARY KEY,
    instance_id   BIGINT NOT NULL REFERENCES workflow.instances(id) ON DELETE CASCADE,
    step_key      TEXT NOT NULL,
    step_name     TEXT NOT NULL,
    team          TEXT NOT NULL,
    kind          TEXT NOT NULL,                      -- approval | task
    status        TEXT NOT NULL DEFAULT 'open',       -- open | in_progress | approved | rejected | completed | cancelled
    assignee      TEXT,
    assignee_name TEXT,
    note          TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at    TIMESTAMPTZ,
    completed_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tasks_queue_idx ON workflow.tasks (team, status, created_at);
CREATE INDEX IF NOT EXISTS tasks_instance_idx ON workflow.tasks (instance_id);
CREATE TABLE IF NOT EXISTS workflow.events (
    id          BIGSERIAL PRIMARY KEY,
    instance_id BIGINT NOT NULL REFERENCES workflow.instances(id) ON DELETE CASCADE,
    at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor       TEXT NOT NULL,
    actor_name  TEXT NOT NULL,
    actor_role  TEXT NOT NULL,
    action      TEXT NOT NULL,
    step_name   TEXT,
    note        TEXT
);
CREATE INDEX IF NOT EXISTS events_instance_idx ON workflow.events (instance_id, at);
"""


async def seed_definitions(pool):
    async with pool.connection() as conn:
        for d in DEFINITIONS:
            await conn.execute(
                """INSERT INTO workflow.definitions (key, name, spec) VALUES (%s, %s, %s)
                   ON CONFLICT (key) DO UPDATE SET name = excluded.name, spec = excluded.spec, updated_at = now()""",
                (d["key"], d["name"], Jsonb(d["spec"])))


app, pool = service_app("Workflow engine", "workflow", SCHEMA_SQL, on_startup=seed_definitions)


class StartIn(BaseModel):
    ticket_type: Literal["incident", "request", "change", "support"]
    ticket_id: int
    ticket_number: str
    title: str
    priority: str
    requester: str
    requester_name: str
    definition_key: str = DEFAULT_KEY


class DecisionIn(BaseModel):
    action: Literal["approve", "reject", "complete"]
    note: str = Field(default="", max_length=5000)


# ── Engine internals ─────────────────────────────────────────────────────────

async def _spec(conn, key: str) -> dict:
    row = await (await conn.execute("SELECT spec FROM workflow.definitions WHERE key = %s", (key,))).fetchone()
    if not row:
        raise HTTPException(422, f"Unknown workflow definition {key}")
    return row["spec"]


async def _event(conn, instance_id: int, who: Caller, action: str, step_name: str | None = None, note: str | None = None):
    await conn.execute(
        """INSERT INTO workflow.events (instance_id, actor, actor_name, actor_role, action, step_name, note)
           VALUES (%s, %s, %s, %s, %s, %s, %s)""",
        (instance_id, who.username, who.name, who.role, action, step_name, note or None))


async def _open_step(conn, instance_id: int, spec: dict, index: int) -> str:
    step = spec["steps"][index]
    await conn.execute(
        """INSERT INTO workflow.tasks (instance_id, step_key, step_name, team, kind)
           VALUES (%s, %s, %s, %s, %s)""",
        (instance_id, step["key"], step["name"], step["team"], step["kind"]))
    await conn.execute("UPDATE workflow.instances SET current_step = %s, updated_at = now() WHERE id = %s",
                       (step["key"], instance_id))
    await _event(conn, instance_id, SYSTEM, "step_opened", step["name"], f"Assigned to the {step['team']} team")
    return step["status"]


async def _finish(conn, instance_id: int, state: str):
    await conn.execute(
        "UPDATE workflow.instances SET state = %s, current_step = NULL, updated_at = now() WHERE id = %s",
        (state, instance_id))


async def _notify(ticket_type: str, ticket_id: int, status: str, instance_id: int):
    """Tell the owning ticket service its new status (after the transaction committed)."""
    try:
        await call_service("POST", f"{TICKET_SERVICES[ticket_type]}/internal/tickets/{ticket_id}/status",
                           json={"status": status, "workflow_id": instance_id})
    except Exception as e:  # the workflow state is the source of truth; the portal shows both
        log.error("Could not update %s %s to %s: %s", ticket_type, ticket_id, status, e)


def _step_index(spec: dict, key: str) -> int:
    return next(i for i, s in enumerate(spec["steps"]) if s["key"] == key)


def _check_worker(caller: Caller, task: dict) -> None:
    """The caller must be on the task's team and hold the step's permission."""
    if caller.team != task["team"]:
        raise HTTPException(403, f"This task belongs to the {task['team']} team")
    require_perm(caller, STEP_PERMISSION[task["kind"]])


async def _locked_task(conn, task_id: int) -> tuple[dict, dict]:
    task = await (await conn.execute("SELECT * FROM workflow.tasks WHERE id = %s FOR UPDATE", (task_id,))).fetchone()
    if not task:
        raise HTTPException(404, "Task not found")
    inst = await (await conn.execute("SELECT * FROM workflow.instances WHERE id = %s FOR UPDATE",
                                     (task["instance_id"],))).fetchone()
    return task, inst


# ── API ──────────────────────────────────────────────────────────────────────

@app.get("/definitions")
async def list_definitions(caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        return await (await conn.execute("SELECT * FROM workflow.definitions ORDER BY key")).fetchall()


@app.post("/instances", status_code=201)
async def start_instance(body: StartIn, caller: Caller = Depends(get_caller)):
    require_role(caller, "system")
    async with pool.connection() as conn:
        async with conn.transaction():
            spec = await _spec(conn, body.definition_key)
            inst = await (await conn.execute(
                """INSERT INTO workflow.instances (definition_key, ticket_type, ticket_id, ticket_number, title,
                                                  priority, requester, requester_name)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                   ON CONFLICT (ticket_type, ticket_id) DO NOTHING RETURNING *""",
                (body.definition_key, body.ticket_type, body.ticket_id, body.ticket_number, body.title,
                 body.priority, body.requester, body.requester_name))).fetchone()
            if not inst:
                raise HTTPException(409, "A workflow already exists for this ticket")
            await _event(conn, inst["id"], Caller(body.requester, body.requester_name, "user"), "submitted")
            status = await _open_step(conn, inst["id"], spec, 0)
    await _notify(body.ticket_type, body.ticket_id, status, inst["id"])
    return inst


@app.get("/instances/by-ticket/{ticket_type}/{ticket_id}")
async def instance_for_ticket(ticket_type: str, ticket_id: int, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        inst = await (await conn.execute(
            "SELECT * FROM workflow.instances WHERE ticket_type = %s AND ticket_id = %s",
            (ticket_type, ticket_id))).fetchone()
        if not inst or (not caller.is_staff and inst["requester"] != caller.username):
            raise HTTPException(404, "Workflow not found")
        spec = await _spec(conn, inst["definition_key"])
        tasks = await (await conn.execute(
            "SELECT * FROM workflow.tasks WHERE instance_id = %s ORDER BY id", (inst["id"],))).fetchall()
        events = await (await conn.execute(
            "SELECT * FROM workflow.events WHERE instance_id = %s ORDER BY at, id", (inst["id"],))).fetchall()
    return {"instance": inst, "steps": spec["steps"], "tasks": tasks, "events": events}


@app.get("/tasks")
async def task_queue(
    caller: Caller = Depends(get_caller),
    team: str | None = None,
    status: str = "open,in_progress",
    mine: bool = False,
):
    require_perm(caller, *WORK_PERMISSIONS)
    team = team or caller.team
    if caller.role != "system" and team != caller.team:
        raise HTTPException(403, "You can only see your own team's queue")
    sql = """SELECT t.*, i.ticket_type, i.ticket_id, i.ticket_number, i.title, i.priority,
                    i.requester, i.requester_name, i.created_at AS ticket_created_at
               FROM workflow.tasks t JOIN workflow.instances i ON i.id = t.instance_id
              WHERE t.team = %s AND t.status = ANY(%s)"""
    params: list = [team, status.split(",")]
    if mine:
        sql += " AND t.assignee = %s"
        params.append(caller.username)
    sql += " ORDER BY i.priority, t.created_at LIMIT 500"
    async with pool.connection() as conn:
        return await (await conn.execute(sql, params)).fetchall()


@app.get("/stats")
async def stats(caller: Caller = Depends(get_caller)):
    require_perm(caller, *WORK_PERMISSIONS)
    team = caller.team
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """SELECT count(*) FILTER (WHERE status = 'open')                    AS open,
                      count(*) FILTER (WHERE status = 'in_progress')             AS in_progress,
                      count(*) FILTER (WHERE status IN ('approved','completed')
                                       AND completed_at > now() - interval '7 days') AS done_7d,
                      count(*) FILTER (WHERE status = 'rejected'
                                       AND completed_at > now() - interval '7 days') AS rejected_7d
                 FROM workflow.tasks WHERE team = %s""", (team,))).fetchone()
    return {"team": team, **row}


@app.post("/tasks/{task_id}/start")
async def start_task(task_id: int, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        async with conn.transaction():
            task, inst = await _locked_task(conn, task_id)
            _check_worker(caller, task)
            if task["kind"] != "task" or task["status"] != "open" or inst["state"] != "running":
                raise HTTPException(409, "This task can't be started")
            spec = await _spec(conn, inst["definition_key"])
            step = spec["steps"][_step_index(spec, task["step_key"])]
            await conn.execute(
                """UPDATE workflow.tasks SET status = 'in_progress', assignee = %s, assignee_name = %s,
                          started_at = now() WHERE id = %s""",
                (caller.username, caller.name, task_id))
            await conn.execute("UPDATE workflow.instances SET updated_at = now() WHERE id = %s", (inst["id"],))
            await _event(conn, inst["id"], caller, "started", task["step_name"])
    await _notify(inst["ticket_type"], inst["ticket_id"], step.get("working_status", step["status"]), inst["id"])
    return {"ok": True}


@app.post("/tasks/{task_id}/decision")
async def decide(task_id: int, body: DecisionIn, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        async with conn.transaction():
            task, inst = await _locked_task(conn, task_id)
            _check_worker(caller, task)
            if task["status"] not in ("open", "in_progress") or inst["state"] != "running":
                raise HTTPException(409, "This task has already been actioned")
            allowed = {"approval": ("approve", "reject"), "task": ("complete",)}[task["kind"]]
            if body.action not in allowed:
                raise HTTPException(422, f"A {task['kind']} task accepts: {', '.join(allowed)}")
            if body.action == "reject" and not body.note.strip():
                raise HTTPException(422, "Please give a reason for the rejection")

            spec = await _spec(conn, inst["definition_key"])
            task_status = {"approve": "approved", "reject": "rejected", "complete": "completed"}[body.action]
            await conn.execute(
                """UPDATE workflow.tasks SET status = %s, note = %s, completed_at = now(),
                          assignee = COALESCE(assignee, %s), assignee_name = COALESCE(assignee_name, %s),
                          started_at = COALESCE(started_at, now())
                    WHERE id = %s""",
                (task_status, body.note or None, caller.username, caller.name, task_id))
            await _event(conn, inst["id"], caller, task_status, task["step_name"], body.note)

            if body.action == "reject":
                await _finish(conn, inst["id"], "rejected")
                ticket_status = spec["rejected_status"]
            else:
                nxt = _step_index(spec, task["step_key"]) + 1
                if nxt < len(spec["steps"]):
                    ticket_status = await _open_step(conn, inst["id"], spec, nxt)
                else:
                    await _finish(conn, inst["id"], "completed")
                    await _event(conn, inst["id"], SYSTEM, "completed")
                    ticket_status = spec["completed_status"]
    await _notify(inst["ticket_type"], inst["ticket_id"], ticket_status, inst["id"])
    log.info("%s: %s %s by %s", inst["ticket_number"], task["step_name"], task_status, caller.username)
    return {"ok": True, "ticket_status": ticket_status}


@app.post("/instances/{instance_id}/cancel")
async def cancel(instance_id: int, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        async with conn.transaction():
            inst = await (await conn.execute(
                "SELECT * FROM workflow.instances WHERE id = %s FOR UPDATE", (instance_id,))).fetchone()
            if not inst:
                raise HTTPException(404, "Workflow not found")
            if caller.role != "system" and caller.username != inst["requester"]:
                raise HTTPException(403, "Only the requester can cancel")
            spec = await _spec(conn, inst["definition_key"])
            if inst["state"] != "running" or inst["current_step"] != spec["steps"][0]["key"]:
                raise HTTPException(409, "Only tickets still awaiting the first approval can be cancelled")
            await conn.execute(
                """UPDATE workflow.tasks SET status = 'cancelled', completed_at = now()
                    WHERE instance_id = %s AND status IN ('open','in_progress')""", (instance_id,))
            await _finish(conn, instance_id, "cancelled")
            await _event(conn, instance_id, caller, "cancelled")
    await _notify(inst["ticket_type"], inst["ticket_id"], spec["cancelled_status"], instance_id)
    return {"ok": True}
