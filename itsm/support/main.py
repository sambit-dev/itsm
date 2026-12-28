"""Support service: AI-assisted support requests for products such as ChatGPT.

Flow for an employee:
  1. Pick a product and describe the problem in the support chat (POST /chat).
  2. The assistant retrieves the most relevant passages of that product's documentation
     (Qwen3-Embedding vectors in Qdrant) and the chat model decides:
       answer   - the documentation answers it: step-by-step reply citing the sources
       clarify  - one short question first
       escalate - not covered by the documentation, or it needs someone to act
                  (licences, workspace settings, access, bugs, billing, a human)
  3. "This solved it" closes the session (POST /sessions/{id}/resolve). Otherwise the
     employee raises a support ticket (SUP…) pre-filled by the assistant, with the whole
     conversation attached; it then goes through the normal workflow.

Admins (admin.templates) manage products: documentation URLs to crawl, internal guidance,
re-indexing, and see how many conversations the assistant resolved vs escalated.
"""
import asyncio
import json
import re
import uuid
from typing import Literal

from fastapi import Depends, HTTPException, Query
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, field_validator

from itsm.common import llm, vectors
from itsm.common.service import Caller, get_caller, log, require_perm
from itsm.common.tickets import TicketKind, build_ticket_service

from . import docs

PRIORITY = {"high": "P2", "medium": "P3", "low": "P4"}
CATEGORIES = ("how-to", "access-licence", "bug", "feature-request", "account", "other")
TOP_K = 6
MIN_SCORE = 0.30            # cosine; below this a passage is treated as unrelated
MAX_TURNS = 12
STALE_SECONDS = 120         # an index run with no heartbeat for this long is considered dead
QUERY_INSTRUCTION = "Instruct: Given an employee's support question about {product}, retrieve documentation passages that answer it\nQuery: "

EXTRA_SQL = """
CREATE TABLE IF NOT EXISTS support.products (
    key              TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    seed_urls        TEXT[] NOT NULL DEFAULT '{}',
    scope            TEXT NOT NULL DEFAULT '',
    max_pages        INTEGER NOT NULL DEFAULT 40,
    guidance         TEXT NOT NULL DEFAULT '',
    active           BOOLEAN NOT NULL DEFAULT true,
    current_gen      TEXT,
    index_status     TEXT NOT NULL DEFAULT 'never',     -- never | running | ready | failed
    index_message    TEXT NOT NULL DEFAULT '',
    index_started_at TIMESTAMPTZ,
    index_heartbeat  TIMESTAMPTZ,                       -- a running index updates this; stale = its pod died
    indexed_at       TIMESTAMPTZ,
    doc_count        INTEGER NOT NULL DEFAULT 0,
    chunk_count      INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT NOT NULL,
    updated_by       TEXT NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS support.documents (
    product   TEXT NOT NULL REFERENCES support.products(key) ON DELETE CASCADE,
    url       TEXT NOT NULL,
    title     TEXT NOT NULL,
    chars     INTEGER NOT NULL,
    chunks    INTEGER NOT NULL,
    PRIMARY KEY (product, url)
);
CREATE TABLE IF NOT EXISTS support.sessions (
    id             UUID PRIMARY KEY,
    product        TEXT NOT NULL REFERENCES support.products(key),
    requester      TEXT NOT NULL,
    requester_name TEXT NOT NULL,
    messages       JSONB NOT NULL DEFAULT '[]',
    ticket_draft   JSONB,
    last_decision  TEXT,
    outcome        TEXT NOT NULL DEFAULT 'open',          -- open | resolved | escalated
    ticket_id      BIGINT,
    ticket_number  TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_product_idx ON support.sessions (product, created_at DESC);
ALTER TABLE support.products ADD COLUMN IF NOT EXISTS index_heartbeat TIMESTAMPTZ;
"""

SEED_PRODUCTS = [{
    "key": "chatgpt", "name": "ChatGPT",
    "description": "ChatGPT Enterprise: GPTs, plugins, projects, agents, connected apps and workspace features.",
    "scope": "https://help.openai.com/en/articles/",
    "max_pages": 60,
    "seed_urls": [
        "https://help.openai.com/en/articles/8554397-creating-and-editing-gpts",
        "https://help.openai.com/en/articles/20001256-plugins-in-chatgpt",
        "https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex",
        "https://help.openai.com/en/articles/11752874-chatgpt-agent",
        "https://help.openai.com/en/articles/10169521-projects-in-chatgpt",
        "https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt",
        "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt",
        "https://help.openai.com/en/articles/20001066-skills-in-chatgpt",
        "https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt",
        "https://help.openai.com/en/articles/8411955-managing-workspace-settings-in-chatgpt-enterprise",
        "https://help.openai.com/en/articles/11750701-managing-feature-access-with-role-based-access-control-in-chatgpt",
    ],
}]


