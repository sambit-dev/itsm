"""Knowledge service: articles with PostgreSQL full-text search.

Everyone can read published articles; holders of knowledge.write write them.
/suggest powers "these articles may help" while a user is raising a ticket.
"""
from typing import Literal

from fastapi import Depends, HTTPException, Query
from pydantic import BaseModel, Field

from itsm.common.service import Caller, get_caller, require_perm, service_app

CATEGORIES = ("network", "access", "security", "hardware", "software", "how-to")

SCHEMA_SQL = """
CREATE SCHEMA IF NOT EXISTS knowledge;
CREATE SEQUENCE IF NOT EXISTS knowledge.number_seq START 1001;
-- array_to_string is only STABLE; generated columns need IMMUTABLE (safe for text[] -> text).
CREATE OR REPLACE FUNCTION knowledge.tags_text(text[]) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT array_to_string($1, ' ') $$;
CREATE TABLE IF NOT EXISTS knowledge.articles (
    id          BIGSERIAL PRIMARY KEY,
    number      TEXT UNIQUE NOT NULL,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT 'how-to',
    tags        TEXT[] NOT NULL DEFAULT '{}',
    status      TEXT NOT NULL DEFAULT 'published',   -- draft | published
    author      TEXT NOT NULL,
    author_name TEXT NOT NULL,
    author_team TEXT NOT NULL,
    views       INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    search      tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('english', knowledge.tags_text(tags)), 'B') ||
        setweight(to_tsvector('english', coalesce(body, '')), 'C')) STORED
);
CREATE INDEX IF NOT EXISTS articles_search_idx ON knowledge.articles USING GIN (search);
"""

SEED = [
    ("How to connect to the corporate VPN", "network", ["vpn", "remote", "access"],
     "1. Install the VPN client from the Self Service app.\n2. Open it and enter vpn.example.internal as the gateway.\n"
     "3. Sign in with your corporate account and approve the MFA prompt.\n\n"
     "If the connection drops repeatedly, raise an Incident with category Network and include the time it dropped."),
    ("Requesting a firewall rule", "security", ["firewall", "rule", "port"],
     "Raise a Request and choose 'Firewall rule'. In the justification include:\n"
     "- source and destination (hostnames or IP ranges)\n- protocol and port(s)\n- business reason and how long it is needed\n\n"
     "Security reviews every rule before Network implements it. Rules without an end date are reviewed every 6 months."),
    ("Wi-Fi is slow or keeps disconnecting", "network", ["wifi", "wireless", "slow"],
     "Try these first:\n- Forget the network and reconnect.\n- Move closer to an access point; walls and lifts block signal.\n"
     "- Check whether colleagues nearby have the same problem.\n\n"
     "If it affects several people in one area, raise an Incident with impact 'A team' so it is prioritised."),
    ("What is a standard, normal or emergency change?", "how-to", ["change", "cab", "process"],
     "Standard: pre-approved, low-risk, repeatable (e.g. adding a DNS record).\n"
     "Normal: needs security approval and a planned window.\n"
     "Emergency: restores service during an outage; it is fast-tracked and gets priority P1.\n\n"
     "Every change needs an implementation plan and a rollback plan."),
]


async def seed(pool):
    async with pool.connection() as conn:
        count = (await (await conn.execute("SELECT count(*) AS n FROM knowledge.articles")).fetchone())["n"]
        if count:
            return
        for title, category, tags, body in SEED:
            await conn.execute(
                """INSERT INTO knowledge.articles (number, title, body, category, tags, author, author_name, author_team)
                   VALUES ('KB' || lpad(nextval('knowledge.number_seq')::text, 7, '0'), %s, %s, %s, %s,
                           'system', 'ITSM team', 'system')""",
                (title, body, category, tags))


app, pool = service_app("Knowledge service", "knowledge", SCHEMA_SQL, on_startup=seed)

LIST_COLUMNS = ("id, number, title, category, tags, status, author_name, author_team, views, created_at, updated_at, "
                "left(body, 220) AS excerpt")


class ArticleIn(BaseModel):
    title: str = Field(min_length=3, max_length=200)
    body: str = Field(min_length=10, max_length=50000)
    category: Literal[CATEGORIES] = "how-to"  # type: ignore[valid-type]
    tags: list[str] = Field(default_factory=list, max_length=20)
    status: Literal["draft", "published"] = "published"


@app.get("/articles")
async def search_articles(
    caller: Caller = Depends(get_caller),
    q: str | None = None,
    category: str | None = None,
    limit: int = Query(50, ge=1, le=200),
):
    where, params, order = [], [], "updated_at DESC"
    if not caller.can("knowledge.write"):
        where.append("status = 'published'")
    if category:
        where.append("category = %s")
        params.append(category)
    if q and q.strip():
        where.append("search @@ websearch_to_tsquery('english', %s)")
        params.append(q)
        order = "ts_rank(search, websearch_to_tsquery('english', %s)) DESC, views DESC"
    sql = f"SELECT {LIST_COLUMNS} FROM knowledge.articles"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += f" ORDER BY {order} LIMIT %s"
    if q and q.strip():
        params.append(q)
    async with pool.connection() as conn:
        return await (await conn.execute(sql, (*params, limit))).fetchall()


@app.get("/suggest")
async def suggest(q: str = Query(min_length=3), caller: Caller = Depends(get_caller)):
    """Best matches for a ticket title: OR across its words, so partial matches still help."""
    async with pool.connection() as conn:
        return await (await conn.execute(
            f"""WITH query AS (
                    SELECT to_tsquery('english', string_agg(quote_literal(lexeme), ' | ')) AS q
                      FROM unnest(to_tsvector('english', %s)) AS t(lexeme))
                SELECT {LIST_COLUMNS}, ts_rank(search, query.q) AS rank
                  FROM knowledge.articles, query
                 WHERE status = 'published' AND query.q IS NOT NULL AND search @@ query.q
                 ORDER BY rank DESC LIMIT 3""", (q,))).fetchall()


@app.get("/articles/{article_id}")
async def get_article(article_id: int, caller: Caller = Depends(get_caller)):
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """UPDATE knowledge.articles SET views = views + 1 WHERE id = %s
               RETURNING id, number, title, body, category, tags, status, author, author_name, author_team,
                         views, created_at, updated_at""", (article_id,))).fetchone()
    if not row or (row["status"] != "published" and not caller.can("knowledge.write")):
        raise HTTPException(404, "Article not found")
    return row


@app.post("/articles", status_code=201)
async def create_article(body: ArticleIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "knowledge.write")
    async with pool.connection() as conn:
        return await (await conn.execute(
            """INSERT INTO knowledge.articles (number, title, body, category, tags, status, author, author_name, author_team)
               VALUES ('KB' || lpad(nextval('knowledge.number_seq')::text, 7, '0'), %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING id, number, title, status""",
            (body.title, body.body, body.category, [t.strip().lower() for t in body.tags if t.strip()],
             body.status, caller.username, caller.name, caller.team))).fetchone()


@app.put("/articles/{article_id}")
async def update_article(article_id: int, body: ArticleIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "knowledge.write")
    async with pool.connection() as conn:
        row = await (await conn.execute(
            """UPDATE knowledge.articles SET title = %s, body = %s, category = %s, tags = %s, status = %s,
                      updated_at = now()
                WHERE id = %s RETURNING id, number, title, status""",
            (body.title, body.body, body.category, [t.strip().lower() for t in body.tags if t.strip()],
             body.status, article_id))).fetchone()
    if not row:
        raise HTTPException(404, "Article not found")
    return row
