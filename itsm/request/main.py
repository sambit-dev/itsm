"""Service request service: requests raised from admin-defined templates (the catalogue).

Each template is a form (see itsm.common.templates). A request stores the template it
came from and the answers with their labels. Admins (admin.templates) manage templates
here, by hand or through the AI assistant.
"""
from typing import Any, Literal

from fastapi import Depends, HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from itsm.common.service import Caller, get_caller, require_perm
from itsm.common.templates import SEED_TEMPLATES, TemplateSpec, validate_answers
from itsm.common.tickets import TicketKind, build_ticket_service

TEMPLATES_SQL = """
CREATE TABLE IF NOT EXISTS request.templates (
    key         TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL DEFAULT 'other',
    fields      JSONB NOT NULL,
    active      BOOLEAN NOT NULL DEFAULT true,
    source      TEXT NOT NULL DEFAULT 'manual',      -- seed | manual | assistant
    created_by  TEXT NOT NULL,
    updated_by  TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
"""

PRIORITY = {"high": "P2", "medium": "P3", "low": "P4"}


class RequestDetails(BaseModel):
    template: str = Field(min_length=1, max_length=64)
    fields: dict[str, Any] = Field(default_factory=dict)
    urgency: Literal["low", "medium", "high"] = "medium"


async def seed_templates(pool):
    async with pool.connection() as conn:
        n = (await (await conn.execute("SELECT count(*) AS n FROM request.templates")).fetchone())["n"]
        if n:
            return
        for t in SEED_TEMPLATES:
            spec = TemplateSpec(**t)
            await conn.execute(
                """INSERT INTO request.templates (key, name, description, category, fields, source, created_by, updated_by)
                   VALUES (%s, %s, %s, %s, %s, 'seed', 'system', 'system')""",
                (spec.key, spec.name, spec.description, spec.category,
                 Jsonb([f.model_dump() for f in spec.fields])))


async def prepare(details: RequestDetails, pool, caller=None) -> tuple[dict, str]:
    async with pool.connection() as conn:
        tpl = await (await conn.execute(
            "SELECT * FROM request.templates WHERE key = %s AND active", (details.template,))).fetchone()
    if not tpl:
        raise HTTPException(422, f"Unknown or inactive request template '{details.template}'")
    answers, errors = validate_answers(tpl["fields"], details.fields)
    if errors:
        raise HTTPException(422, "; ".join(errors))
    return ({"template": tpl["key"], "template_name": tpl["name"], "urgency": details.urgency,
             "answers": answers}, PRIORITY[details.urgency])


app = build_ticket_service(TicketKind(
    name="request", prefix="REQ", label="Request", details_model=RequestDetails,
    prepare=prepare, extra_schema_sql=TEMPLATES_SQL, on_startup=seed_templates,
))
pool = app.state.pool


# ── Template catalogue ───────────────────────────────────────────────────────

class TemplateIn(TemplateSpec):
    active: bool = True
    source: Literal["manual", "assistant"] = "manual"


def _row(spec: TemplateIn) -> tuple:
    return (spec.name, spec.description, spec.category, Jsonb([f.model_dump() for f in spec.fields]), spec.active)


@app.get("/templates")
async def list_templates(include_inactive: bool = False, caller: Caller = Depends(get_caller)):
    sql = "SELECT * FROM request.templates"
    if not (include_inactive and caller.can("admin.templates")):
        sql += " WHERE active"
    sql += " ORDER BY category, name"
    async with pool.connection() as conn:
        return await (await conn.execute(sql)).fetchall()


@app.get("/templates/{key}")
async def get_template(key: str, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        row = await (await conn.execute("SELECT * FROM request.templates WHERE key = %s", (key,))).fetchone()
    if not row or (not row["active"] and not caller.can("admin.templates")):
        raise HTTPException(404, "Template not found")
    return row


@app.post("/templates", status_code=201)
async def create_template(spec: TemplateIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """INSERT INTO request.templates (key, name, description, category, fields, active, source, created_by, updated_by)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (key) DO NOTHING RETURNING *""",
            (spec.key, *_row(spec), spec.source, caller.username, caller.username))).fetchone()
    if not row:
        raise HTTPException(409, f"A template with key '{spec.key}' already exists")
    return row


@app.put("/templates/{key}")
async def update_template(key: str, spec: TemplateIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    if spec.key != key:
        raise HTTPException(422, "The template key can't be changed")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """UPDATE request.templates SET name = %s, description = %s, category = %s, fields = %s, active = %s,
                      updated_by = %s, updated_at = now()
                WHERE key = %s RETURNING *""",
            (*_row(spec), caller.username, key))).fetchone()
    if not row:
        raise HTTPException(404, "Template not found")
    return row