# ── Tickets ──────────────────────────────────────────────────────────────────

class SupportDetails(BaseModel):
    product: str = Field(min_length=1, max_length=48)
    urgency: Literal["low", "medium", "high"] = "medium"
    category: Literal[CATEGORIES] = "how-to"  # type: ignore[valid-type]
    session_id: uuid.UUID | None = None


async def prepare(details: SupportDetails, pool, caller: Caller) -> tuple[dict, str]:
    async with pool.connection() as conn:
        product = await (await conn.execute(
            "SELECT key, name FROM support.products WHERE key = %s AND active", (details.product,))).fetchone()
        if not product:
            raise HTTPException(422, f"Unknown support product '{details.product}'")
        session = None
        if details.session_id:
            session = await (await conn.execute(
                "SELECT * FROM support.sessions WHERE id = %s", (details.session_id,))).fetchone()
            if not session or session["requester"] != caller.username or session["product"] != product["key"]:
                raise HTTPException(422, "That assistant conversation doesn't belong to you or this product")
            if session["outcome"] == "escalated":
                raise HTTPException(409, f"This conversation already became {session['ticket_number']}")
    out = {"product": product["key"], "product_name": product["name"], "urgency": details.urgency,
           "category": details.category}
    if session:
        out["ai_triage"] = {
            "session_id": str(session["id"]),
            "assistant_verdict": session["last_decision"],
            "conversation": [{k: m.get(k) for k in ("role", "content", "decision", "sources") if m.get(k) is not None}
                             for m in session["messages"]],
        }
    return out, PRIORITY[details.urgency]


async def after_create(row: dict, pool, caller: Caller) -> None:
    sid = (row["details"].get("ai_triage") or {}).get("session_id")
    if sid:
        async with pool.connection() as conn:
            await conn.execute(
                """UPDATE support.sessions SET outcome = 'escalated', ticket_id = %s, ticket_number = %s,
                          updated_at = now() WHERE id = %s""", (row["id"], row["number"], sid))


async def on_startup(pool):
    async with pool.connection() as conn:
        n = (await (await conn.execute("SELECT count(*) AS n FROM support.products")).fetchone())["n"]
        if not n:
            for p in SEED_PRODUCTS:
                await conn.execute(
                    """INSERT INTO support.products (key, name, description, seed_urls, scope, max_pages, created_by, updated_by)
                       VALUES (%s, %s, %s, %s, %s, %s, 'system', 'system') ON CONFLICT DO NOTHING""",
                    (p["key"], p["name"], p["description"], p["seed_urls"], p["scope"], p["max_pages"]))
        never = await (await conn.execute(
            "SELECT key FROM support.products WHERE active AND index_status = 'never'")).fetchall()
    if llm.embeddings_configured() and vectors.configured():
        for p in never:   # first start: build the index in the background
            _spawn(p["key"])
        t = asyncio.create_task(_resume_orphans())
        _tasks.add(t)
        t.add_done_callback(_tasks.discard)


async def _resume_orphans():
    """Restart index runs whose pod died (e.g. during a rollout): their heartbeat goes stale."""
    await asyncio.sleep(STALE_SECONDS + 10)
    async with pool.connection() as conn:
        rows = await (await conn.execute(
            f"""SELECT key FROM support.products WHERE index_status = 'running'
                 AND coalesce(index_heartbeat, index_started_at) < now() - interval '{STALE_SECONDS} seconds'""")).fetchall()
    for r in rows:
        log.info("Resuming the interrupted index of %s", r["key"])
        _spawn(r["key"])


app = build_ticket_service(TicketKind(
    name="support", prefix="SUP", label="Support", details_model=SupportDetails,
    prepare=prepare, after_create=after_create, extra_schema_sql=EXTRA_SQL, on_startup=on_startup,
))
pool = app.state.pool
_tasks: set[asyncio.Task] = set()


# ── Indexing ─────────────────────────────────────────────────────────────────

def _spawn(key: str) -> None:
    t = asyncio.create_task(reindex(key))
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def _set(key: str, **cols) -> None:
    sets = ", ".join([f"{k} = %s" for k in cols] + ["index_heartbeat = now()"])
    async with pool.connection() as conn:
        await conn.execute(f"UPDATE support.products SET {sets} WHERE key = %s", (*cols.values(), key))


async def reindex(key: str) -> None:
    """Crawl, chunk, embed and store a product's documentation as a new index generation."""
    async with pool.connection() as conn:   # claim; a run whose heartbeat went stale (pod died) is taken over
        p = await (await conn.execute(
            f"""UPDATE support.products SET index_status = 'running', index_message = 'Starting',
                      index_started_at = now(), index_heartbeat = now()
                WHERE key = %s AND (index_status <> 'running'
                      OR coalesce(index_heartbeat, index_started_at) < now() - interval '{STALE_SECONDS} seconds')
                RETURNING *""", (key,))).fetchone()
    if not p:
        return
    gen = uuid.uuid4().hex[:12]
    try:
        if not (llm.embeddings_configured() and vectors.configured()):
            raise RuntimeError("Embeddings (EMBEDDING_MODEL) and Qdrant (QDRANT_URL) must both be configured")
        scope = p["scope"] or (docs.default_scope(p["seed_urls"][0]) if p["seed_urls"] else "")

        async def progress(n):
            await _set(key, index_message=f"Fetched {n} of up to {p['max_pages']} pages")
        pages, errors = await docs.crawl(p["seed_urls"], scope, p["max_pages"], progress) if p["seed_urls"] else ([], [])
        if p["guidance"].strip():
            pages.append(docs.Page("", f"{p['name']}: service desk guidance", p["guidance"].strip()))
        if not pages:
            raise RuntimeError("No pages could be indexed" + (f": {'; '.join(errors[:3])}" if errors else ""))

        items, doc_rows = [], []
        for page in pages:
            chunks = docs.chunk(page.title, page.text) or [("", page.text[:docs.CHUNK_CHARS])]
            doc_rows.append((page.url, page.title, len(page.text), len(chunks)))
            for heading, text in chunks:
                items.append({"product": key, "gen": gen, "url": page.url, "title": page.title,
                              "heading": heading, "text": text})
        texts = [f"{i['title']}" + (f" — {i['heading']}" if i["heading"] else "") + f"\n{i['text']}" for i in items]
        vecs: list[list[float]] = []
        for b in range(0, len(texts), 32):    # in batches, so the heartbeat keeps going
            await _set(key, index_message=f"Embedding passages: {b} of {len(items)} ({len(pages)} pages)")
            vecs += await llm.embed(texts[b:b + 32])
        await vectors.ensure_collection(len(vecs[0]))
        await vectors.upsert(list(zip(vecs, items)))
        async with pool.connection() as conn, conn.transaction():
            await conn.execute("DELETE FROM support.documents WHERE product = %s", (key,))
            for url, title, chars, n in doc_rows:
                await conn.execute("INSERT INTO support.documents VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING",
                                   (key, url, title, chars, n))
            msg = f"{len(pages)} pages, {len(items)} passages" + (f"; {len(errors)} URLs skipped" if errors else "")
            await conn.execute(
                """UPDATE support.products SET current_gen = %s, index_status = 'ready', index_message = %s,
                          indexed_at = now(), doc_count = %s, chunk_count = %s WHERE key = %s""",
                (gen, msg, len(pages), len(items), key))
        await vectors.delete_product(key, keep_gen=gen)
        log.info("Support product %s indexed: %s", key, msg)
    except Exception as e:
        log.exception("Indexing %s failed", key)
        await _set(key, index_status="failed", index_message=str(e)[:500])
        try:
            await vectors.delete_gen(key, gen)
        except Exception:
            pass


# ── Products (catalogue + admin) ─────────────────────────────────────────────

PUBLIC_COLS = "key, name, description, index_status, doc_count, indexed_at"


class ProductIn(BaseModel):
    key: str = Field(pattern=r"^[a-z][a-z0-9-]{1,47}$")
    name: str = Field(min_length=2, max_length=80)
    description: str = Field(default="", max_length=300)
    seed_urls: list[str] = Field(default_factory=list, max_length=50)
    scope: str = Field(default="", max_length=300)
    max_pages: int = Field(default=40, ge=1, le=300)
    guidance: str = Field(default="", max_length=20000)
    active: bool = True

    @field_validator("seed_urls")
    @classmethod
    def urls(cls, v):
        v = [u.strip() for u in v if u.strip()]
        bad = [u for u in v if not re.match(r"^https?://[^\s/]+", u)]
        if bad:
            raise ValueError(f"not a URL: {bad[0]}")
        return v

    @field_validator("scope")
    @classmethod
    def scope_url(cls, v):
        if v.strip() and not re.match(r"^https?://[^\s/]+", v.strip()):
            raise ValueError("scope must be a URL prefix, e.g. https://help.example.com/en/")
        return v.strip()


@app.get("/products")
async def list_products(include_inactive: bool = False, caller: Caller = Depends(get_caller)):
    admin = include_inactive and caller.can("admin.templates")
    sql = f"SELECT {'*' if admin else PUBLIC_COLS} FROM support.products"
    if not admin:
        sql += " WHERE active"
    async with pool.connection() as conn:
        return await (await conn.execute(sql + " ORDER BY name")).fetchall()


@app.get("/products/{key}")
async def get_product(key: str, caller: Caller = Depends(get_caller)):
    admin = caller.can("admin.templates")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            f"SELECT {'*' if admin else PUBLIC_COLS + ', active'} FROM support.products WHERE key = %s", (key,))).fetchone()
        if not row or (not row["active"] and not admin):
            raise HTTPException(404, "Product not found")
        if admin:
            row["documents"] = await (await conn.execute(
                "SELECT url, title, chars, chunks FROM support.documents WHERE product = %s ORDER BY title", (key,))).fetchall()
    return row


@app.post("/products", status_code=201)
async def create_product(body: ProductIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """INSERT INTO support.products (key, name, description, seed_urls, scope, max_pages, guidance, active,
                                             created_by, updated_by)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT (key) DO NOTHING RETURNING *""",
            (body.key, body.name, body.description, body.seed_urls, body.scope, body.max_pages, body.guidance,
             body.active, caller.username, caller.username))).fetchone()
    if not row:
        raise HTTPException(409, f"A product with key '{body.key}' already exists")
    return row


@app.put("/products/{key}")
async def update_product(key: str, body: ProductIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    if body.key != key:
        raise HTTPException(422, "The product key can't be changed")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """UPDATE support.products SET name = %s, description = %s, seed_urls = %s, scope = %s, max_pages = %s,
                      guidance = %s, active = %s, updated_by = %s, updated_at = now()
                WHERE key = %s RETURNING *""",
            (body.name, body.description, body.seed_urls, body.scope, body.max_pages, body.guidance, body.active,
             caller.username, key))).fetchone()
    if not row:
        raise HTTPException(404, "Product not found")
    return row


@app.post("/products/{key}/reindex", status_code=202)
async def start_reindex(key: str, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            f"""SELECT index_status, coalesce(index_heartbeat, index_started_at) > now() - interval '{STALE_SECONDS} seconds' AS alive
                 FROM support.products WHERE key = %s""", (key,))).fetchone()
    if not row:
        raise HTTPException(404, "Product not found")
    if row["index_status"] == "running" and row["alive"]:
        raise HTTPException(409, "Indexing is already running")
    _spawn(key)
    return {"status": "started"}


@app.get("/status")
async def status(caller: Caller = Depends(get_caller)):
    c = llm.config()
    return {"chat_model": c["model"] or None, "embedding_model": c["embed_model"] or None,
            "vector_store": "qdrant" if vectors.configured() else None,
            "vector_store_reachable": await vectors.healthy() if vectors.configured() else False}


@app.get("/stats")
async def stats(days: int = Query(30, ge=1, le=365), caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    async with pool.connection() as conn:
        return await (await conn.execute(
            """SELECT p.key, p.name,
                      count(s.id) AS conversations,
                      count(s.id) FILTER (WHERE s.outcome = 'resolved') AS resolved_by_ai,
                      count(s.id) FILTER (WHERE s.outcome = 'escalated') AS escalated,
                      count(s.id) FILTER (WHERE s.outcome = 'open') AS abandoned_or_open
                 FROM support.products p
                 LEFT JOIN support.sessions s ON s.product = p.key AND s.created_at > now() - make_interval(days => %s)
                GROUP BY p.key, p.name ORDER BY p.name""", (days,))).fetchall()


# ── The support assistant ────────────────────────────────────────────────────

RESPOND_TOOL = {"type": "function", "function": {
    "name": "respond",
    "description": "Your reply to the employee, with your decision.",
    "parameters": {
        "type": "object",
        "required": ["decision", "message", "sources", "ticket_title", "ticket_summary", "category", "urgency"],
        "properties": {
            "decision": {"type": "string", "enum": ["answer", "clarify", "escalate"]},
            "message": {"type": "string", "description": "What the employee reads. Markdown-free plain text; "
                        "numbered steps on separate lines are fine. Cite passages like [2]."},
            "sources": {"type": "array", "items": {"type": "integer"},
                        "description": "Numbers of the documentation passages the answer relies on"},
            "ticket_title": {"type": "string", "description": "Short title for a support ticket about this problem"},
            "ticket_summary": {"type": "string", "description": "2-5 sentences for the support team: what the "
                               "employee wants, what was tried or suggested, what is still needed"},
            "category": {"type": "string", "enum": list(CATEGORIES)},
            "urgency": {"type": "string", "enum": ["low", "medium", "high"]},
        },
    },
}}

SYSTEM_PROMPT = """You are the {product} support assistant on the IT service desk. Employees ask for help with \
{product}. Before anyone on the support team is involved, you check whether the official documentation already \
answers the question.

Decide, then call the respond tool exactly once:
- "answer": the documentation passages below answer the question. Give a clear, practical answer with \
numbered steps where useful, based ONLY on those passages, and cite them like [1]. Mention prerequisites \
(plan, workspace setting, permission) the passages state. If the documentation says a feature was changed, \
renamed or retired, say so and point to what replaces it.
- "clarify": the question is too vague to search or answer (e.g. you can't tell which feature they mean). \
Ask ONE short question. Don't use this if a reasonable answer is possible.
- "escalate": the passages don't answer it, or the employee needs someone to act: a licence or seat, access \
to a feature an admin must enable, workspace or SSO settings, billing, data deletion, something broken or \
erroring after following the documentation, or they ask for a person. Explain briefly that you're passing it \
to the support team, and what the team will need.

Rules: never invent features, menus, limits or URLs that are not in the passages. Don't claim to have done \
anything. Don't ask for passwords. Keep the message under 200 words. Always fill ticket_title and \
ticket_summary so a ticket can be raised if the employee still needs help.
{guidance}
Documentation passages for this question (best match first):
{passages}"""


class ChatIn(BaseModel):
    product: str = Field(min_length=1, max_length=48)
    message: str = Field(min_length=2, max_length=4000)
    session_id: uuid.UUID | None = None


def _passages_block(hits: list[dict]) -> str:
    if not hits:
        return "(none: nothing in the documentation matched this question)"
    return "\n\n".join(
        f"[{i}] {h['title']}{' — ' + h['heading'] if h['heading'] else ''}"
        f"{' (' + h['url'] + ')' if h['url'] else ' (internal service desk guidance)'}\n{h['text']}"
        for i, h in enumerate(hits, 1))


def _plain(text: str) -> str:
    """The chat shows plain text: drop Markdown emphasis and heading marks the model may add."""
    text = re.sub(r"\*\*(.+?)\*\*|__(.+?)__", lambda m: m.group(1) or m.group(2), text)
    return re.sub(r"^#{1,6}\s+", "", text, flags=re.M)


def _parse_respond(msg: dict) -> dict | None:
    for c in msg.get("tool_calls") or []:
        if c.get("function", {}).get("name") == "respond":
            try:
                args = json.loads(c["function"].get("arguments") or "{}")
            except json.JSONDecodeError:
                return None
            return args if isinstance(args, dict) else None
    return None


@app.post("/chat")
async def chat(body: ChatIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "ticket.create")
    async with pool.connection() as conn:
        product = await (await conn.execute(
            "SELECT * FROM support.products WHERE key = %s AND active", (body.product,))).fetchone()
        if not product:
            raise HTTPException(404, "Product not found")
        if body.session_id:
            session = await (await conn.execute(
                "SELECT * FROM support.sessions WHERE id = %s", (body.session_id,))).fetchone()
            if not session or session["requester"] != caller.username or session["product"] != product["key"]:
                raise HTTPException(404, "Conversation not found")
            if session["outcome"] != "open":
                raise HTTPException(409, "This conversation is closed. Start a new one.")
        else:
            session = await (await conn.execute(
                """INSERT INTO support.sessions (id, product, requester, requester_name)
                   VALUES (%s, %s, %s, %s) RETURNING *""",
                (uuid.uuid4(), product["key"], caller.username, caller.name))).fetchone()
    history = session["messages"]
    if len([m for m in history if m["role"] == "user"]) >= MAX_TURNS:
        raise HTTPException(409, "This conversation is long enough. Raise a support request, or start a new one.")

    # Retrieve: the new message plus the previous question for context.
    hits: list[dict] = []
    if product["current_gen"] and llm.embeddings_configured() and vectors.configured():
        prev = [m["content"] for m in history if m["role"] == "user"][-1:]
        query = " ".join(prev + [body.message])[-1500:]
        try:
            qvec = (await llm.embed([QUERY_INSTRUCTION.format(product=product["name"]) + query]))[0]
            hits = await vectors.search(qvec, product["key"], product["current_gen"], TOP_K, MIN_SCORE)
        except Exception as e:
            log.error("Support retrieval failed for %s: %s", product["key"], e)

    guidance = ""   # internal guidance is indexed too, but always show it: it overrides public docs
    if product["guidance"].strip():
        guidance = ("\nService desk guidance for this organisation (takes precedence over the public documentation):\n"
                    + product["guidance"].strip()[:3000] + "\n")
    messages = [{"role": "system", "content": SYSTEM_PROMPT.format(
        product=product["name"], guidance=guidance, passages=_passages_block(hits))}]
    messages += [{"role": m["role"], "content": m["content"]} for m in history[-10:]]
    messages.append({"role": "user", "content": body.message})

    msg = await llm.chat(messages, tools=[RESPOND_TOOL],
                         tool_choice={"type": "function", "function": {"name": "respond"}}, max_tokens=1500)
    args = _parse_respond(msg)
    if not args:   # no tool call: one retry with an explicit nudge
        messages.append({"role": "assistant", "content": llm.clean(msg.get("content")) or "…"})
        messages.append({"role": "user", "content": "Reply by calling the respond tool."})
        args = _parse_respond(await llm.chat(messages, tools=[RESPOND_TOOL], tool_choice="required", max_tokens=1500))
    if not args:
        args = {"decision": "escalate", "message": "I couldn't work this out from the documentation, so I've "
                "prepared a support request for the team.", "sources": []}

    decision = args.get("decision") if args.get("decision") in ("answer", "clarify", "escalate") else "escalate"
    reply = _plain(llm.clean(args.get("message"))) or "Let me pass this to the support team."
    used = sorted({n for n in args.get("sources") or [] if isinstance(n, int) and 1 <= n <= len(hits)})
    if decision == "answer" and not used:
        # Grounding check: an answer must rest on the documentation.
        decision = "escalate"
        reply = (f"I couldn't find this in the {product['name']} documentation, so I can't confirm an answer. "
                 "I've prepared a support request for the team.")
    sources = []
    for n in used:
        h = hits[n - 1]
        sources.append({"n": n, "title": h["title"], "heading": h["heading"], "url": h["url"], "score": h["score"]})
    draft = {
        "title": (str(args.get("ticket_title") or "").strip() or body.message[:80])[:200],
        "description": str(args.get("ticket_summary") or "").strip()[:5000] or body.message,
        "category": args.get("category") if args.get("category") in CATEGORIES else "other",
        "urgency": args.get("urgency") if args.get("urgency") in PRIORITY else "medium",
    }
    history = history + [{"role": "user", "content": body.message},
                         {"role": "assistant", "content": reply, "decision": decision, "sources": sources}]
    async with pool.connection() as conn:
        await conn.execute(
            """UPDATE support.sessions SET messages = %s, ticket_draft = %s, last_decision = %s, updated_at = now()
                WHERE id = %s""", (Jsonb(history), Jsonb(draft), decision, session["id"]))
    log.info("Support chat %s (%s): %s, %d passages, cited %s", session["id"], product["key"], decision, len(hits), used)
    return {"session_id": str(session["id"]), "decision": decision, "message": reply, "sources": sources,
            "ticket_draft": draft, "retrieved": len(hits)}


@app.get("/sessions/{session_id}")
async def get_session(session_id: uuid.UUID, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        s = await (await conn.execute("SELECT * FROM support.sessions WHERE id = %s", (session_id,))).fetchone()
    if not s or (s["requester"] != caller.username and not caller.can("ticket.view_all")):
        raise HTTPException(404, "Conversation not found")
    return s


@app.post("/sessions/{session_id}/resolve")
async def resolve_session(session_id: uuid.UUID, caller: Caller = Depends(get_caller)):
    """The employee confirms the assistant's answer solved the problem: no ticket is raised."""
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """UPDATE support.sessions SET outcome = 'resolved', updated_at = now()
                WHERE id = %s AND requester = %s AND outcome = 'open' RETURNING id, outcome""",
            (session_id, caller.username))).fetchone()
    if not row:
        raise HTTPException(404, "Open conversation not found")
    return row
